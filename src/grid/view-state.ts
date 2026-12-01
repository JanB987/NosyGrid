import type {OrderedRow} from './contracts';

/** Layout and ordering settings belong to the mounted view. */
export interface GridViewState {
  readonly reorder?:(id:string,target:string,below:boolean,rows:OrderedRow[])=>Promise<void>;
  get(key:string):unknown;
  set(key:string,value:unknown):void;
}
