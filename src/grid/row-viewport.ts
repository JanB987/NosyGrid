import {DEFAULT_ROW_HEIGHT} from '../row-layout';

const BUFFER=6*DEFAULT_ROW_HEIGHT;
const WINDOW_THRESHOLD=60;

interface Bounds {top:number;bottom:number;left:number;right:number}
interface Table<Row> {
  body:HTMLTableSectionElement;
  rows:Row[];
  offsets:number[];
  mounted:Map<Row,HTMLTableRowElement>;
  spacers:HTMLTableRowElement[];
  gaps:[number,number][];
  clips:HTMLElement[];
}
interface Anchor<Row> {row:Row;group:number;offset:number;scroller:HTMLElement}
export interface WindowChange {mounts:number;unmounts:number;moves:number}

function rowAt(offsets:number[],offset:number) {
  let low=0,high=offsets.length-1;
  while(low<high){
    const middle=(low+high)>>>1;
    if(offsets[middle+1]<=offset)low=middle+1;
    else high=middle;
  }
  return low;
}

function clientBox(element:HTMLElement):Bounds {
  const box=element.getBoundingClientRect();
  const top=box.top+element.clientTop,left=box.left+element.clientLeft;
  return {top,left,bottom:top+element.clientHeight,right:left+element.clientWidth};
}

/** Project each leaf table into its clipped viewport using the displayed row heights. */
export class RowViewport<Row> {
  enabled=false;
  private tables:Table<Row>[]=[];
  private outerClips:HTMLElement[]=[];
  private frame?:number;
  private observer?:ResizeObserver;
  private window:Window|null=null;
  private document?:Document;

  constructor(private root:HTMLElement,private height:(row:Row)=>number,private update:()=>void){
    this.rebindWindow();
  }

  rebindWindow(){
    const doc=this.root.ownerDocument;
    if(this.document===doc)return;
    this.unbindWindow();
    this.document=doc;
    this.window=doc.defaultView;
    doc.addEventListener('scroll',this.scroll,true);
    this.window?.addEventListener('resize',this.schedule);
    const Observer=doc.defaultView?.ResizeObserver;
    if(Observer)this.observer=new Observer(this.schedule);
    if(this.enabled){
      this.outerClips=this.clips(this.root.parentElement);
      this.observer?.observe(this.root);
      for(const table of this.tables){
        table.clips=this.clips(table.body.parentElement,this.root);
        this.observer?.observe(table.body);
      }
      this.schedule();
    }
  }

  private scroll=(event:Event)=>{
    const target=event.target as Node|null;
    if(target&&(this.root.contains(target)||target.contains?.(this.root)))this.schedule();
  };

  readonly schedule=()=>{
    if(!this.enabled||this.frame!==undefined)return;
    this.frame=this.window?.requestAnimationFrame(()=>{
      this.frame=undefined;
      this.update();
    });
  };

  private clips(parent:HTMLElement|null,stop?:HTMLElement){
    const clips:HTMLElement[]=[];
    for(let element=parent;element&&element!==stop;element=element.parentElement){
      const style=this.window?.getComputedStyle(element);
      if(style&&/(auto|scroll|hidden|clip)/.test(style.overflow+' '+style.overflowX+' '+style.overflowY))clips.push(element);
    }
    return clips;
  }

  reset(count:number){
    this.enabled=this.windowedFor(count);
    this.root.classList.toggle('manual-order-windowed',this.enabled);
    this.tables=[];
    this.observer?.disconnect();
    this.outerClips=this.enabled?this.clips(this.root.parentElement):[];
    if(this.enabled)this.observer?.observe(this.root);
  }
  windowedFor(count:number){return count>WINDOW_THRESHOLD;}

  add(body:HTMLTableSectionElement,rows:Row[]){
    const table:Table<Row>={body,rows,offsets:[],mounted:new Map(),spacers:[],gaps:[],
      clips:this.enabled?this.clips(body.parentElement,this.root):[]};
    this.tables.push(table);
    if(!this.enabled)return;
    this.index(table);
    if(rows.length)this.spacer(table,0,0,rows.length);
    this.observer?.observe(body);
  }

  private index(table:Table<Row>){
    const offsets=[0];
    for(const row of table.rows)offsets.push(offsets[offsets.length-1]+this.height(row));
    table.offsets=offsets;
  }

  reindex(groups?:Iterable<number>){
    if(this.enabled)for(const group of groups??this.tables.keys()){
      const table=this.tables[group];
      this.index(table);
      table.gaps.forEach(([start,end],gap)=>this.spacer(table,gap,Math.min(start,table.rows.length),Math.min(end,table.rows.length)));
      if(table.rows.length&&!table.mounted.size&&!table.spacers.length)this.spacer(table,0,0,table.rows.length);
    }
  }

  private spacer(table:Table<Row>,index:number,start:number,end:number){
    let row=table.spacers[index];
    if(!row){
      row=table.body.createEl('tr',{cls:'manual-order-row-gap',attr:{'aria-hidden':'true'}});
      row.createEl('td',{attr:{colspan:String((table.body.previousElementSibling?.firstElementChild?.children.length??1))}});
      table.spacers.push(row);
    }
    table.gaps[index]=[start,end];
    const size=(table.offsets[end]-table.offsets[start])+'px';
    if(row.style.getPropertyValue('--manual-order-row-height')!==size)row.style.setProperty('--manual-order-row-height',size);
    return row;
  }

  private bounds(table?:Table<Row>){
    const result=clientBox(this.root);
    if(this.window){
      result.top=Math.max(result.top,0);result.bottom=Math.min(result.bottom,this.window.innerHeight);
      result.left=Math.max(result.left,0);result.right=Math.min(result.right,this.window.innerWidth);
    }
    for(const clip of [...this.outerClips,...(table?.clips??[])]){
      const box=clientBox(clip);
      result.top=Math.max(result.top,box.top);result.bottom=Math.min(result.bottom,box.bottom);
      result.left=Math.max(result.left,box.left);result.right=Math.min(result.right,box.right);
    }
    if(table){
      const sticky=table.body.previousElementSibling?.querySelector('th')?.getBoundingClientRect();
      if(sticky)result.top=Math.max(result.top,sticky.bottom);
      const box=table.body.getBoundingClientRect();
      result.left=Math.max(result.left,box.left);result.right=Math.min(result.right,box.right);
    }
    return result;
  }

  private range(table:Table<Row>,buffer:number){
    const bounds=this.bounds(table),top=table.body.getBoundingClientRect().top;
    const count=table.rows.length;
    if(bounds.bottom<=bounds.top||bounds.right<=bounds.left||
      bounds.bottom+buffer<=top||bounds.top-buffer>=top+table.offsets[count])return [0,0] as const;
    const start=rowAt(table.offsets,bounds.top-top-buffer);
    const end=Math.min(count,rowAt(table.offsets,bounds.bottom-top+buffer)+1);
    return [start,end] as const;
  }

  capture(keep?:(row:Row,group:number)=>boolean):Anchor<Row>|undefined {
    for(const anchor of this.anchors(keep))return anchor;
  }

  captureHeightChange(groups:ReadonlySet<number>){
    const anchors:Anchor<Row>[]=[],seen=new Set<HTMLElement>();
    for(const anchor of this.anchors()){
      if(seen.has(anchor.scroller)||anchor.scroller!==this.root&&!groups.has(anchor.group))continue;
      seen.add(anchor.scroller);anchors.push(anchor);
    }
    return anchors;
  }

  private *anchors(keep?:(row:Row,group:number)=>boolean):Generator<Anchor<Row>> {
    if(!this.enabled)return;
    for(const [group,table] of this.tables.entries()){
      if(!table.rows.length)continue;
      const scroller=table.clips.find(clip=>clip.scrollTop>0)??this.root;
      if(!scroller.scrollTop)continue;
      let [index,end]=this.range(table,0);
      while(index<end&&keep&&!keep(table.rows[index],group))index++;
      if(index>=end)continue;
      const top=table.body.getBoundingClientRect().top+table.offsets[index];
      yield {row:table.rows[index],group,offset:top-clientBox(scroller).top,scroller};
    }
  }

  visible(group:number,index:number){
    if(!this.enabled)return true;
    const table=this.tables[group];
    if(!table)return false;
    const [start,end]=this.range(table,0);
    return index>=start&&index<end;
  }

  restore(anchor:Anchor<Row>,location:{group:number;index:number}){
    const table=this.tables[location.group];
    if(!this.enabled||!table)return;
    const key=anchor.scroller.dataset.groupScrollKey;
    const scroller=key?table.clips.find(clip=>clip.dataset.groupScrollKey===key)??this.root:this.root;
    const newOffset=table.body.getBoundingClientRect().top+table.offsets[location.index]-clientBox(scroller).top;
    scroller.scrollTop+=newOffset-anchor.offset;
  }

  reveal(group:number,index:number){
    const table=this.tables[group];
    if(!this.enabled||!table)return;
    // Board bodies may scroll horizontally, and can also have a bounded height.
    // Reveal the row through the innermost scrolling ancestor first.
    for(const scroller of [...table.clips,this.root,...this.outerClips]){
      const box=clientBox(scroller),body=table.body.getBoundingClientRect();
      const top=body.top+table.offsets[index],bottom=body.top+table.offsets[index+1];
      const header=table.body.previousElementSibling?.querySelector('th')?.getBoundingClientRect();
      const start=header&&header.top<=box.top+1?Math.max(box.top,Math.min(box.bottom,header.bottom)):box.top;
      if(top<start||bottom>box.bottom){
        scroller.scrollTop+=top<start||bottom-top>box.bottom-start?top-start:bottom-box.bottom;
      }
      if(body.left>=box.right||body.right<=box.left){
        scroller.scrollLeft+=body.left>=box.right?body.left-box.left:body.right-box.right;
      }
    }
  }

  hit(group:number,y:number){
    const table=this.tables[group];
    if(!this.enabled||!table?.rows.length)return;
    const offset=y-table.body.getBoundingClientRect().top;
    const index=rowAt(table.offsets,offset);
    const row=table.rows[index];
    if(row===undefined)return;
    return {row,below:offset>(table.offsets[index]+table.offsets[index+1])/2};
  }

  sync(pinned:ReadonlyMap<number,number[]>,mount:(row:Row,group:number)=>HTMLTableRowElement,unmount:(row:Row)=>void,
    canMount:(row:Row)=>boolean,preservePins:boolean):WindowChange{
    const change={mounts:0,unmounts:0,moves:0};
    if(!this.enabled)return change;
    // Read all geometry before writing spacers or rows.
    const ranges=this.tables.map(table=>this.range(table,BUFFER));
    for(const [group,table] of this.tables.entries()){
      const [start,end]=ranges[group],indices=[];
      for(let index=start;index<end;index++)indices.push(index);
      const pins=pinned.get(group)??[];
      for(const index of pins)if(index<start||index>=end)indices.push(index);
      indices.sort((a,b)=>a-b);
      const visible=indices.filter(index=>table.rows[index]&&(table.mounted.has(table.rows[index])||canMount(table.rows[index])));
      const keep=new Set(visible.map(index=>table.rows[index]));
      const fixed=new Set(preservePins?pins.map(index=>table.mounted.get(table.rows[index])):[]);
      for(const [row,element] of table.mounted)if(!keep.has(row)){
        unmount(row);element.remove();table.mounted.delete(row);change.unmounts++;
      }
      const children:HTMLTableRowElement[]=[];
      let next=0,gap=0;
      for(const index of new Set(visible)){
        if(index>next)children.push(this.spacer(table,gap++,next,index));
        const row=table.rows[index];
        let element=table.mounted.get(row);
        if(!element){element=mount(row,group);table.mounted.set(row,element);change.mounts++;}
        const ariaIndex=String(index+2);
        if(element.getAttribute('aria-rowindex')!==ariaIndex)element.setAttribute('aria-rowindex',ariaIndex);
        children.push(element);
        next=index+1;
      }
      if(next<table.rows.length)children.push(this.spacer(table,gap++,next,table.rows.length));
      for(const element of table.spacers.splice(gap))element.remove();
      table.gaps.length=gap;
      let after:HTMLTableRowElement|null=null;
      for(let index=children.length-1;index>=0;index--){
        const element=children[index];
        if(!fixed.has(element)&&(element.parentNode!==table.body||element.nextSibling!==after)){
          if(element.parentNode&&element.hasAttribute('data-row-path'))change.moves++;
          table.body.insertBefore(element,after);
        }
        after=element;
      }
    }
    return change;
  }

  private unbindWindow(){
    if(this.frame!==undefined)this.window?.cancelAnimationFrame(this.frame);
    this.frame=undefined;
    this.observer?.disconnect();
    this.observer=undefined;
    this.document?.removeEventListener('scroll',this.scroll,true);
    this.window?.removeEventListener('resize',this.schedule);
  }

  destroy(){
    this.unbindWindow();
    this.tables=[];
  }
}
