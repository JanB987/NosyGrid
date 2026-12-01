import {Notice,type BasesViewConfig} from 'obsidian';
import {ROW_HEIGHT_KEY,readRowHeights} from '../../row-layout';
import type {GridViewState} from '../../grid/view-state';
import type {OrderedRow} from '../../grid/contracts';

/** Paths remain the on-disk keys. A rename keeps the mounted row's original identity. */
export class BasesViewState implements GridViewState {
  private ids=new Map<string,string>();
  private paths=new Map<string,string>();
  private sequence=0;
  constructor(private config:()=>BasesViewConfig,private localOrder:()=>boolean,
    private move:(id:string,target:string,below:boolean,rows:OrderedRow[])=>Promise<void>){}

  id(path:string):string {
    const existing=this.ids.get(path);
    if(existing!==undefined)return existing;
    const id=this.paths.has(path)?'\0row-'+(++this.sequence):path;
    this.ids.set(path,id);this.paths.set(id,path);
    return id;
  }
  path(id:string){return this.paths.get(id)??id;}
  existingId(path:string){return this.ids.get(path);}
  get(key:string){
    const raw=this.config().get(key);
    if(key!==ROW_HEIGHT_KEY||!raw)return raw;
    return Object.fromEntries([...readRowHeights(raw)].map(([path,height])=>[this.id(path),height]));
  }
  set(key:string,value:unknown){
    if(key===ROW_HEIGHT_KEY&&value)value=Object.fromEntries([...readRowHeights(value)].map(([id,height])=>[this.path(id),height]));
    this.config().set(key,value);
  }
  get reorder(){return this.localOrder()?this.move:undefined;}
  rename(oldPath:string,newPath:string){
    if(oldPath===newPath)return;
    const id=this.ids.get(oldPath);
    if(id!==undefined){this.ids.delete(oldPath);this.ids.set(newPath,id);this.paths.set(id,newPath);}
    const heights=readRowHeights(this.config().get(ROW_HEIGHT_KEY));
    const height=heights.get(oldPath);
    if(height===undefined)return;
    heights.delete(oldPath);heights.set(newPath,height);
    try{this.config().set(ROW_HEIGHT_KEY,Object.fromEntries(heights));}
    catch(error){new Notice('Could not save row height: '+String(error));}
  }
}
