/** A cursor-following copy with layout-preserving shadows at the source rows. */
export class RowDragPreview {
  private layer?:HTMLElement;
  private image?:HTMLCanvasElement;
  private rows=new Set<HTMLElement>();
  private doc:Document;
  constructor(private root:HTMLElement) {
    this.doc=root.ownerDocument;this.doc.addEventListener('dragover',this.move,true);
  }
  start(paths:string[],anchor:HTMLElement,event:DragEvent) {
    this.stop();const selected=new Set(paths);
    const mounted=[...this.root.querySelectorAll<HTMLElement>('tr[data-row-path]')].filter(row=>selected.has(row.dataset.rowPath!));
    for(const row of mounted)this.shadow(row);
    const layer=this.doc.body.createDiv();this.layer=layer;
    layer.className='manual-order-row-drag-preview';layer.setAttribute('aria-hidden','true');layer.setAttribute('inert','');
    const width=Math.min(720,anchor.getBoundingClientRect().width||640,Math.max(160,(this.doc.defaultView?.innerWidth??1024)-24));layer.style.width=`${width}px`;
    if(paths.length>1){const count=layer.createDiv();count.className='manual-order-drag-count';count.textContent=`${paths.length} rows`;}
    const table=layer.createEl('table');table.className='manual-order-table';const body=table.createEl('tbody');
    const preview=mounted.slice(0,6);
    if(!preview.includes(anchor))preview.splice(Math.min(5,preview.length),1,anchor);
    for(const row of preview) {
      const copy=row.cloneNode(true) as HTMLElement;copy.classList.remove('is-dragging','manual-order-row-selected','manual-order-row-shadow');
      copy.classList.remove('manual-order-highlighted-row');
      copy.style.removeProperty('--manual-order-row-presentation-height');
      for(const element of [copy,...copy.querySelectorAll<HTMLElement>('*')]) {
        for(const attr of ['id','data-row-path','data-path','data-property','aria-selected','aria-pressed'])element.removeAttribute(attr);
        element.draggable=false;element.tabIndex=-1;
      }
      const widths=[...row.children].map(cell=>cell.getBoundingClientRect().width),total=widths.reduce((sum,width)=>sum+width,0);
      if(total)widths.forEach((width,index)=>{(copy.children[index] as HTMLElement).style.width=`${width/total*100}%`;});
      body.appendChild(copy);
    }
    this.doc.body.appendChild(layer);
    // Suppress Chromium's additional native ghost; the preview follows document drag events.
    this.image=this.doc.body.createEl('canvas');this.image.width=1;this.image.height=1;this.image.className='manual-order-drag-image';this.doc.body.appendChild(this.image);
    event.dataTransfer?.setDragImage(this.image,0,0);this.move(event);
  }
  private readonly move=(event:DragEvent)=>{
    if(!this.layer)return;
    const viewport=this.doc.defaultView,box=this.layer.getBoundingClientRect();
    this.layer.style.left=`${Math.max(8,Math.min(event.clientX+14,(viewport?.innerWidth??1024)-box.width-8))}px`;
    this.layer.style.top=`${Math.max(8,Math.min(event.clientY+14,(viewport?.innerHeight??768)-box.height-8))}px`;
  };
  /** On release, keep source shadows until the write succeeds or rolls back. */
  release(){this.layer?.remove();this.layer=undefined;this.image?.remove();this.image=undefined;}
  shadow(row:HTMLElement){this.rows.add(row);row.classList.add('manual-order-row-shadow');}
  forget(row:HTMLElement){if(this.rows.delete(row))row.classList.remove('manual-order-row-shadow','is-dragging');}
  stop(){this.release();for(const row of this.rows)this.forget(row);}
  destroy(){this.stop();this.doc.removeEventListener('dragover',this.move,true);}
}
