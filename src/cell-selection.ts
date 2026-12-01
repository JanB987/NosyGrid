export interface SelectionRow {path:string;scope:Element|null;columns?:string[]}
interface Point {key:string;path:string;property:string;row:number;column:number;scope:Element|null}
type MountedPoint=Point&{cell:HTMLTableCellElement};
interface Gesture {pointer:number;x:number;y:number;anchor:string;shift:boolean;dragging:boolean;lastX:number;lastY:number;scroller:HTMLElement}
const INTERACTIVE='a,[role=link],[role=button],[role=separator],button,input,textarea,select,[contenteditable=true],.manual-order-editor';
const cellKey=(path:string|undefined,property:string|undefined)=>JSON.stringify([path,property]);
const keyOf=(cell:HTMLElement)=>cellKey(cell.dataset.path,cell.dataset.property);

/** Presentation-only, rectangular selection. Editing starts only after a non-drag click. */
export class CellSelection {
  private rows:SelectionRow[]=[];
  private columns:string[]=[];
  private rowIndices=new Map<string,number[]>();
  private points=new Map<string,MountedPoint>();
  private byElement=new Map<HTMLTableCellElement,MountedPoint>();
  private selected=new Set<string>();
  private anchor?:string;
  private end?:string;
  private gesture?:Gesture;
  private suppressClick=false;
  private frame?:number;
  private focusAfterRender?:string;
  private settingFocus=false;
  private rangeStamp?:string;
  private doc:Document;

  constructor(private root:HTMLElement,private reveal?:(path:string,property:string,scope:Element|null)=>HTMLElement|undefined,private scrolled?:()=>void) {
    this.doc=root.ownerDocument;
    root.addEventListener('pointerdown',this.down,true);root.addEventListener('click',this.click,true);
    root.addEventListener('keydown',this.keydown,true);root.addEventListener('focusin',this.focusin);
    root.addEventListener('dragstart',this.nativeDrag,true);
    this.doc.addEventListener('pointermove',this.move,{capture:true,passive:false});
    this.doc.addEventListener('pointerup',this.up,true);this.doc.addEventListener('pointercancel',this.cancel,true);
    this.doc.addEventListener('pointerdown',this.outside,true);
    this.doc.defaultView?.addEventListener('blur',this.cancel);
  }

  beforeRender() {
    const cell=this.doc.activeElement;
    this.focusAfterRender=cell?.matches('td[data-property]')&&this.root.contains(cell)?keyOf(cell as HTMLElement):undefined;
  }
  refresh(mounted?:HTMLTableCellElement[][]) {
    const source=mounted??[...this.root.querySelectorAll<HTMLTableRowElement>('.manual-order-table > tbody > tr')]
      .map(row=>[...row.cells].filter(cell=>cell.dataset.property!==undefined));
    this.setLayout(source.flatMap(cells=>cells.length?[{
      path:cells[0].dataset.path!,scope:cells[0].closest('.manual-order-board-column'),columns:cells.map(cell=>cell.dataset.property!)
    }]:[]),[]);
    this.mount(source.flat());
  }

  setLayout(rows:SelectionRow[],columns:string[]) {
    this.rangeStamp=undefined;
    this.rows=rows;this.columns=columns;this.rowIndices.clear();
    for(const [index,{path}] of rows.entries()){
      const indices=this.rowIndices.get(path);
      if(indices)indices.push(index);else this.rowIndices.set(path,[index]);
    }
    const anchor=this.lookup(this.anchor);
    this.selected=new Set([...this.selected].filter(key=>{
      const point=this.lookup(key);
      return point&&(!anchor||point.scope===anchor.scope);
    }));
    if(this.anchor&&!anchor)this.anchor=this.selected.values().next().value;
    if(this.end&&(!this.lookup(this.end)||!this.selected.has(this.end)))this.end=this.anchor;
    if(this.gesture&&!this.lookup(this.gesture.anchor))this.stop();
  }

  mount(cells:Iterable<HTMLTableCellElement>) {
    this.points.clear();this.byElement.clear();
    for(const cell of cells){
      const point=this.lookup(keyOf(cell),cell.closest('.manual-order-board-column'));
      if(!point)continue;
      const mounted={...point,cell};
      this.points.set(point.key,mounted);this.byElement.set(cell,mounted);
      if(!cell.hasAttribute('role'))cell.setAttribute('role','gridcell');
      if(cell.tabIndex!==0)cell.tabIndex=0;
    }
    this.paint();
    if(this.focusAfterRender)this.focus(this.lookup(this.focusAfterRender),false);
    this.focusAfterRender=undefined;
  }

  private lookup(key?:string,scope?:Element|null):Point|undefined {
    if(!key)return;
    const pair:unknown=JSON.parse(key);
    if(!Array.isArray(pair))return;
    const [path,property]=pair as unknown[];
    if(typeof path!=='string'||typeof property!=='string')return;
    const indices=this.rowIndices.get(path);
    const row=scope===undefined?indices?.[0]:indices?.find(index=>this.rows[index].scope===scope);
    if(row===undefined)return;
    const entry=this.rows[row],column=(entry.columns??this.columns).indexOf(property);
    if(column>=0)return {key,path,property,row,column,scope:entry.scope};
  }
  private coordinates(row:number,column:number):Point|undefined {
    const entry=this.rows[row];
    if(!entry)return;
    const property=(entry.columns??this.columns)[column];
    if(property!==undefined)return {key:cellKey(entry.path,property),path:entry.path,property,row,column,scope:entry.scope};
  }

  selectCell(cell:HTMLTableCellElement) {
    const key=keyOf(cell);if(!this.byElement.has(cell))return;
    this.rangeStamp=undefined;this.anchor=key;this.end=key;this.selected=new Set([key]);this.paint();
  }
  clear() {this.stop();this.rangeStamp=undefined;this.selected.clear();this.anchor=undefined;this.end=undefined;this.paint();}

  getRange():{path:string;property:string}[][] {
    if(!this.selected.size)return [];
    let top=Infinity,bottom=-1,left=Infinity,right=-1;
    for(const key of this.selected){
      const point=this.lookup(key);
      if(!point)continue;
      top=Math.min(top,point.row);bottom=Math.max(bottom,point.row);
      left=Math.min(left,point.column);right=Math.max(right,point.column);
    }
    const result:{path:string;property:string}[][]=[];
    for(let r=top;r<=bottom;r++) {
      const row:{path:string;property:string}[]=[];
      for(let c=left;c<=right;c++) {
        const point=this.coordinates(r,c);if(!point||!this.selected.has(point.key))throw new Error('Select one rectangular range before pasting.');
        row.push({path:point.path,property:point.property});
      }
      result.push(row);
    }
    return result;
  }

  private point(target:EventTarget|null):MountedPoint|undefined {
    const cell=(target as Element|null)?.closest?.<HTMLTableCellElement>('td[data-property]');
    return cell?this.byElement.get(cell):undefined;
  }
  private readonly down=(event:PointerEvent)=>{
    this.suppressClick=false;
    if(event.button!==0||event.isPrimary===false||event.pointerType==='touch'||(event.target as Element).closest(INTERACTIVE))return;
    const point=this.point(event.target);if(!point)return;
    event.preventDefault();
    const initial=event.shiftKey?this.lookup(this.anchor):undefined;
    const anchor=initial&&initial.scope===point.scope?initial.key:point.key;
    this.anchor=anchor;this.range(anchor,point.key);
    this.gesture={pointer:event.pointerId,x:event.clientX,y:event.clientY,lastX:event.clientX,lastY:event.clientY,anchor,shift:event.shiftKey,dragging:false,
      scroller:point.cell.closest<HTMLElement>('[data-group-scroll-key]')??this.root};
  };
  private readonly move=(event:PointerEvent)=>{
    const gesture=this.gesture;if(!gesture||event.pointerId!==gesture.pointer)return;
    gesture.lastX=event.clientX;gesture.lastY=event.clientY;
    if(!gesture.dragging&&Math.hypot(event.clientX-gesture.x,event.clientY-gesture.y)<5)return;
    if(!gesture.dragging) {
      gesture.dragging=true;this.root.classList.add('manual-order-selecting');
      this.doc.getSelection()?.removeAllRanges();
      try{this.root.setPointerCapture(event.pointerId);}catch{/* Document events also cover browsers without capture. */}
    }
    event.preventDefault();this.updateEnd();this.scheduleScroll();
  };
  private readonly up=(event:PointerEvent)=>{
    if(!this.gesture||event.pointerId!==this.gesture.pointer)return;
    const selecting=this.gesture.dragging||this.gesture.shift;
    if(selecting){event.preventDefault();this.suppressClick=true;}
    const end=this.end?this.points.get(this.end):undefined;
    this.stop();if(selecting || (end&&!end.cell.classList.contains('manual-order-editable')))this.focus(end);
  };
  private readonly cancel=()=>this.stop();
  private readonly outside=(event:PointerEvent)=>{if(!this.root.contains(event.target as Node)&&!(event.target as Element).closest?.('.manual-order-bases'))this.clear();};
  private readonly click=(event:MouseEvent)=>{
    if(this.suppressClick&&event.detail!==0){this.suppressClick=false;event.preventDefault();event.stopImmediatePropagation();}
  };
  private readonly nativeDrag=(event:DragEvent)=>{if(this.gesture){event.preventDefault();event.stopImmediatePropagation();}};
  private readonly focusin=(event:FocusEvent)=>{
    if(this.settingFocus||this.gesture||event.target!==(event.target as Element)?.closest?.('td[data-property]'))return;
    const point=this.point(event.target);if(point)this.selectCell(point.cell);
  };
  private readonly keydown=(event:KeyboardEvent)=>{
    if((event.target as Element).closest(INTERACTIVE))return;
    if(event.key==='Escape'&&this.selected.size){event.preventDefault();event.stopPropagation();this.clear();return;}
    if(!event.shiftKey||!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(event.key))return;
    const point=this.lookup(this.end)??this.point(event.target);if(!point)return;
    const dy=event.key==='ArrowUp'?-1:event.key==='ArrowDown'?1:0;
    const dx=event.key==='ArrowLeft'?-1:event.key==='ArrowRight'?1:0;
    let row=point.row;
    if(dy){
      let candidate=row+dy;
      while(this.rows[candidate]&&this.rows[candidate].scope!==point.scope)candidate+=dy;
      if(this.rows[candidate])row=candidate;
    }
    const column=Math.max(0,Math.min((this.rows[row].columns??this.columns).length-1,point.column+dx));
    const target=this.coordinates(row,column);if(!target)return;
    this.anchor??=point.key;this.range(this.anchor,target.key);
    event.preventDefault();event.stopPropagation();this.focus(target);
  };

  private range(anchorKey:string,endKey:string) {
    const stamp=JSON.stringify([anchorKey,endKey]);if(stamp===this.rangeStamp)return;this.rangeStamp=stamp;
    const anchor=this.lookup(anchorKey),end=this.lookup(endKey);if(!anchor||!end)return;
    this.end=endKey;this.selected.clear();
    for(let row=Math.min(anchor.row,end.row);row<=Math.max(anchor.row,end.row);row++) {
      for(let col=Math.min(anchor.column,end.column);col<=Math.max(anchor.column,end.column);col++) {
        const point=this.coordinates(row,col);if(point)this.selected.add(point.key);
      }
    }
    this.paint();
  }
  private paint() {
    for(const point of this.byElement.values()) {
      const selected=this.selected.has(point.key);
      point.cell.classList.toggle('manual-order-cell-selected',selected);
      if(point.cell.getAttribute('aria-selected')!==String(selected))point.cell.setAttribute('aria-selected',String(selected));
      point.cell.classList.toggle('manual-order-selection-anchor',selected&&point.key===this.anchor);
    }
    this.root.dataset.selectedCellCount=String(this.selected.size);
  }
  private focus(point:Point|undefined,reveal=true) {
    if(!point)return;
    this.settingFocus=true;
    try {
      const cell=(reveal?this.reveal?.(point.path,point.property,point.scope):undefined)??this.points.get(point.key)?.cell;
      cell?.focus({preventScroll:true});
    } finally {this.settingFocus=false;}
  }

  private at(x:number,y:number):Point|undefined {
    const anchor=this.lookup(this.anchor);
    const direct=this.point(this.doc.elementFromPoint?.(x,y));if(direct&&(!anchor||direct.scope===anchor.scope))return direct;
    const rows=new Map<number,MountedPoint[]>();
    for(const point of this.byElement.values())if(!anchor||point.scope===anchor.scope){
      const cells=rows.get(point.row);
      if(cells)cells.push(point);else rows.set(point.row,[point]);
    }
    const ordered=[...rows.values()].sort((a,b)=>a[0].row-b[0].row);
    const row=ordered.find(cells=>y<cells[0].cell.getBoundingClientRect().bottom)??ordered.at(-1);
    return row?.find(point=>x<=point.cell.getBoundingClientRect().right)??row?.at(-1);
  }
  private updateEnd() {
    const gesture=this.gesture;if(!gesture)return;
    const point=this.at(gesture.lastX,gesture.lastY);if(point)this.range(gesture.anchor,point.key);
  }
  private scheduleScroll() {
    if(this.frame!==undefined||!this.doc.defaultView?.requestAnimationFrame)return;
    this.frame=this.doc.defaultView.requestAnimationFrame(()=>{
      this.frame=undefined;const gesture=this.gesture;if(!gesture?.dragging)return;
      const horizontal=gesture.scroller;
      const vertical=horizontal.scrollHeight>horizontal.clientHeight?horizontal:this.root;
      const bounds=vertical.getBoundingClientRect();
      const horizontalBounds=horizontal.getBoundingClientRect();
      const speed=(value:number,start:number,end:number)=>value<start+28?-Math.min(24,(start+28-value)/2):value>end-28?Math.min(24,(value-end+28)/2):0;
      const dx=horizontal.scrollWidth>horizontal.clientWidth?speed(gesture.lastX,horizontalBounds.left,horizontalBounds.right):0;
      const dy=vertical.scrollHeight>vertical.clientHeight?speed(gesture.lastY,bounds.top,bounds.bottom):0;
      if(dx||dy){
        const left=horizontal.scrollLeft,top=vertical.scrollTop;
        horizontal.scrollLeft+=dx;vertical.scrollTop+=dy;
        if(horizontal.scrollLeft!==left||vertical.scrollTop!==top){this.scrolled?.();this.updateEnd();this.scheduleScroll();}
      }
    });
  }
  private stop() {
    const pointer=this.gesture?.pointer;this.gesture=undefined;this.root.classList.remove('manual-order-selecting');
    if(pointer!==undefined)try{this.root.releasePointerCapture(pointer);}catch{/* Pointer may already be released. */}
    if(this.frame!==undefined)this.doc.defaultView?.cancelAnimationFrame(this.frame);this.frame=undefined;
  }
  destroy() {
    this.stop();this.root.removeEventListener('pointerdown',this.down,true);this.root.removeEventListener('click',this.click,true);
    this.root.removeEventListener('keydown',this.keydown,true);this.root.removeEventListener('focusin',this.focusin);this.root.removeEventListener('dragstart',this.nativeDrag,true);
    this.doc.removeEventListener('pointermove',this.move,true);this.doc.removeEventListener('pointerup',this.up,true);this.doc.removeEventListener('pointercancel',this.cancel,true);
    this.doc.removeEventListener('pointerdown',this.outside,true);this.doc.defaultView?.removeEventListener('blur',this.cancel);
  }
}
