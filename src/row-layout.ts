export const DEFAULT_ROW_HEIGHT=48;
export const ROW_HEIGHT_KEY='manualRowHeights';
const CONTROL_HEIGHT=12;
const CELL_CHROME=15; // Vertical padding and the bottom border.
const LIST_LINE_HEIGHT=20;

export function readRowHeights(value:unknown):Map<string,number> {
  if(!value || typeof value!=='object' || Array.isArray(value))return new Map();
  return new Map(Object.entries(value).filter((entry):entry is [string,number]=>
    typeof entry[1]==='number' && Number.isFinite(entry[1]) && entry[1]>DEFAULT_ROW_HEIGHT && entry[1]<=1000000));
}

interface ListCell {content:HTMLElement;viewport:HTMLElement;list:HTMLUListElement;button:HTMLButtonElement;property:string;expand:boolean}
interface Row {element:HTMLTableRowElement;path:string;lists:ListCell[]}
interface Presentation {
  size(path:string):{lineHeight:number;expandedListHeight:number}|undefined;
  measured():void;
}

/** Row sizing is presentation state in the Base view, never note frontmatter. */
export class RowLayout {
  private heights=new Map<string,number>();
  private rows=new Map<HTMLTableRowElement,Row>();
  private observer?:ResizeObserver;

  constructor(private root:HTMLElement,private get:()=>unknown,private save:(value:Record<string,number>|null)=>void,private report:(error:unknown)=>void,
    private beforeResize?:()=>()=>void,private presentation?:Presentation) {}

  begin() {
    this.rows.clear();this.heights=readRowHeights(this.get());this.rebindWindow();
  }

  rebindWindow(){
    this.observer?.disconnect();
    const Observer=this.root.ownerDocument.defaultView?.ResizeObserver;
    this.observer=Observer?new Observer(()=>this.measure()):undefined;
    for(const row of this.rows.values())for(const cell of row.lists){
      this.observer?.observe(cell.content);this.observer?.observe(cell.list);
    }
  }

  row(element:HTMLTableRowElement,path:string) {
    element.dataset.rowPath=path;
    const row={element,path,lists:[]};
    this.rows.set(element,row);this.apply(row);
  }

  height(path:string){return this.heights.get(path)??DEFAULT_ROW_HEIGHT;}

  presentedHeight(path:string){
    const height=this.height(path),style=this.presentation?.size(path);
    if(!style)return height;
    // Keep at least one full line above the list control and preserve the line
    // capacity of expanded rows. The saved height is always the base height.
    const chrome=CELL_CHROME+CONTROL_HEIGHT;
    const lines=Math.max(1,Math.floor((height-chrome)/LIST_LINE_HEIGHT));
    return Math.max(height,chrome+Math.ceil(style.lineHeight*lines),height>DEFAULT_ROW_HEIGHT?style.expandedListHeight:0);
  }

  updatePresentation(element:HTMLTableRowElement){
    const row=this.rows.get(element);
    if(row)this.applyPresentation(row);
  }

  forgetRow(element:HTMLTableRowElement){
    const row=this.rows.get(element);
    if(!row)return;
    for(const list of row.lists){this.observer?.unobserve(list.content);this.observer?.unobserve(list.list);}
    this.rows.delete(element);
  }

  forgetCell(cell:HTMLElement) {
    const element=cell.closest<HTMLTableRowElement>('tr'),row=element&&this.rows.get(element);
    if(!row)return;
    row.lists=row.lists.filter(list=>{
      if(!cell.contains(list.content))return true;
      this.observer?.unobserve(list.content);this.observer?.unobserve(list.list);return false;
    });
  }

  syncHeights(beforeChange?:()=>void) {
    const next=readRowHeights(this.get()),previous=this.heights;
    const changed=new Set([...previous.keys(),...next.keys()].filter(path=>previous.get(path)!==next.get(path)));
    if(!changed.size)return false;
    beforeChange?.();this.heights=next;
    for(const row of this.rows.values())if(changed.has(row.path))this.apply(row);
    return true;
  }

  list(content:HTMLElement,value:unknown,property:string,render:(item:HTMLElement,value:unknown)=>void) {
    const element=content.closest<HTMLTableRowElement>('tr'),row=element&&this.rows.get(element);
    if(!row)return;
    content.classList.add('manual-order-list-cell');
    content.closest('td')!.classList.add('manual-order-list-td');
    const viewport=content.createDiv({cls:'manual-order-list-viewport'});
    const list=viewport.createEl('ul',{cls:'manual-order-list-items'});
    const values=Array.isArray(value)?value:value===undefined||value===null||value===''?[]:[value];
    for(const value of values)render(list.createEl('li'),value);
    const button=content.createEl('button',{cls:'manual-order-list-toggle',attr:{type:'button'}});
    button.hidden=true;
    button.createSpan({cls:'manual-order-list-toggle-mark',text:'⌄'});
    const cell:ListCell={content,viewport,list,button,property,expand:true};row.lists.push(cell);
    // Retain focus in an existing editor, so expanding/collapsing never blur-saves it.
    button.onmousedown=event=>event.preventDefault();
    button.onclick=event=>{
      event.preventDefault();event.stopPropagation();
      const style=content.ownerDocument.defaultView!.getComputedStyle(content);
      const padding=(parseFloat(style.paddingTop)||0)+(parseFloat(style.paddingBottom)||0);
      let height=DEFAULT_ROW_HEIGHT;
      if(cell.expand){
        // Measure the explicit expansion at base typography before saving it.
        height=Math.max(this.height(row.path),Math.ceil(this.baseNaturalHeight(cell)+padding+CONTROL_HEIGHT+1));
      }
      this.setHeight(row.path,height);
    };
    this.observer?.observe(content);this.observer?.observe(list);
  }

  measure() {
    for(const row of this.rows.values())for(const cell of row.lists) {
      const expanded=this.heights.has(row.path);
      const style=cell.content.ownerDocument.defaultView!.getComputedStyle(cell.content);
      const fullHeight=cell.content.clientHeight-(parseFloat(style.paddingTop)||0)-(parseFloat(style.paddingBottom)||0);
      const natural=this.naturalHeight(cell);
      const overflow=fullHeight>0?natural>fullHeight+0.5:cell.list.children.length>1;
      const show=overflow || expanded;
      cell.button.hidden=!show;cell.content.classList.toggle('has-list-toggle',show);
      cell.content.closest('td')!.classList.toggle('has-list-toggle',show);
      cell.expand=fullHeight>0?natural>fullHeight-(show?CONTROL_HEIGHT:0)+0.5:!expanded;
      const collapse=expanded && !cell.expand;
      cell.button.setAttribute('aria-expanded',String(collapse));
      cell.button.setAttribute('aria-label',`${collapse?'Collapse row':'Show all items'}: ${cell.property.replace(/^note\./,'')}`);
      cell.button.title=collapse?'Restore default row height':'Expand row to show all items';
      cell.button.firstElementChild!.textContent=collapse?'⌃':'⌄';
      // Overflowed items should not put invisible links into keyboard navigation.
      if(cell.viewport.clientHeight) {
        const bottom=cell.viewport.getBoundingClientRect().bottom;
        for(const item of cell.list.children) {
          const hidden=item.getBoundingClientRect().top>=bottom;
          item.setAttribute('aria-hidden',String(hidden));
          item.querySelectorAll<HTMLElement>('a,[role=link]').forEach(link=>link.tabIndex=hidden?-1:0);
        }
      }
    }
    this.presentation?.measured();
  }

  fitExpandedLists(elements:HTMLTableRowElement[]){
    let needed=0;
    const chrome=CELL_CHROME+CONTROL_HEIGHT;
    for(const element of elements){
      const row=this.rows.get(element);
      if(!row)continue;
      const base=this.height(row.path);
      for(const cell of row.lists){
        const height=this.naturalHeight(cell)+chrome;
        // Preserve the expanded list when highlighting adds wraps. Other lists
        // that already overflowed the saved height retain their existing toggle.
        if(height>base&&height>needed&&this.baseNaturalHeight(cell)+chrome<=base)needed=height;
      }
    }
    return needed;
  }

  private baseNaturalHeight(cell:ListCell){
    cell.content.classList.add('manual-order-measuring-base-text');
    const height=this.naturalHeight(cell);
    cell.content.classList.remove('manual-order-measuring-base-text');
    return height;
  }

  private naturalHeight(cell:ListCell) {
    const items=cell.content.closest('td')?.querySelector<HTMLElement>('.manual-order-list-editor-items');
    if(items)return items.scrollHeight;
    const input=cell.content.closest('td')?.querySelector<HTMLTextAreaElement>('.manual-order-editor-input');
    return input?.scrollHeight || cell.list.scrollHeight;
  }

  expandForEditor(path:string,height:number) {
    if(height>(this.heights.get(path)??DEFAULT_ROW_HEIGHT))this.setHeight(path,Math.ceil(height));
  }

  private setHeight(path:string,height:number) {
    const previous=this.heights;
    const next=readRowHeights(this.get());
    if(height>DEFAULT_ROW_HEIGHT)next.set(path,height);else next.delete(path);
    const resized=this.beforeResize?.();
    this.heights=next;this.applyPath(path);this.measure();
    try {this.save(next.size?Object.fromEntries(next):null);}
    catch(error) {this.heights=previous;this.applyPath(path);this.measure();this.report(error);}
    finally {resized?.();}
  }

  private applyPath(path:string){
    for(const row of this.rows.values())if(row.path===path)this.apply(row);
  }

  private apply(row:Row) {
    row.element.style.setProperty('--manual-order-row-height',`${this.height(row.path)}px`);
    this.applyPresentation(row);
  }

  private applyPresentation({element,path}:Row){
    const height=this.presentedHeight(path);
    if(height===this.height(path))element.style.removeProperty('--manual-order-row-presentation-height');
    else element.style.setProperty('--manual-order-row-presentation-height',`${height}px`);
  }

  rename(oldPath:string,newPath:string) {
    const heights=readRowHeights(this.get()),height=heights.get(oldPath);
    if(height===undefined)return;
    heights.delete(oldPath);heights.set(newPath,height);this.heights=heights;
    try {this.save(Object.fromEntries(heights));}catch(error){this.report(error);}
  }

  destroy() {this.observer?.disconnect();this.rows.clear();}
}
