import {toGridCell,typedValue} from '../../grid/values';
import {BasesViewState} from './bases-view-state';
import {editorAssist} from './editor-assist';
import {Keymap,Notice,setIcon,type TFile,type QueryController,type BasesEntry,type BasesPropertyId,type Value,type ListValue} from 'obsidian';
import type ManualOrderPlugin from '../../main';
import type {ManualOrderView} from './bases-view';
import {BasesOperations} from './bases-operations';
import type {GridSource,GridSnapshot,GridColumn,GridAction,GridCell,GridValue,GroupTarget,EditSession,CellAddress,OrderedRow,Position,GridSummaries,Partition} from '../../grid/contracts';
import {ViewOrder} from '../../view-order';
import {FileSequence,type SequenceLocation,type SequenceMove} from '../../file-sequence';
import {sortRows,propertyName,planMove,planOrder,rankPrecision,rankGuards,numericRank,type Direction} from '../../order';
import {CellReads,editableProperty,readCell,readCells,sameValue,renameTarget,formatValue,type CellValue} from './editing';
import type {BatchHooks,CellChange,CellEdit} from './batch-edit';
import {timeGroupMove,type MoveTrace} from './move-timing';
import {GROUPS_KEY,groupValueKey,readGroupRules,type GroupBinding} from '../../grouping';
import {nativeGroupProperty,nativeGroupScope,nativeGroupValue,rebaseGroupValue,groupIdentity} from './group-move';
import {fileProperties} from './file-properties';
import {renderPropertyLinks} from './link-render';
import {parsePastedValue,rowLinksForClipboard} from '../../clipboard';
import {NativeGroupMenu} from './native-group-menu';
import {readViewSummaries,setViewSummary,summaryMenu,Summaries} from './summaries';
import {appendLinkValue,clearLinkDropTargets,hasLinkDrag,linkForDestination,readLinkDrag,writeNoteLinksDrag,hasNoteLinksDrag,readNoteLinksDrag,startNativeFileDrag,type DraggedLink} from './link-drag';

const validProperty=(id:string):id is BasesPropertyId=>/^(note|file|formula)\..+/.test(id);
function propertyId(id:string):BasesPropertyId{
  if(!validProperty(id))throw new Error('Unknown Bases property: '+id);
  return id;
}
function evaluated(value:Value|null|undefined):GridCell{
  if(!value)return {exists:false,value:undefined};
  const type=(value.constructor as typeof Value).type?.toLowerCase();
  const text=value.toString();
  let result:GridValue=text;
  switch(type){
    case 'null':result=null;break;
    case 'number':result=Number(text);break;
    case 'boolean':result=value.isTruthy();break;
    case 'date':case 'datetime':{const date=new Date(text);result=Number.isNaN(date.getTime())?text:date;break;}
    case 'list':{const list=value as ListValue;result=Array.from({length:list.length()},(_,index)=>evaluated(list.get(index)).value??null);break;}
    case 'object':try{result=typedValue(JSON.parse(text));}catch{/* Preserve the display value if core cannot serialize it. */}break;
  }
  return {exists:true,value:result};
}

let nextDataset=0;
const ungroupedLocation:SequenceLocation={key:'[]'};
type GroupIndex={properties:BasesPropertyId[];files:Map<string,string>;groups:Map<string,GroupBinding[]>};
interface NativeMove {before:GroupBinding;after:GroupBinding;until:number;seenAfter:boolean;key?:Partition['key']}

export class BasesSource implements GridSource {
  readonly operations:BasesOperations;
  private listeners=new Set<()=>void>();
  private entries=new Map<string,BasesEntry>();
  private indexes=new Map<string,GroupIndex>();
  private watchedGroups=new Map<string,Map<string,string>>();
  private groupSchema='';
  private hasCrossFileGroups=false;
  private readonly datasetId='bases-'+(++nextDataset);
  readonly state:BasesViewState;
  private revision=0;
  private updateQueued=false;
  private moveTrace?:MoveTrace;
  private pendingCells?:Map<string,CellValue>;
  private nativeMoves=new Map<string,NativeMove>();
  private nativeKeys=new Map<string,NonNullable<Partition['key']>>();
  private nativeTarget?:string;
  private disposed=false;
  private property='priority';
  private valid=true;
  private direction:Direction='asc';
  private viewOrder:ViewOrder;
  private fileSequence:FileSequence;
  private sequenceScope='';
  private sequenceLocations=new Map<string,SequenceLocation>();
  private sequenceProperties:string[]=[];
  private lastSequenceOrder:string[]=[];
  private previousStorage?:unknown;
  private error?:string;
  readonly rowNoun='notes';
  readonly emptyMessage='No notes match this Base.';
  readonly emptyGroupMessage='No matching files. Drop rows here to move them into this group.';
  readonly validGroupColumn=validProperty;
  get grouped(){return this.host.data&&(readGroupRules(this.config.get(GROUPS_KEY),validProperty).length||nativeGroupProperty(this.config));}
  get busy(){return this.operations.busy;}
  get orderLabel(){return this.fileSequence.active()?'File sequence':this.viewOrder.active()?'Base view order':this.property;}
  get localOrder(){return this.viewOrder.active()||this.fileSequence.active();}
  get orderError(){return this.error??(this.valid?undefined:'Reordering is unavailable. Choose a numeric note property and filter the Base to Markdown notes. Existing text values will not be overwritten.');}
  private get grid(){return this.host.grid;}
  private get app(){return this.host.app;}
  private get config(){return this.host.config;}
  private get data(){return this.host.data;}
  constructor(private host:ManualOrderView,private controller:QueryController,private plugin:ManualOrderPlugin){
    this.viewOrder=new ViewOrder(()=>this.config,()=>this.updateSoon(),id=>!!this.app.vault.getFileByPath(id));
    this.fileSequence=new FileSequence(()=>this.config,()=>this.updateSoon(),path=>!!this.app.vault.getFileByPath(path),
      error=>new Notice('Could not save file sequence: '+String(error),8000));
    this.state=new BasesViewState(()=>this.config,()=>this.localOrder,(id,target,below,rows)=>this.reorder(id,target,below,rows));
    this.operations=new BasesOperations(this.app,plugin.writes,files=>plugin.refresh(files),(oldId,newId)=>{for(const view of plugin.views)view.renameRow(oldId,newId);},
      ()=>!!this.grid?.activeEditor,()=>this.grid.busyChanged(),edits=>this.recordNativeMoves(edits));
    if(this.app.vault.adapter)void this.operations.loadPropertyTypes().then(()=>this.updateSoon());
  }
  subscribe(listener:()=>void){this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};}
  update(){
    this.updateQueued=false;
    if(this.disposed||this.busy)return;
    if(this.fileSequence.writing||this.viewOrder.writing){this.updateSoon();return;}
    this.revision++;
    const trace=this.moveTrace,start=trace?performance.now():0;
    for(const listener of this.listeners)listener();
    if(trace)trace.sample.reconciliationMs+=performance.now()-start;
  }
  updateSoon(){
    if(this.disposed||this.updateQueued)return;
    this.updateQueued=true;
    queueMicrotask(()=>{if(this.updateQueued)this.update();});
  }
  dispose(){this.disposed=true;this.listeners.clear();this.entries.clear();this.clearGroupEvidence();this.nativeMoves.clear();this.nativeKeys.clear();}
  private entry(id:string){const entry=this.entries.get(id);if(!entry)throw new Error('Missing row: '+id);return entry;}
  snapshot():GridSnapshot|undefined{
    if(!this.revision||this.disposed||!this.data||!this.config)return;
    this.viewOrder.invalidate();this.error=undefined;
    try{this.property=propertyName(this.config.get('orderProperty'));}
    catch(error){this.property='priority';if(!this.localOrder)this.error=String(error);}
    this.direction=this.config.get('orderDirection')==='desc'?'desc':'asc';
    const sequence=this.fileSequence.active(),storage=this.config.get('orderStorage');
    const entries=this.data.data,rows:GridSnapshot['rows']=[];
    this.entries=new Map();
    for(const entry of entries){
      const {path,basename}=entry.file,id=this.state.id(path);
      if(sequence&&!this.app.vault.getFileByPath(path))continue;
      const duplicate=sequence&&this.entries.has(id);
      this.entries.set(id,entry);
      if(duplicate)continue;
      const {rank,valid}=sequence?{rank:undefined,valid:true}:this.rankState(entry);
      rows.push({id,label:basename,sortKey:path,rank,orderable:valid});
    }
    this.valid=rows.every(row=>row.orderable)&&!this.error;
    const primaryProperty=nativeGroupProperty(this.config);
    const rules=readGroupRules(this.config.get(GROUPS_KEY),validProperty);
    const properties=rules.map(rule=>propertyId(rule.property));
    const groupSchema=JSON.stringify([primaryProperty,properties]);
    if(groupSchema!==this.groupSchema){
      this.clearGroupEvidence();this.groupSchema=groupSchema;
      this.hasCrossFileGroups=[primaryProperty,...properties].some(property=>property==='file.backlinks'||property?.startsWith('formula.'));
    }
    for(const id of this.watchedGroups.keys())if(!this.entries.has(id))this.watchedGroups.delete(id);
    const ranks=primaryProperty&&!sequence?new Map(rows.map(row=>[row.id,row.rank])):undefined;
    const seen=new Set<string>();
    const partitions:Partition[]=this.data.groupedData.map(group=>{
      const members=sequence?group.entries.filter(({file})=>{
        if(seen.has(file.path)||!this.entries.has(this.state.id(file.path)))return false;
        seen.add(file.path);return true;
      }):group.entries;
      const ids=members.map(entry=>this.state.id(entry.file.path));
      const key=group.key;
      if(!primaryProperty&&!key&&!group.hasKey())return {ids};
      // Retained bindings use the same first displayed row as existing saved views.
      const sorted=primaryProperty?sortRows(members.map(entry=>({entry,path:entry.file.path,rank:ranks?.get(this.state.id(entry.file.path))})),this.direction):undefined;
      const first=sorted?.find(({path})=>!this.nativeMoves.has(path))?.entry??sorted?.[0]?.entry;
      let binding=primaryProperty?this.nativeBinding(primaryProperty,first,key):undefined;
      const move=first&&this.nativeMoves.get(first.file.path);
      if(move&&move.after.property===primaryProperty&&!(key?.constructor as typeof Value|undefined)?.type){
        const label=key?.toString()??'';
        if(String(move.before.value.value??'')===label)binding=move.before;
        else if(String(move.after.value.value??'')===label)binding=move.after;
      }
      return {ids,key:{label:key?.toString()??'',type:key?(key.constructor as typeof Value).type??'value':'empty',binding,render:key?(el:HTMLElement)=>key.renderTo(el,this.app.renderContext):undefined}};
    });
    if(primaryProperty){
      for(const {key} of partitions)if(key?.binding)this.nativeKeys.set(JSON.stringify([primaryProperty,this.sequenceToken(key.binding)]),key);
      if(this.nativeMoves.size)this.reconcileNativeMoves(partitions,primaryProperty);
    }else this.nativeMoves.clear();
    let order:string[]|undefined;
    if(sequence){
      const native=!!primaryProperty||partitions.length>1||partitions.some(partition=>partition.key);
      const scope=JSON.stringify([native?primaryProperty??'native':null,properties]);
      this.sequenceProperties=native?[primaryProperty??'native',...properties]:properties;
      this.sequenceScope=scope;
      this.sequenceLocations=new Map();
      for(const partition of partitions){
        const key=partition.key,binding=key&&'binding' in key?key.binding:undefined;
        const primaryToken=native?(binding?this.sequenceToken(binding):JSON.stringify([key?.type,key?.label])):undefined;
        for(const id of partition.ids){
          if(!native&&!properties.length){this.sequenceLocations.set(this.state.path(id),ungroupedLocation);continue;}
          const entry=this.entry(id);
          const tokens=properties.map(property=>this.groupToken(this.groupCell(entry,property).value,entry.file.path));
          if(primaryToken!==undefined)tokens.unshift(primaryToken);
          const current=primaryProperty&&this.vaultGroupValue(entry.file,primaryProperty);
          this.sequenceLocations.set(entry.file.path,{key:JSON.stringify(tokens),native:primaryToken,currentNative:current?this.groupToken(current.value,entry.file.path):undefined});
        }
      }
      const paths=this.fileSequence.project(scope,this.sequenceLocations,()=>{
        const previous=this.grid?.displayedRowPaths().map(id=>this.state.path(id))??[];
        const fallback=sortRows([...this.entries.values()].map(entry=>{
          let rank:number|undefined;try{rank=this.noteRank(entry);}catch{/* Unranked rows follow existing numeric ranks. */}
          return {path:entry.file.path,rank:this.previousStorage==='view'?this.viewOrder.rank(entry.file.path,rank):rank};
        }),this.direction).map(row=>row.path);
        const last=this.previousStorage==='sequence'?this.lastSequenceOrder:[];
        return [...previous,...last,...fallback];
      },this.busy);
      this.lastSequenceOrder=paths;
      order=[];
      for(const path of paths){
        const id=this.state.existingId(path);
        if(id!==undefined&&this.entries.has(id))order.push(id);
      }
      if(order.length!==rows.length){
        const seen=new Set(order);
        const remaining=rows.filter(row=>!seen.has(row.id));
        for(const row of remaining.sort((a,b)=>a.sortKey!.localeCompare(b.sortKey!)))order.push(row.id);
      }
    }
    this.previousStorage=storage;
    return {datasetId:this.datasetId,revision:this.revision,scope:{kind:'complete'},rows,columns:this.summaryColumns().map(id=>this.column(id)),partitions,primaryProperty,primaryScope:nativeGroupScope(this.config),sequenceOrder:order};
  }
  cellDependsOnLayout(column:string){return column==='file.name'||column==='file.basename';}
  column(id:string):GridColumn{
    const property=propertyId(id);
    const readOnlyReason=editableProperty(property,'md')?undefined:property.startsWith('formula.')?'Calculated formula · read-only':'Computed file property · read-only';
    let type=this.operations.propertyType(property,this.data.data);
    if(!property.startsWith('note.')&&!this.cellDependsOnLayout(property)){
      const value=this.data.data.find(entry=>entry.getValue(property))?.getValue(property);
      const native=value?(value.constructor as typeof Value).type?.toLowerCase():undefined;
      if(native==='number'||native==='list'||native==='date'||native==='datetime')type=native;
      else if(native==='boolean')type='checkbox';
      else if(native==='object')type='yaml';
    }
    return {id,label:this.config.getDisplayName(property),type,readOnlyReason};
  }
  groupColumns(){
    const properties=[...(this.host.allProperties??[])];
    for(const entry of this.data.data)for(const name of Object.keys(this.app.metadataCache.getFileCache(entry.file)?.frontmatter??{})) {
      const id=`note.${name}` as BasesPropertyId;if(name!=='position'&&!properties.includes(id))properties.push(id);
    }
    return properties;
  }
  can(action:GridAction,id?:string,column?:string){
    if(this.disposed)return false;
    const entry=id===undefined?undefined:this.entries.get(id);
    if(id!==undefined&&!entry)return false;
    if(action==='edit'||action==='paste')return column===undefined||editableProperty(propertyId(column),entry?.file.extension??'md');
    if(action==='open')return !column||column==='file.name'||column==='file.basename';
    if(action==='sourceOrder')return !this.localOrder&&this.valid;
    return true;
  }
  value(id:string,column:string):GridCell{
    const property=propertyId(column),entry=this.entry(id);
    if(property.startsWith('note.'))return toGridCell(this.cellValue(entry,property));
    if(['file.name','file.basename','file.path','file.folder'].includes(property))return {exists:true,value:this.copyCell(id,column)};
    return evaluated(entry.getValue(property));
  }
  cellVersion(id:string,column:string){
    const entry=this.entry(id);return [entry.file.path,entry.getValue(propertyId(column))?.toString(),column===`note.${this.property}`?this.rankState(entry).rank:undefined];
  }
  groupValue(id:string,column:string):CellValue{
    const value=this.groupCell(this.entry(id),propertyId(column));
    let watched=this.watchedGroups.get(id);
    if(!watched){watched=new Map();this.watchedGroups.set(id,watched);}
    watched.set(column,JSON.stringify(value));
    return value;
  }
  private groupCell(entry:BasesEntry,property:BasesPropertyId):CellValue{
    return property.startsWith('note.')?this.cellValue(entry,property):{exists:true,value:entry.getValue(property)?.toString()};
  }
  valueOrigin(id:string){return this.state.path(id);}
  groupIdentity(value:unknown,id:string){return groupIdentity(value,this.app,id);}
  canonicalValue(value:unknown,id:string){return rebaseGroupValue(value,this.app,id,'');}
  binding(column:string,id:string,value:CellValue){return this.bindingValue(propertyId(column),id,value);}
  clearGroupEvidence(){this.indexes.clear();this.watchedGroups.clear();}
  groupMetadataChanged(files:Iterable<TFile>){
    let changed=false;
    for(const file of files){
      // Formulas and backlinks can change when a different note is edited.
      changed||=this.hasCrossFileGroups;
      for(const [schema,index] of this.indexes){
        const evidence=this.indexEvidence(file,index.properties);
        if(index.files.get(file.path)!==evidence.stamp){this.indexes.delete(schema);changed=true;}
      }
      const id=this.state.existingId(file.path)??'';
      const watched=this.watchedGroups.get(id),entry=this.entries.get(id);
      if(!watched||!entry)continue;
      for(const [column,stamp] of watched){
        if(JSON.stringify(this.groupCell(entry,propertyId(column)))!==stamp)changed=true;
      }
    }
    return changed;
  }
  private groupKey(bindings:GroupBinding[]){
    return JSON.stringify(bindings.map(binding=>groupValueKey(groupIdentity(binding.value.value,this.app,binding.sourcePath))));
  }
  private indexEvidence(file:TFile,properties:BasesPropertyId[]){
    const values=properties.map(property=>this.vaultGroupBinding(file,property));
    const bindings=values.every((value):value is GroupBinding=>!!value)?values:undefined;
    const key=bindings&&this.groupKey(bindings);
    return {bindings,key,stamp:JSON.stringify([key,values])};
  }
  findGroup(bindings:GroupBinding[]){
      const properties=bindings.map(binding=>propertyId(binding.property)),schema=JSON.stringify(properties);
      let index=this.indexes.get(schema);
      if(!index) {
        index={properties,files:new Map(),groups:new Map()};this.indexes.set(schema,index);
        for(const file of this.app.vault.getMarkdownFiles()) {
          const evidence=this.indexEvidence(file,properties);
          index.files.set(file.path,evidence.stamp);
          if(evidence.bindings&&evidence.key&&!index.groups.has(evidence.key))index.groups.set(evidence.key,evidence.bindings);
        }
      }
      return index.groups.get(this.groupKey(bindings));
  }

  groupMenu(root:HTMLElement,render:(host:HTMLElement)=>void){return new NativeGroupMenu(root,render);}
  summaries(root:HTMLElement):GridSummaries{
    const native=new Summaries(root,this.controller,this.app,()=>readViewSummaries(this.config,this.summaryColumns()),property=>this.config.getDisplayName(property),(property,event)=>this.openSummaryMenu(property,event));
    const paths=(ids:string[])=>ids.map(id=>this.state.path(id));
    return {begin:()=>native.begin(),group:(el,ids)=>native.group(el,paths(ids)),updateGroup:(el,ids)=>native.updateGroup(el,paths(ids)),
      total:ids=>native.total(paths(ids)),updateTotal:ids=>native.updateTotal(paths(ids)),
      refresh:columns=>native.refresh(this.data,columns.map(propertyId)),menu:(id,event)=>this.openSummaryMenu(propertyId(id),event)};
  }
  private summaryColumns():BasesPropertyId[] {const columns=this.config.getOrder();return columns.length?columns:['file.name',`note.${this.property}`];}
  private openSummaryMenu(property:BasesPropertyId,event:MouseEvent) {
    const sample=this.data.data.map(entry=>entry.getValue(property)).find(value=>value&&(value.constructor as typeof Value).type!=='null');
    const type=(sample?.constructor as typeof Value|undefined)?.type??this.operations.propertyType(property,this.data.data);
    summaryMenu(this.app,property,this.config.getDisplayName(property),type,readViewSummaries(this.config,[property])[property],event,key=>{
      void (async()=>{
        if(this.grid.activeEditor&&!(await this.grid.activeEditor.save()))return;
        try{setViewSummary(this.config,property,key);this.update();}catch(error){new Notice(`Could not save summary: ${String(error)}`);}
      })();
    });
  }

  private noteRank(entry:BasesEntry):number|undefined {
    const rank=numericRank(this.cellValue(entry,`note.${this.property}`).value),pending=this.operations.pending.get(entry.file.path);
    if(pending?.property===this.property){if(pending.rank===rank)this.operations.pending.delete(entry.file.path);else return pending.rank;}
    return rank;
  }
  private rankState(entry:BasesEntry):{rank:number|undefined;valid:boolean} {
    if(this.fileSequence.active())return {rank:undefined,valid:true};
    try {
      if(this.viewOrder.active()) {
        let seed:number|undefined;try{seed=this.noteRank(entry);}catch{/* Non-numeric seed properties do not disable view ordering. */}
        return {rank:this.viewOrder.rank(entry.file.path,seed),valid:entry.file.extension==='md'};
      }
      return {rank:this.noteRank(entry),valid:entry.file.extension==='md'};
    } catch{return {rank:undefined,valid:false};}
  }

  private groupBinding(property:BasesPropertyId,entry:BasesEntry):GroupBinding {
    return this.bindingValue(property,entry.file.path,this.groupCell(entry,property));
  }

  private nativeBinding(property:BasesPropertyId,entry:BasesEntry|undefined,key:Value|undefined):GroupBinding {
    const existing=entry?this.groupBinding(property,entry):undefined;
    if(existing&&!(key?.constructor as typeof Value|undefined)?.type)return existing;
    const value=nativeGroupValue(key),sourcePath=existing?.sourcePath??'';
    if(existing&&groupValueKey(groupIdentity(existing.value.value,this.app,sourcePath))===groupValueKey(groupIdentity(value.value,this.app,sourcePath)))return existing;
    // Metadata can reflect a completed move before groupedData catches up.
    // Never replace an old native group's key with its representative's new value.
    return {property,value,sourcePath,original:existing?.original};
  }

  private bindingValue(property:BasesPropertyId,sourcePath:string,original:CellValue):GroupBinding {
    const empty=property.startsWith('note.')&&(original.value===null||original.value===undefined||original.value==='');
    return {property,sourcePath,original:structuredClone(original),value:empty?{exists:false,value:undefined}:structuredClone(original)};
  }

  private vaultGroupBinding(file:TFile,property:BasesPropertyId):GroupBinding|undefined {
    const cell=this.vaultGroupValue(file,property);
    if(cell)return this.bindingValue(property,file.path,cell);
  }

  private vaultGroupValue(file:TFile,property:BasesPropertyId):CellValue|undefined {
    if(property.startsWith('note.')) {
      if(!this.app.metadataCache.getFileCache(file))return;
      return this.fileCell(file,property);
    }
    let value:string;
    switch(property) {
      case 'file.folder':value=file.path.includes('/')?file.path.slice(0,file.path.lastIndexOf('/')):'';break;
      case 'file.path':value=file.path;break;
      case 'file.name':value=file.name;break;
      case 'file.basename':value=file.basename;break;
      case 'file.ext':case 'file.extension':value=file.extension;break;
      case 'file.size':value=String(file.stat.size);break;
      default:return;
    }
    return {exists:true,value};
  }


  renameRow(oldId:string,newId:string){
    this.clearGroupEvidence();
    this.operations.renameReceipts(oldId,newId);this.state.rename(oldId,newId);
    try{this.viewOrder.rename(oldId,newId);}catch(error){new Notice('File renamed, but its view rank could not be saved: '+String(error),8000);}
    // The active move saves its paths together with both groups, then replays the rename for other views.
    if(this.operations.isSequenceRename(newId))return;
    try{this.fileSequence.rename(oldId,newId,this.operations.orderEdits());}catch(error){new Notice('File renamed, but its sequence position could not be saved: '+String(error),8000);}
  }
  deleteRow(path:string){
    this.clearGroupEvidence();
    try{this.fileSequence.delete(path);}catch(error){new Notice('Could not remove deleted files from the file sequence: '+String(error),8000);}
  }
  canUndo(kind:'edit'|'order'){return kind==='edit'?!!this.operations.editHistory.length:!!(this.operations.viewOrderUndo||this.operations.undoReceipt);}
  undo(kind:'edit'|'order'){return kind==='edit'?this.operations.undoEdit():this.operations.undo();}
  private sequenceToken(binding:GroupBinding){
    return this.groupToken(binding.value.value,binding.sourcePath);
  }
  private groupToken(value:unknown,path:string){
    return groupValueKey(groupIdentity(value,this.app,path));
  }
  private recordNativeMoves(edits:CellEdit[]){
    const property=nativeGroupProperty(this.config);
    if(!property)return;
    for(const {before,after} of edits){
      if(before.property!==property)continue;
      const from=this.bindingValue(property,before.path,{exists:before.exists,value:before.value});
      const to=this.bindingValue(property,after.path,{exists:after.exists,value:after.value});
      const token=this.sequenceToken(to);
      if(this.sequenceToken(from)===token)continue;
      let key=this.nativeKeys.get(JSON.stringify([property,token]));
      if(!key&&this.nativeTarget)try{
        const target:unknown=JSON.parse(this.nativeTarget);
        if(Array.isArray(target)&&target[0]==='native'&&typeof target[1]==='string'&&typeof target[2]==='string')
          key={type:target[1],label:target[2]};
      }catch{/* An opaque group identifier cannot supply a native partition key. */}
      this.nativeMoves.set(after.path,{before:from,after:to,until:Date.now()+2500,seenAfter:false,key});
    }
  }

  private reconcileNativeMoves(partitions:Partition[],property:BasesPropertyId){
    const byId=new Map<string,Partition|null>(),byToken=new Map<string,Partition>();
    for(const part of partitions){
      if(part.key?.binding)byToken.set(this.sequenceToken(part.key.binding),part);
      for(const id of part.ids)byId.set(id,byId.has(id)?null:part);
    }
    const removed=new Map<Partition,Set<string>>();
    for(const [path,move] of this.nativeMoves){
      const id=this.state.existingId(path),entry=id===undefined?undefined:this.entries.get(id),source=id===undefined?undefined:byId.get(id);
      const token=this.sequenceToken(move.after),prior=this.sequenceToken(move.before),binding=source?.key?.binding;
      const observed=binding&&this.sequenceToken(binding);
      if(id===undefined||!entry||!source||move.after.property!==property||observed!==prior||Date.now()>move.until){
        this.nativeMoves.delete(path);continue;
      }
      // A newer cache value takes precedence over the just-written overlay.
      if(property.startsWith('note.')&&this.app.metadataCache.getFileCache(entry.file)){
        const fm=fileProperties(this.app,entry.file),name=property.slice(5);
        const raw=this.groupToken(fm[name],path);
        if(raw!==token&&(raw!==prior||move.seenAfter)){
          this.nativeMoves.delete(path);
          const key=path+'\0'+property,overlay=this.operations.cellOverrides.get(key);
          if(overlay&&this.groupToken(overlay.snapshot.value,path)===token)this.operations.cellOverrides.delete(key);
          continue;
        }
        move.seenAfter||=raw===token;
      }
      let target=byToken.get(token);
      if(!target){
        const key=move.key??{label:String(move.after.value.value??''),type:move.after.value.exists?typeof move.after.value.value:'empty'};
        target={ids:[],key:{...key,binding:move.after}};
        partitions.push(target);byToken.set(token,target);
      }
      target.ids.push(id);
      const paths=removed.get(source)??new Set<string>();paths.add(id);removed.set(source,paths);
    }
    for(const [part,ids] of removed)part.ids=part.ids.filter(id=>!ids.has(id));
  }
  private sequenceMoves(paths:string[],bindings:GroupBinding[],anchor?:string):SequenceMove[]{
    const values=new Map(bindings.map(binding=>[binding.property,this.sequenceToken(binding)]));
    const destination=anchor?this.sequenceLocations.get(anchor):undefined;
    if(anchor&&!destination)throw new Error('The destination row changed. Try the move again.');
    return paths.map(path=>{
      const from=this.sequenceLocations.get(path);
      if(!from)throw new Error('The source rows changed. Try the move again.');
      const tokens=JSON.parse(from.key) as string[];
      this.sequenceProperties.forEach((property,index)=>{tokens[index]=values.get(property)??tokens[index];});
      return {path,from:from.key,to:destination?.key??JSON.stringify(tokens)};
    });
  }
  async moveGroup(ids:string[],group:GroupTarget,drop?:Position){
    const trace=timeGroupMove(ids.length,this.host.container.ownerDocument.defaultView);
    const paths=ids.map(id=>this.state.path(id));
    const target={...group,rows:group.rows.map(row=>({...row,path:this.state.path(row.id)}))};
    const position=drop?{...drop,path:this.state.path(drop.rowId)}:undefined;
    const revision=this.grid.layoutRevision;
    try {
      if(this.grid.activeEditor)throw new Error('Finish the active cell edit before moving rows.');
      const entries=new Map(this.data.data.map(entry=>[entry.file.path,entry]));
      const moved=[...new Set(paths)];if(!moved.length)return;
      if(target.unknownNative) {
        const sourceNative=this.data.groupedData.find(group=>group.entries.some(entry=>entry.file.path===target.rows[0]?.path));
        if(!sourceNative||moved.some(path=>!sourceNative.entries.some(entry=>entry.file.path===path)))throw new Error('The native grouping property could not be identified. Reopen the Base before moving across native groups.');
      }
      const sequence=this.fileSequence.active();
      const scope=this.sequenceScope;
      const sequenceMoves=sequence?this.sequenceMoves(moved,target.bindings,position?.path):undefined;
      let orderEdit=sequenceMoves&&this.fileSequence.plan(scope,this.fileSequence.baseline(scope),sequenceMoves,position);
      const membershipChanges=sequenceMoves?new Set(sequenceMoves.filter(move=>move.from!==move.to).map(move=>move.path)):undefined;
      const bindings=new Map<BasesPropertyId,GroupBinding>();
      const reads=new CellReads(),anchors:{file:TFile;property:BasesPropertyId;expected:CellValue}[]=[];
      for(const binding of target.bindings) {
        const property=propertyId(binding.property),previous=bindings.get(property);
        if(previous&&!sameValue({exists:true,value:groupIdentity(previous.value.value,this.app,previous.sourcePath)},{exists:true,value:groupIdentity(binding.value.value,this.app,binding.sourcePath)}))throw new Error('The destination has conflicting grouping values.');
        bindings.set(property,binding);
        if((!membershipChanges||membershipChanges.size)&&binding.property.startsWith('note.')&&binding.sourcePath&&binding.original) {
          const file=this.app.vault.getFileByPath(binding.sourcePath);if(!file)throw new Error('The destination note disappeared.');
          reads.add(file,property);anchors.push({file,property,expected:binding.original});
        }
      }
      const pathsToChange=membershipChanges?[...membershipChanges]:moved;
      for(const path of pathsToChange){
        const entry=entries.get(path);if(!entry)throw new Error(`Missing row: ${path}`);
        for(const property of bindings.keys())if(editableProperty(property,entry.file.extension))reads.add(entry.file,property);
      }
      // Prepare sparse rank guards before reading so one file can supply grouping and rank properties.
      const rankProperty=`note.${this.property}` as BasesPropertyId;
      const ranks=new Map<string,number|undefined>();
      let planned:ReturnType<typeof planOrder>=[],guards:ReturnType<typeof rankGuards>=[];
      if(!sequence&&position&&target.leaf&&(this.viewOrder.active()||!bindings.has(rankProperty))) {
        if(!this.valid)throw new Error('Choose a numeric ordering property before positioning rows.');
        const moving=new Set(moved),order=target.rows.map(row=>row.path).filter(path=>!moving.has(path));
        const index=order.indexOf(position.path);if(index<0)return;
        order.splice(index+Number(position.below),0,...moved);
        const ranked=order.map(path=>{const entry=entries.get(path);if(!entry)throw new Error('The destination rows changed.');return {path,rank:this.rankState(entry).rank};});
        const sameOrder=order.length===target.rows.length&&order.every((path,index)=>path===target.rows[index].path);
        planned=sameOrder?[]:planOrder(ranked,moved,this.direction,rankPrecision(this.config.get('orderDecimals')));
        for(const change of planned)ranks.set(this.state.id(change.path),change.after);
        if(this.viewOrder.active())orderEdit=this.viewOrder.plan(this.data.data.map(entry=>({path:entry.file.path,rank:this.rankState(entry).rank})),planned);
        else{
          guards=rankGuards(ranked,planned,this.direction);
          for(const guard of guards)reads.add(entries.get(guard.path)!.file,rankProperty);
        }
      }
      if(trace)trace.sample.preparationFiles=reads.size;
      const readStart=trace?performance.now():0;
      const read=await reads.read(this.app);
      if(trace)trace.sample.preparationReadMs=performance.now()-readStart;
      const fresh:NonNullable<BatchHooks['guards']>=[];
      for(const {file,property,expected} of anchors){
        const value=read(file,property);
        if(!value||value.path!==file.path||this.app.vault.getFileByPath(value.path)!==file||!sameValue(value,expected))
          throw new Error('The destination group changed. Try the move again.');
        fresh.push({before:value,message:'The destination group changed. Try the move again.'});
      }
      const changes:CellChange[]=[];
      for(const path of pathsToChange) {
        const entry=entries.get(path);if(!entry||entry.file.path!==path||this.app.vault.getFileByPath(path)!==entry.file)throw new Error(`Missing row: ${path}`);
        let destinationPath=path;
        let rename=false;
        for(const binding of bindings.values())if(binding.property.startsWith('file.')&&editableProperty(propertyId(binding.property),entry.file.extension)) {
          const before=read(entry.file,propertyId(binding.property))!;
          if(!sameValue(before,binding.value)) {
            if(rename)throw new Error('A group move can change only one filename, folder or path property at once.');
            destinationPath=renameTarget(before,binding.value.value);rename=true;
          }
        }
        for(const binding of bindings.values()) {
          const property=propertyId(binding.property);
          if(!editableProperty(property,entry.file.extension)) {
            const current=entry.getValue(property)?.toString();
            if(current!==binding.value.value)throw new Error(`${this.config.getDisplayName(property)} is computed and cannot be changed by moving a row.`);
            continue;
          }
          const before=read(entry.file,property)!;
          if(sameValue({exists:true,value:groupIdentity(before.value,this.app,path)},{exists:true,value:groupIdentity(binding.value.value,this.app,binding.sourcePath)}))continue;
          const after={...binding.value,value:property.startsWith('note.')?rebaseGroupValue(binding.value.value,this.app,binding.sourcePath,destinationPath):binding.value.value};
          if(!this.localOrder&&property===rankProperty)ranks.set(this.state.id(path),after.exists?numericRank(after.value):undefined);
          changes.push({before,after});
        }
      }
      if(!this.viewOrder.active()&&guards.length){
        for(const guard of guards) {
          const before=read(entries.get(guard.path)!.file,rankProperty)!;
          if(numericRank(before.value)!==guard.rank)throw new Error('The destination ranks changed. Try the move again.');
          fresh.push({before,message:'The destination ranks changed. Try the move again.'});
        }
        for(const change of planned)changes.push({before:read(entries.get(change.path)!.file,rankProperty)!,after:{exists:true,value:change.after}});
      }
      if(this.disposed||revision!==this.grid.layoutRevision)throw new Error('The table changed during the move. Try again.');
      if(sequence&&!changes.length&&!orderEdit)return;
      if(trace)trace.sample.preparationMs=trace.elapsed();
      let finishVisual:((success:boolean)=>void)|undefined;
      this.moveTrace=trace;
      this.nativeTarget=group.nativeId;
      await this.operations.commitBatch(changes,true,orderEdit,false,{trace,guards:fresh,groupMove:true,validated:()=>{
        if(this.disposed||revision!==this.grid.layoutRevision)throw new Error('The table changed during the move. Try again.');
        const start=trace?performance.now():0,renaming=changes.some(({before})=>before.property.startsWith('file.'));
        if(!renaming)this.pendingCells=new Map(changes.map(({before,after})=>[before.path+'\0'+before.property,after]));
        const pending=this.grid.presentGroupMove(ids,group,drop,ranks,renaming);
        finishVisual=pending?.finish;
        if(!pending?.projected)this.pendingCells=undefined;
        if(trace){trace.sample.pendingRenderMs=performance.now()-start;if(pending)trace.visual(pending.visual,()=>this.grid.moveVisible(ids,group.key));}
      },finished:edits=>{
        this.pendingCells=undefined;
        if(trace&&edits){trace.sample.committedMs=trace.elapsed();trace.sample.outcome='committed';}
        finishVisual?.(!!edits);
      }});
      if(trace&&this.grid.moveVisible(ids,group.key))trace.visual('committed',()=>this.grid.moveVisible(ids,group.key));
      new Notice(`Moved ${moved.length} row${moved.length===1?'':'s'}. Use Undo edit to restore.`);
    } catch(error){
      if(trace)trace.sample.outcome='failed';
      new Notice(`Could not move rows: ${error instanceof Error?error.message:String(error)}`,8000);
    } finally{
      this.pendingCells=undefined;
      this.nativeTarget=undefined;
      if(this.moveTrace===trace)this.moveTrace=undefined;
      trace?.finish();
    }
  }
  async reorder(id:string,targetId:string,below:boolean,group:OrderedRow[]){
    const source=this.state.path(id),target=this.state.path(targetId);
    const rows=group.map(row=>({rank:row.rank,path:this.state.path(row.id)}));
    if (!this.valid || this.operations.busy || this.grid.activeEditor) return;
    try {
      if(this.fileSequence.active()){
        if(source===target)return;
        const scope=this.sequenceScope;
        const moves=this.sequenceMoves([source],[],target);
        const order=this.fileSequence.plan(scope,this.fileSequence.baseline(scope),moves,{path:target,below});
        if(order){order.redo();this.operations.viewOrderUndo=order;this.operations.undoReceipt=undefined;this.update();}
        return;
      }
      const changes=planMove(rows,source,target,below,this.direction,rankPrecision(this.config.get('orderDecimals')));
      if(this.viewOrder.active()){const order=this.viewOrder.plan(this.data.data.map(entry=>({path:entry.file.path,rank:this.rankState(entry).rank})),changes);if(order){order.redo();this.operations.viewOrderUndo=order;this.operations.undoReceipt=undefined;this.update();}return;}
      if (changes.length) await this.operations.execute({property:this.property,changes,originals:new Map(),baseline:rows.map(({path,rank})=>({path,rank})),direction:this.direction});
    } catch(error){new Notice(`Could not reorder rows: ${String(error)}`,8000);}
  }

  renderGroupValue(host:HTMLElement,id:string,column:string){
    if(column.startsWith('note.'))return false;
    const value=this.entries.get(id)?.getValue(propertyId(column));if(!value)return false;
    value.renderTo(host,this.app.renderContext);return true;
  }
  renderValue(host:HTMLElement,value:unknown,id:string){return renderPropertyLinks(host,value,this.app,id);}
  renderCell(content:HTMLElement,id:string,column:string){
    const entry=this.entry(id),property=propertyId(column);
      if (property==='file.name' || property==='file.basename') {
        const link=content.createEl('a',{cls:'internal-link manual-order-file-link',text:entry.file.basename,href:entry.file.path});
        link.dataset.gridRowLink='';link.draggable=true;
        link.addEventListener('dragstart',event=>{
          if(!event.dataTransfer)return;
          const paths=this.grid.selectedIds(id).map(row=>this.state.path(row));
          const files=paths.map(path=>this.app.vault.getFileByPath(path)).filter((file):file is TFile=>!!file);
          if(!files.length)return;
          writeNoteLinksDrag(event.dataTransfer,files);startNativeFileDrag(this.app,event,files);event.stopImmediatePropagation();
        },true);
        link.addEventListener('dragend',()=>clearLinkDropTargets(link.ownerDocument));
        link.onclick=event=>{event.preventDefault();void this.app.workspace.openLinkText(this.state.path(id),'',Keymap.isModEvent(event));};
        link.onauxclick=event=>{if(event.button===1){event.preventDefault();void this.app.workspace.openLinkText(this.state.path(id),'','tab');}};
        link.onmouseover=event=>this.app.workspace.trigger('hover-link',{event,source:'bases',hoverParent:this.app.renderContext,targetEl:link,linktext:entry.file.path});
        const rename=content.createEl('button',{cls:'manual-order-rename',attr:{'aria-label':`Rename ${entry.file.basename}`,title:'Rename file'}});
        setIcon(rename,'pencil');rename.onclick=event=>{event.stopPropagation();void this.grid.editCell(id,property);};
        return true;
      }
      if(!this.localOrder&&property===`note.${this.property}`){const {rank}=this.rankState(entry);content.setText(rank===undefined?'':String(rank));return true;}
      if(property.startsWith('note.')&&editableProperty(property,entry.file.extension)){
        const current=this.cellValue(entry,property),type=this.operations.propertyType(property,this.data.data);
        if(type==='list'||Array.isArray(current.value)||type==='checkbox')return false;
        if(this.renderValue(content,current.value,entry.file.path))return true;
        if(this.operations.cellOverrides.has(entry.file.path+'\0'+property)||entry.getValue(property)?.toString()!==formatValue(current.value,type))return false;
      }
      entry.getValue(property)?.renderTo(content,this.app.renderContext);return true;
  }
  open(id:string,event:MouseEvent){void this.app.workspace.openLinkText(this.state.path(id),'',Keymap.isModEvent(event));}
  nativeDrag(ids:string[],event:DragEvent){
    const paths=ids.map(id=>this.state.path(id));
      if(event.dataTransfer) {
        const files=paths.map(path=>this.app.vault.getFileByPath(path)).filter((file):file is TFile=>!!file);
        event.dataTransfer.setData('text/plain',files.map(file=>`[[${file.path}]]`).join('\n'));
        if(!startNativeFileDrag(this.app,event,files))event.dataTransfer.effectAllowed='copyMove';
      }
  }
  copyRows(ids:string[]){const paths=ids.map(id=>this.state.path(id));return rowLinksForClipboard(paths,new Set(paths));}
  rememberCopy(text:string){this.plugin.propertyPaste.remember(text);}
  copyCell(id:string,column:string){
    const entry=this.entry(id),property=propertyId(column);
        if(property.startsWith('note.'))return formatValue(this.cellValue(entry,property).value,this.operations.propertyType(property,this.data.data));
        if(property==='file.name')return entry.file.name;
        if(property==='file.basename')return entry.file.basename;
        if(property==='file.path')return entry.file.path;
        if(property==='file.folder')return entry.file.parent?.path==='/'?'':entry.file.path.slice(0,Math.max(0,entry.file.path.lastIndexOf('/')));
        return entry.getValue(property)?.toString()??'';
  }
  bindCell(cell:HTMLElement,id:string,column:string){
    const property=propertyId(column);
      cell.addEventListener('dragover',event=>{
        if(!hasLinkDrag(event.dataTransfer) && !hasNoteLinksDrag(event.dataTransfer))return;
        event.stopPropagation();
        if(this.acceptsLinkDrop(this.entry(id),property)) {
          event.preventDefault();if(event.dataTransfer)event.dataTransfer.dropEffect='copy';cell.classList.add('manual-order-link-drop-target');
        }
      },true);
      cell.addEventListener('dragleave',event=>{
        if(!event.relatedTarget || !cell.contains(event.relatedTarget as Node))cell.classList.remove('manual-order-link-drop-target');
      });
      cell.addEventListener('drop',event=>{
        if(!hasLinkDrag(event.dataTransfer) && !hasNoteLinksDrag(event.dataTransfer))return;
        event.preventDefault();event.stopImmediatePropagation();clearLinkDropTargets(cell.ownerDocument);
        const links=hasNoteLinksDrag(event.dataTransfer)?readNoteLinksDrag(event.dataTransfer):[readLinkDrag(event.dataTransfer)].filter((link):link is DraggedLink=>!!link);
        if(!links?.length) {new Notice('The dragged link is invalid.');return;}
        void this.dropLinks(this.entry(id),property,links);
      },true);
  }
  private acceptsLinkDrop(entry:BasesEntry,property:BasesPropertyId):boolean {
    if(this.operations.busy || entry.file.extension!=='md' || !property.startsWith('note.') || !editableProperty(property,entry.file.extension) || property===`note.${this.property}`)return false;
    const type=this.operations.propertyType(property,this.data.data);return type==='text'||type==='list';
  }

  private async dropLinks(entry:BasesEntry,property:BasesPropertyId,payloads:DraggedLink[]) {
    try {
      if(this.disposed)return;
      await this.operations.loadPropertyTypes();
      if(!this.acceptsLinkDrop(entry,property))throw new Error('Drop links into a writable Text or List property.');
      const editor=this.grid.activeEditor;
      const activeCell=editor?.element.closest<HTMLElement>('td');
      if(payloads.length===1 && editor && activeCell?.dataset.path===this.state.id(entry.file.path) && activeCell.dataset.property===property) {
        const added=await editor.addLink(linkForDestination(this.app,payloads[0],entry.file.path));
        if(added || this.grid.activeEditor===editor)return;
      } else if(editor && !(await editor.save()))return;
      if(this.disposed)return;
      const type=this.operations.propertyType(property,this.data.data);
      if(type!=='text'&&type!=='list')throw new Error('The target property type changed. Please try again.');
      const before=await readCell(this.app,entry.file,property);
      let value:unknown=before.value;
      for(const payload of payloads)value=appendLinkValue(value,type,linkForDestination(this.app,payload,entry.file.path)).value;
      await this.operations.commitCell(before,{exists:true,value});
    } catch(error) {new Notice(`Could not add link: ${error instanceof Error?error.message:String(error)}`,8000);}
  }

  async paste(range:CellAddress[][],values:string[][]){
      if(this.operations.busy)throw new Error('Another change is saving. Please try again.');
      await this.operations.loadPropertyTypes();
      const changes:CellChange[]=[];
      for(let r=0;r<range.length;r++) {
        if(range[r].filter(cell=>cell.columnId.startsWith('file.')).length>1)throw new Error('Paste into only one filename, path, or folder column per row at a time.');
        const file=this.app.vault.getFileByPath(this.state.path(range[r][0].rowId));if(!file)throw new Error(`Missing file: ${range[r][0].rowId}`);
        const snapshots=await readCells(this.app,file,range[r].map(cell=>cell.columnId as BasesPropertyId));
        for(let c=0;c<range[r].length;c++) {
          const before=snapshots[c],raw=values[r][c];
          try {
            let after:CellValue;
            if(before.property.startsWith('file.')) {
              let value=raw.trim();
              if(before.property==='file.name'&&value&&!value.toLowerCase().endsWith(`.${file.extension.toLowerCase()}`))value+=`.${file.extension}`;
              after={exists:true,value};
            } else {
              const type=before.property===`note.${this.property}`?'number':this.operations.propertyType(before.property,this.data.data);
              after=parsePastedValue(raw,type);
            }
            changes.push({before,after});
          } catch(error) {throw new Error(`${file.basename}, ${this.config.getDisplayName(before.property)}: ${error instanceof Error?error.message:String(error)}`);}
        }
      }
      if(this.disposed)return;
      const edits=await this.operations.commitBatch(changes);
      new Notice(edits.length?`Pasted into ${edits.length} cell${edits.length===1?'':'s'}.`:'The selected cells already contain these values.');
  }
  async beginEdit(id:string,column:string):Promise<EditSession>{
    const entry=this.entry(id),property=propertyId(column);
    await this.operations.loadPropertyTypes();
    let snapshot=await readCell(this.app,entry.file,property);
    const type=property===`note.${this.property}`?'number':this.operations.propertyType(property,this.data.data);
    return {before:toGridCell(snapshot),type,options:{multiline:property.startsWith('note.'),assist:property.startsWith('note.')?editorAssist(this.app,entry.file.path):undefined},save:async next=>{
      if(this.disposed)throw new Error('The view was closed.');
      if(property===`note.${this.property}`&&next.exists)numericRank(next.value);
      snapshot=await this.operations.commitCell(snapshot,next);
    }};
  }
  private cellValue(entry:BasesEntry, property:BasesPropertyId): CellValue {
    return this.fileCell(entry.file,property);
  }
  private fileCell(file:TFile,property:BasesPropertyId):CellValue{
    const pending=this.pendingCells?.get(file.path+'\0'+property);
    if(pending)return pending;
    const fm=fileProperties(this.app,file);
    const value={exists:Object.hasOwn(fm,property.slice(5)),value:fm[property.slice(5)]};
    const key=`${file.path}\0${property}`;
    const override=this.operations.cellOverrides.get(key);
    if(override) {
      if(sameValue(value,override.snapshot)||override.until<Date.now()) this.operations.cellOverrides.delete(key);
      // Edit snapshots also contain a live TFile (and its circular vault graph).
      // Cell consumers need only the serializable property payload.
      else return {exists:override.snapshot.exists,value:override.snapshot.value};
    }
    return value;
  }

}
