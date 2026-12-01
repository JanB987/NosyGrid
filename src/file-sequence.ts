import type {GridViewState} from './grid/view-state';
import type {OrderEdit} from './view-order';
import {isRecord} from './validation';

export const FILE_SEQUENCES_KEY='manualFileSequences';
export const NEW_FILES_KEY='manualFileSequenceNewFiles';
type Groups=Map<string,string[]>;
type Sequences=Map<string,Groups>;
export interface SequenceLocation {key:string;native?:string;currentNative?:string}
export interface SequenceMove {path:string;from:string;to:string}
const unique=(paths:string[])=>[...new Set(paths)];
const stored=(sequences:Sequences)=>Object.fromEntries([...sequences].map(([scope,groups])=>[scope,Object.fromEntries(groups)]));
const samePaths=(a:unknown,b:string[])=>Array.isArray(a)&&a.length===b.length&&b.every((path,index)=>a[index]===path);
const sameGroups=(a:Groups|undefined,b:Groups)=>a?.size===b.size&&[...b].every(([key,paths])=>samePaths(a.get(key),paths));

// Config objects can be replaced or edited in place by another view.
function matchesConfig(raw:unknown,sequences:Sequences) {
  if(!isRecord(raw)||Object.keys(raw).length!==sequences.size)return false;
  for(const [scope,groups] of sequences){
    const value=raw[scope];
    if(!isRecord(value)||Object.keys(value).length!==groups.size)return false;
    for(const [key,paths] of groups)if(!samePaths(value[key],paths))return false;
  }
  return true;
}

function readSequences(raw:unknown):Sequences {
  const sequences:Sequences=new Map();
  if(!isRecord(raw))return sequences;
  for(const [scope,value] of Object.entries(raw)){
    if(!isRecord(value))continue;
    const groups:Groups=new Map(),seen=new Set<string>();
    for(const [key,paths] of Object.entries(value)){
      if(!Array.isArray(paths))continue;
      groups.set(key,paths.filter((path:unknown):path is string=>{
        if(typeof path!=='string'||!path||seen.has(path))return false;
        seen.add(path);return true;
      }));
    }
    sequences.set(scope,groups);
  }
  return sequences;
}

function firstToken(key:string):unknown {
  try {
    const tokens:unknown=JSON.parse(key);
    return Array.isArray(tokens)?tokens[0]:undefined;
  } catch{return undefined;}
}

function updatePaths(groups:Groups,map:(path:string)=>string|undefined):boolean {
  let changed=false;
  const seen=new Set<string>();
  for(const [key,paths] of groups){
    const next=paths.flatMap(path=>{
      const value=map(path);
      if(!value||seen.has(value)){changed=true;return [];}
      changed||=value!==path;seen.add(value);return [value];
    });
    groups.set(key,next);
  }
  return changed;
}

export class FileSequence {
  private saving?:Sequences;
  private parsed:Sequences=new Map();
  private renameEdits=new WeakMap<OrderEdit,(path:(value:string)=>string)=>void>();
  private reportedError?:string;

  constructor(private config:()=>GridViewState,private refresh:()=>void,private exists:(path:string)=>boolean,private report:(error:unknown)=>void){}

  active(){return this.config().get('orderStorage')==='sequence';}
  get writing(){return this.saving!==undefined;}
  private saved(raw=this.config().get(FILE_SEQUENCES_KEY)){
    if(!matchesConfig(raw,this.parsed))this.parsed=readSequences(raw);
    return this.parsed;
  }
  private write(sequences:Sequences,notify=false){
    // A synchronous Bases notification during set should read the last committed order.
    this.saving=this.parsed;
    try {
      this.config().set(FILE_SEQUENCES_KEY,stored(sequences));
      this.parsed=sequences;
    } finally {
      this.saving=undefined;
    }
    if(notify)this.refresh();
  }

  /** Reconcile only the observed query result. Absence from the result is not deletion. */
  project(scope:string,observed:Map<string,SequenceLocation>,seed:()=>string[],busy:boolean):string[] {
    const raw=this.config().get(FILE_SEQUENCES_KEY);
    const cached=matchesConfig(raw,this.parsed);
    const saved=this.saving??(cached?this.parsed:(this.parsed=readSequences(raw)));
    if(this.saving||busy)return [...(saved.get(scope)?.values()??[])].flat();
    const current=saved.get(scope);
    const ungrouped=current?.get('[]');
    if(cached&&saved.size===1&&current?.size===1&&ungrouped?.length===observed.size&&
      ungrouped.every(path=>observed.get(path)?.key==='[]'))return ungrouped;
    const groups:Groups=new Map(),known=new Set<string>();
    let changed=!current;
    for(const [leaf,paths] of current??[]){
      const native=firstToken(leaf);
      const remaining=paths.filter(path=>{
        const location=observed.get(path);
        if(!location)return this.exists(path);
        // A saved destination matching live metadata takes precedence over stale groupedData.
        return location.key===leaf||(location.currentNative!==undefined&&location.currentNative===native&&location.native!==native);
      });
      changed||=remaining.length!==paths.length;
      remaining.forEach(path=>known.add(path));groups.set(leaf,remaining);
    }
    const arrivals:Groups=new Map();
    const candidates=current?[...observed.keys()].filter(path=>!known.has(path)).sort():unique([...seed(),...observed.keys()]);
    for(const path of candidates){
      const location=observed.get(path);
      if(!location||known.has(path))continue;
      const paths=arrivals.get(location.key)??[];
      paths.push(path);arrivals.set(location.key,paths);
    }
    const top=this.config().get(NEW_FILES_KEY)==='top';
    for(const [leaf,paths] of arrivals){
      const existing=groups.get(leaf)??[];
      groups.set(leaf,top?[...paths,...existing]:[...existing,...paths]);
    }
    const next=new Map(saved);next.set(scope,groups);
    for(const [key,other] of saved)if(key!==scope){
      let updated:Groups|undefined;
      for(const [leaf,paths] of other){
        const existing=paths.filter(path=>observed.has(path)||this.exists(path));
        if(existing.length!==paths.length){updated??=new Map(other);updated.set(leaf,existing);}
      }
      if(updated){next.set(key,updated);changed=true;}
    }
    if(changed||arrivals.size||(!cached&&!matchesConfig(raw,saved))){
      try {this.write(next);this.reportedError=undefined;}
      catch(error){if(this.reportedError!==String(error)){this.reportedError=String(error);this.report(error);}}
    }
    return [...groups.values()].flat();
  }

  baseline(scope:string){const groups=this.saved().get(scope);return groups&&new Map(groups);}

  plan(scope:string,before:Groups|undefined,moves:SequenceMove[],position?:{path:string;below:boolean}):OrderEdit|undefined {
    if(!before)throw new Error('Save the file sequence before moving rows.');
    const moving=new Set(moves.map(move=>move.path));
    const after:Groups=new Map([...before].map(([key,paths])=>[key,paths.filter(path=>!moving.has(path))]));
    const destinations:Groups=new Map();
    for(const move of moves){
      if(!before.get(move.from)?.includes(move.path))throw new Error('The file sequence changed. Try the move again.');
      const batch=destinations.get(move.to)??[];
      batch.push(move.path);destinations.set(move.to,batch);
    }
    for(const [leaf,paths] of destinations){
      const sequence=after.get(leaf)??[];
      const anchor=position?sequence.indexOf(position.path):-1;
      if(position&&anchor<0)throw new Error('The destination row changed. Try the move again.');
      sequence.splice(position?anchor+Number(position.below):0,0,...paths);
      after.set(leaf,sequence);
    }
    if(sameGroups(before,after))return;
    const check=(saved:Sequences,expected:Groups,renames?:ReadonlyMap<string,string>)=>{
      if(!this.active()||!sameGroups(saved.get(scope),expected)||moves.some(move=>!this.exists(renames?.get(move.path)??move.path)))
        throw new Error('The file sequence changed. Undo or reorder was cancelled.');
    };
    const apply=(expected:Groups,next:Groups,renames?:ReadonlyMap<string,string>)=>{
      const current=this.saved();check(current,expected,renames);
      const saved=new Map(current);saved.set(scope,new Map(next));
      if(renames?.size)for(const [key,groups] of saved){
        const updated=new Map(groups);updatePaths(updated,path=>renames.get(path)??path);saved.set(key,updated);
      }
      this.write(saved,true);
    };
    const edit:OrderEdit={
      saveAfterCells:true,validate:undo=>check(this.saved(),undo?after:before),
      redo:renames=>apply(before,after,renames),undo:renames=>apply(after,before,renames),
    };
    this.renameEdits.set(edit,rename=>{
      for(const groups of [before,after])for(const [key,paths] of groups)groups.set(key,unique(paths.map(rename)));
      for(const move of moves)move.path=rename(move.path);
    });
    return edit;
  }

  rename(oldPath:string,newPath:string,edits:OrderEdit[]){
    const rename=(path:string)=>path===oldPath||path.startsWith(oldPath+'/')?newPath+path.slice(oldPath.length):path;
    this.migratePaths(rename);
    for(const edit of edits)this.renameEdits.get(edit)?.(rename);
  }

  delete(path:string){this.migratePaths(value=>value===path||value.startsWith(path+'/')?undefined:value);}

  private migratePaths(map:(path:string)=>string|undefined){
    const saved=new Map(this.saved());
    let changed=false;
    for(const [key,groups] of saved){
      const updated=new Map(groups);
      if(updatePaths(updated,map)){saved.set(key,updated);changed=true;}
    }
    if(changed)this.write(saved);
  }
}
