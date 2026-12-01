import {fileProperties} from './file-properties';
import {Notice,parseYaml,getFrontMatterInfo,type App,type BasesEntry,type BasesPropertyId,type TFile} from 'obsidian';
import {applyChanges,numericRank,rankGuards,type Change,type Row,type Direction} from '../../order';
import {writeCell,sameValue,inferType,parsePropertyTypes,type CellSnapshot,type CellValue,type EditorType} from './editing';
import {applyCellBatch,type BatchHooks,type CellChange,type CellEdit} from './batch-edit';
import {expectRecord} from '../../validation';
import type {OrderEdit} from '../../view-order';

interface Receipt { property: string; changes: Change[]; originals: Map<string, {exists:boolean; value:unknown}>; baseline?: Row[];direction?:Direction }
type EditHistory=CellEdit|{changes:CellEdit[];order?:OrderEdit;groupMove?:boolean};
interface CommitHooks extends BatchHooks {groupMove?:boolean;finished?:(edits:CellEdit[]|undefined)=>void}

/** Serialize vault writes and share overlays until Bases receives fresh metadata. */
export class BasesWrites {
  busy=false;
  cellOverrides=new Map<string,{snapshot:CellSnapshot;until:number}>();
  pending=new Map<string,{property:string;rank:number|undefined}>();
  sequenceRenames=new Set<TFile>();
}

/** One mounted Bases result owns its write receipts and metadata overlays. */
export class BasesOperations {
  constructor(private app:App,private writes:BasesWrites,private refresh:(files?:Iterable<TFile>)=>void,private renamed:(oldPath:string,newPath:string)=>void,
    private editing:()=>boolean,private refreshControls:()=>void,private groupCommitted:(edits:CellEdit[])=>void){}
  get busy(){return this.writes.busy;}
  get cellOverrides(){return this.writes.cellOverrides;}
  get pending(){return this.writes.pending;}
  isSequenceRename(path:string){const file=this.app.vault.getFileByPath(path);return !!file&&this.writes.sequenceRenames.has(file);}
  undoReceipt?: Receipt;
  viewOrderUndo?:OrderEdit;
  editHistory: EditHistory[] = [];
  propertyTypes = new Map<string,EditorType>();
  private inferredTypes = new Map<string,EditorType>();
  async loadPropertyTypes() {
    // The public API has no property-type accessor. Read Obsidian's saved definitions
    // through the public vault adapter; never change the global type configuration.
    if(!this.app.vault.adapter) return;
    const path=`${this.app.vault.configDir}/types.json`;
    try {
      this.propertyTypes=await this.app.vault.adapter.exists(path)
        ? parsePropertyTypes(await this.app.vault.adapter.read(path)) : new Map<string,EditorType>();
      this.inferredTypes.clear();
    } catch(error) { console.warn('NosyGrid: unable to read property types; keeping the last known definitions.',error); }
  }

  propertyType(property:BasesPropertyId, entries:BasesEntry[]): EditorType {
    if(!property.startsWith('note.')) return 'text';
    const name=property.slice(5);
    const defined=this.propertyTypes.get(name);
    if(defined) return defined;
    if(['tags','aliases','cssclasses'].includes(name)) return 'list';
    const cached=this.inferredTypes.get(name);
    if(cached) return cached;
    // Infer once per property across the vault, never from the clicked cell.
    const files=this.app.vault.getMarkdownFiles?.()??entries.map(entry=>entry.file);
    const sample=[...files].sort((a,b)=>a.path.localeCompare(b.path))
      .map(file=>fileProperties(this.app,file)[name])
      .find(value=>value!==undefined && value!==null && value!=='');
    const type=inferType(sample,name);
    if(sample!==undefined) this.inferredTypes.set(name,type);
    return type;
  }

  async commitCell(before:CellSnapshot, next:CellValue, record=true): Promise<CellSnapshot> {
    if(this.busy) throw new Error('Another change is saving. Please try again.');
    if(sameValue(before,next)) return before;
    this.writes.busy=true;
    this.refresh();
    try {
      const after=await writeCell(this.app,before,next);
      this.recordSuccess({before,after});
      if(record)this.remember({before,after});
      return after;
    } finally {this.writes.busy=false;this.refresh([before.file]);}
  }

  private recordSuccess({before,after}:CellEdit) {
    if(before.property.startsWith('file.')) {
        if(before.path!==after.path)this.renamed(before.path,after.path);
      } else {
        this.cellOverrides.set(`${after.path}\0${after.property}`,{snapshot:after,until:Date.now()+2500});
        if(after.property===`note.${this.pending.get(after.path)?.property}`) this.pending.delete(after.path);
      }
  }
  renameReceipts(oldPath:string,newPath:string) {
    if(this.undoReceipt){
      for(const change of this.undoReceipt.changes)if(change.path===oldPath)change.path=newPath;
      const original=this.undoReceipt.originals.get(oldPath);
      if(original){this.undoReceipt.originals.delete(oldPath);this.undoReceipt.originals.set(newPath,original);}
    }
    for(const history of this.editHistory){
      for(const edit of 'changes' in history?history.changes:[history]){
        for(const snapshot of [edit.before,edit.after]){
          if(snapshot.path===oldPath&&snapshot.file.path===newPath&&snapshot.property.startsWith('note.'))snapshot.path=newPath;
        }
      }
    }
    this.pending.delete(oldPath);
    for(const [key,overlay] of this.cellOverrides){
      if(!key.startsWith(oldPath+'\0'))continue;
      this.cellOverrides.delete(key);
      overlay.snapshot.path=newPath;
      this.cellOverrides.set(newPath+'\0'+overlay.snapshot.property,overlay);
    }
  }

  private remember(history:EditHistory) {this.editHistory.push(history);if(this.editHistory.length>50)this.editHistory.shift();}

  orderEdits():OrderEdit[]{
    return [...new Set([this.viewOrderUndo,...this.editHistory.map(edit=>'changes' in edit?edit.order:undefined),this.activeOrderEdit])]
      .filter((edit):edit is OrderEdit=>!!edit);
  }
  private activeOrderEdit?:OrderEdit;

  async commitBatch(changes:CellChange[],record=true,order?:OrderEdit,undoOrder=false,hooks?:CommitHooks):Promise<CellEdit[]> {
    if(this.busy||this.editing())throw new Error('Finish the active edit before pasting.');
    this.writes.busy=true;this.refresh();
    this.activeOrderEdit=order;
    let ordered=false;
    const saveAfterCells=order?.saveAfterCells;
    let committed:CellEdit[]|undefined;
    const applyOrder=(renames?:ReadonlyMap<string,string>)=>{
      if(!order)return;
      const start=hooks?.trace?performance.now():0;
      try {if(undoOrder)order.undo(renames);else order.redo(renames);}
      finally{if(hooks?.trace)hooks.trace.sample.orderSaveMs+=performance.now()-start;}
    };
    try {
      if(saveAfterCells){
        order?.validate?.(undoOrder);
        for(const {before} of changes)if(before.property.startsWith('file.'))this.writes.sequenceRenames.add(before.file);
      }
      const edits=await applyCellBatch(this.app,changes,saveAfterCells?applyOrder:undefined,{trace:hooks?.trace,guards:hooks?.guards,validated:()=>{
        hooks?.validated?.();
        if(order&&!saveAfterCells){applyOrder();ordered=true;}
      }});
      this.writes.sequenceRenames.clear();
      // Migrate paths before installing note overlays, so they use the final filenames.
      for(const edit of edits.filter(edit=>edit.before.property.startsWith('file.')))this.recordSuccess(edit);
      for(const edit of edits.filter(edit=>edit.before.property.startsWith('note.')))this.recordSuccess(edit);
      if(hooks?.groupMove)this.groupCommitted(edits);
      if(record&&(edits.length||order))this.remember({changes:edits,order,groupMove:hooks?.groupMove});
      committed=edits;
      return edits;
    } catch(error) {
      if(ordered&&order){
        try{if(undoOrder)order.redo();else order.undo();}
        catch(rollback){throw new Error(`${String(error)} The view order could not be restored: ${String(rollback)}`);}
      }
      for(const {before} of changes){this.cellOverrides.delete(`${before.file.path}\0${before.property}`);if(before.property===`note.${this.pending.get(before.file.path)?.property}`)this.pending.delete(before.file.path);}
      throw error;
    } finally {
      try{hooks?.finished?.(committed);}
      finally{this.writes.sequenceRenames.clear();this.activeOrderEdit=undefined;this.writes.busy=false;this.refresh(changes.map(({before})=>before.file));}
    }
  }

  async undoEdit() {
    if(this.busy || this.editing()) return;
    const receipt=this.editHistory.at(-1);
    if(!receipt) return;
    try {
      if('changes' in receipt) {
        await this.commitBatch(receipt.changes.map(change=>({before:change.after,after:change.before})),false,receipt.order,true,{groupMove:receipt.groupMove});
      }
      else await this.commitCell(receipt.after,receipt.before,false);
      this.editHistory.pop();this.refreshControls();
      new Notice('Table cell edit undone.');
    } catch(error) {new Notice(`Could not undo: ${error instanceof Error?error.message:String(error)}`,8000);}
  }

  async execute(receipt: Receipt, undo = false) {
    if (this.busy || this.editing()) return;
    this.writes.busy = true;
    this.refresh();
    const changes = undo ? receipt.changes.map(c=>({path:c.path,before:c.after,after:c.before})) : receipt.changes;
    try {
      // Fresh-read changed notes and anchors, rather than every note in the group.
      const checks = !undo && receipt.baseline
        ? rankGuards(receipt.baseline,changes,receipt.direction??'asc').map(row=>({path:row.path,before:row.rank})) : changes;
      for (const change of checks) {
        const file = this.app.vault.getFileByPath(change.path);
        if (!file || file.extension !== 'md') throw new Error(`Cannot write ${change.path}.`);
        const text = await this.app.vault.read(file);
        const info = getFrontMatterInfo(text);
        const parsed:unknown=info.exists ? parseYaml(info.frontmatter) ?? {} : {};
        const fm=expectRecord(parsed);
        if (numericRank(fm[receipt.property]) !== change.before) throw new Error(`${file.basename} changed. Please try again.`);
        if (!undo) receipt.originals.set(change.path,{exists:Object.hasOwn(fm,receipt.property),value:fm[receipt.property]});
      }
      await applyChanges(changes, async change => {
        const file = this.app.vault.getFileByPath(change.path);
        if (!file) throw new Error(`Missing note: ${change.path}`);
        await this.app.fileManager.processFrontMatter(file, (raw:unknown) => {
          const fm=expectRecord(raw);
          if (numericRank(fm[receipt.property]) !== change.before) throw new Error(`${file.basename} changed during the reorder.`);
          const original = receipt.originals.get(change.path);
          // Restore empty/null values exactly on undo or rollback.
          if (change.after === undefined && original?.exists) fm[receipt.property] = original.value;
          else if (change.after === undefined) delete fm[receipt.property];
          else fm[receipt.property] = change.after;
        });
      });
      for (const c of changes) {
        this.pending.set(c.path,{property:receipt.property,rank:c.after});
        this.cellOverrides.delete(`${c.path}\0note.${receipt.property}`);
      }
      this.undoReceipt = undo ? undefined : receipt;this.viewOrderUndo=undefined;
      new Notice(undo ? 'Row reorder undone.' : `Updated ${changes.length} note${changes.length===1?'':'s'}.`);
    } catch (error) {
      console.error('NosyGrid', error);
      new Notice(`NosyGrid: ${error instanceof Error ? error.message : String(error)}`,10000);
    } finally { this.writes.busy=false; this.refresh(changes.flatMap(change=>{
      const file=this.app.vault.getFileByPath(change.path);return file?[file]:[];
    })); }
  }

  async undo() {
    if(this.busy||this.editing())return;
    if(this.viewOrderUndo){try{this.viewOrderUndo.undo();this.viewOrderUndo=undefined;this.refresh();}catch(error){new Notice(`Could not undo: ${String(error)}`);}return;}
    if (this.undoReceipt) await this.execute(this.undoReceipt,true);
    else new Notice('No row reorder to undo in this session.');
  }
}
