import type {EditorOptions} from '../cell-editor';
import type {EditorType,CellValue} from './values';
import type {GroupBinding} from '../grouping';

export type GridValue = string | number | boolean | null | Date | GridValue[] | {[key:string]:GridValue};
export type GridCell = {exists:false;value:undefined} | {exists:true;value:GridValue};
export interface GridColumn {id:string;label:string;type:EditorType;interactions?:Partial<Record<GridAction,boolean>>;readOnlyReason?:string}
export interface GridRow {id:string;label:string;sortKey?:string;rank?:number;orderable?:boolean}
export type ResultScope = {kind:'complete';total?:number} | {kind:'window';total?:number;continuation?:string};
export interface Partition {
  ids:string[];
  key?:{label:string;type:string;binding?:GroupBinding;render?:(el:HTMLElement)=>void};
}
export interface GridSnapshot {
  datasetId:string;
  revision:number;
  columns:GridColumn[];
  rows:GridRow[];
  scope:ResultScope;
  partitions?:Partition[];
  primaryProperty?:string;
  primaryScope?:unknown;
  sequenceOrder?:string[];
}
export interface OrderedRow {id:string;rank?:number}
export interface GroupTarget {key:string;bindings:GroupBinding[];rows:OrderedRow[];leaf:boolean;nativeId?:string;unknownNative?:boolean}
export interface Position {rowId:string;below:boolean}
export interface EditSession {
  before:GridCell;
  type:EditorType;
  options?:Pick<EditorOptions,'multiline'|'assist'>;
  save(next:GridCell):Promise<void>;
}
export type GridAction='edit'|'paste'|'moveGroup'|'sourceOrder'|'open'|'contextMenu'|'nativeDrag'|'links'|'summary';
export interface CellAddress {rowId:string;columnId:string}
export interface GridSummaries {
  begin():void;
  group(host:HTMLElement,rowIds:string[]):void;
  updateGroup?(host:HTMLElement,rowIds:string[]):void;
  total(rowIds:string[]):void;
  updateTotal?(rowIds:string[]):void;
  refresh(columns:string[]):void;
  menu(property:string,event:MouseEvent):void;
}

/** Row IDs are opaque. A snapshot describes the result currently available to this view. */
export interface GridSource {
  snapshot():GridSnapshot | undefined;
  subscribe(update:()=>void):()=>void;
  value(id:string,column:string):GridCell;
  can(action:GridAction,id?:string,column?:string):boolean;
  beginEdit?(id:string,column:string):Promise<EditSession>;
  paste?(range:CellAddress[][],values:string[][]):Promise<void>;
  moveGroup?(ids:string[],target:GroupTarget,position?:Position):Promise<void>;
  reorder?(id:string,target:string,below:boolean,rows:OrderedRow[]):Promise<void>;
  open?(id:string,event:MouseEvent):void;
  contextMenu?(id:string,event:MouseEvent):void;
  nativeDrag?(ids:string[],event:DragEvent):void;
  copyRows?(ids:string[]):string;
  rememberCopy?(text:string):void;
  copyCell?(id:string,column:string):string;
  summaries?(root:HTMLElement):GridSummaries;
  // Optional presentation of rich values and host-specific links.
  renderCell?(el:HTMLElement,id:string,column:string):boolean;
  bindCell?(cell:HTMLElement,id:string,column:string):void;
  renderValue?(el:HTMLElement,value:unknown,id:string):boolean;
  renderGroupValue?(el:HTMLElement,id:string,column:string):boolean;
  cellVersion?(id:string,column:string):unknown;
  // Content and permissions for this column depend only on the row and column layout.
  cellDependsOnLayout?(column:string):boolean;
  groupIdentity?(value:unknown,id:string):unknown;
  groupValue?(id:string,column:string):CellValue;
  binding?(column:string,id:string,value:CellValue):GroupBinding;
  canonicalValue?(value:unknown,id:string):unknown;
  findGroup?(bindings:GroupBinding[]):GroupBinding[]|undefined;
  groupMenu?(root:HTMLElement,render:(el:HTMLElement)=>void):{available:boolean;refresh():void;destroy():void};
  groupColumns?():string[];
  column?(id:string):GridColumn;
  validGroupColumn?(id:string):boolean;
  readonly busy?:boolean;
  readonly orderLabel?:string;
  readonly orderError?:string;
  readonly rowNoun?:string;
  readonly emptyMessage?:string;
  readonly emptyGroupMessage?:string;
  undo?(kind:'edit'|'order'):Promise<void>;
  canUndo?(kind:'edit'|'order'):boolean;
  valueOrigin?(id:string):string;
}
