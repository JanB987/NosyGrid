import {PrimaryGroupStacks} from '../primary-group-stack-controller';
import {PRIMARY_STACKS_KEY,readPrimaryStackLayouts} from '../primary-group-stacks';
import {Menu,Notice,setIcon} from 'obsidian';
import {sortRows,type Row,type Direction} from '../order';
import {formatValue,toGridCell,type CellValue} from './values';
import { CellEditor } from '../cell-editor';
import {DEFAULT_ROW_HEIGHT,RowLayout,ROW_HEIGHT_KEY} from '../row-layout';
import {ListCellEditor} from '../list-cell-editor';
import {CellSelection} from '../cell-selection';
import {mapClipboard,parseClipboard,parsePastedValue,serializeClipboard} from '../clipboard';
import {GROUPS_KEY,COLLAPSED_KEY,NATIVE_LAYOUT_KEY,readGroupRules,groupRows,groupValueKey,type RowGroup,type GroupBinding} from '../grouping';
import {renderGroupMenu} from '../group-menu';
import {RETAINED_GROUPS_KEY,retainGroups,type DisplayGroup} from '../retained-groups';
import {BoardLayout,BOARD_WIDTHS_KEY,linkedBoardWidthKey} from '../board-layout';
import {RowDragScroll} from '../row-drag-scroll';
import {RowDragPreview} from '../row-drag-preview';
import {BoardAlignment,boardScopeKey,collectBoardPlans} from '../board-alignment';
import {BoardOrder,BOARD_ORDER_KEY,readBoardOrders,applyBoardOrder} from '../board-order';
import {GROUP_VALUES_KEY,readValueSettings,type ValueSection} from '../group-values';
import {renderValueMenu} from '../group-values-menu';
import {completeVerticalGroups} from '../continuous-groups';
import {GROUP_COLORS_KEY,readGroupColors,applyGroupColors} from '../group-colors';
import {boardProperty} from '../validation';
import {caretRangeAtPoint} from '../caret-position';
import type {GridSource,GridSnapshot,GridColumn,GridAction,GridSummaries,GroupTarget as SourceGroupTarget,Position} from './contracts';
import type {GridViewState} from './view-state';
import {gridPerformance,newGridTiming,type GridTiming} from './performance';
import {RowViewport} from './row-viewport';

const ROW_DRAG_TYPE='application/x-manual-order-bases-rows';

// The existing layout controllers call their opaque row key "path" in DOM attributes.
type GroupTarget=Omit<SourceGroupTarget,'rows'>&{rows:Row[]};
interface DropPosition {path:string;below:boolean}
const orderedRows=(rows:Row[])=>rows.map(({path,rank})=>({id:path,rank}));
type MountedCell={element:HTMLTableCellElement;stamp?:string;checkbox?:HTMLInputElement|null};
type MountedRow={element:HTMLTableRowElement;handle:HTMLButtonElement;cells:Map<string,MountedCell>;group:number};
type LogicalRow={row:Row;group:number;index:number;scope:Element|null;position:number};
interface GroupView {
  model:DisplayGroup<Row>;
  target:GroupTarget;
  section:HTMLElement;
  header:HTMLElement;
  count:HTMLElement;
  paintLabel:(group:DisplayGroup<Row>)=>void;
  parent?:GroupView;
  index?:number;
  content?:HTMLElement;
  empty?:HTMLElement;
  keepTable?:boolean;
}

export class Grid {
  private snapshot!:GridSnapshot;
  private rows=new Map<string,GridSnapshot['rows'][number]>();
  private columns=new Map<string,GridColumn>();
  private positions=new Map<string,number>();
  private cleanups:(()=>void)[]=[];
  private dataset?:string;
  private register(cleanup:()=>void){this.cleanups.push(cleanup);}
  dispose(){
    if(this.disposed)return;
    this.disposed=true;
    for(const cleanup of this.cleanups.splice(0).reverse())cleanup();
    this.root.replaceChildren();this.positions.clear();this.rows.clear();this.columns.clear();this.groups=[];this.groupTargets=[];this.mountedRows.clear();this.retainedBindings=[];
    this.logicalRows=[];this.logicalByPath.clear();this.bodies=[];
    this.groupViews.clear();
  }
  private column(id:string){return this.columns.get(id)??this.source.column?.(id)??{id,label:id,type:'text' as const};}
  private label(id:string){return this.column(id).label;}
  private groupValue(id:string,column:string){return this.source.groupValue?.(id,column)??this.source.value(id,column);}
  private origin(id:string){return this.source.valueOrigin?.(id)??id;}
  private identity(value:unknown,id:string){return this.source.groupIdentity?this.source.groupIdentity(value,id):value;}
  private bindingValue(column:string,id:string,value:CellValue):GroupBinding{
    return this.source.binding?.(column,id,value)??{property:column,sourcePath:id,value,original:value};
  }
  private can(action:GridAction,id?:string,column?:string){
    if(this.disposed||!this.source.can(action))return false;
    if(id!==undefined&&!this.source.can(action,id))return false;
    if(column!==undefined&&!this.source.can(action,undefined,column))return false;
    if(id!==undefined&&column!==undefined&&!this.source.can(action,id,column))return false;
    if(id!==undefined&&!this.rows.has(id))return false;
    if(column!==undefined&&this.column(column).interactions?.[action]===false)return false;
    if(column!==undefined&&['paste','edit'].includes(action)&&(!this.columns.has(column)||this.column(column).readOnlyReason))return false;
    return this.snapshot.scope.kind==='complete'||!['moveGroup','sourceOrder','summary'].includes(action);
  }
  private movable(id:string,group:number){return (this.valid&&this.canOrder(id))||!!(this.groupTargets[group]?.bindings.length&&this.can('moveGroup',id));}
  private canOrder(id:string){return this.snapshot.scope.kind==='complete'&&(!!this.config.reorder||this.can('sourceOrder',id));}
  private rules(){
    const valid=this.source.validGroupColumn??((id:string)=>this.columns.has(id)||!!this.source.groupColumns?.().includes(id));
    return readGroupRules(this.config.get(GROUPS_KEY),valid);
  }
  private get complete(){return this.snapshot.scope.kind==='complete';}
  private get locked(){return !!(this.source.busy||this.loadingEditor||this.editor);}
  private root: HTMLElement;
  private drag?: {path:string;paths:string[]; group:number; revision:number};
  private revision = 0;
  private groups: Row[][] = [];
  private groupTargets:GroupTarget[]=[];
  private selectedRows=new Set<string>();
  private rowAnchor?:string;
  private readonly rowSelectionPointer=(event:MouseEvent)=>{
    const owner=(event.target as Element)?.closest?.('.manual-order-bases');
    if(owner&&owner!==this.root)return;
    const handle=(event.target as Element)?.closest?.<HTMLButtonElement>('.manual-order-handle');
    if(handle&&this.root.contains(handle)&&!handle.disabled) {
      this.selection.clear();
      const path=handle.closest<HTMLElement>('tr')?.dataset.rowPath;
      if(path&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!this.selectedRows.has(path))this.selectRow(path,event);
      return;
    }
    const rowLink=(event.target as Element)?.closest?.<HTMLElement>('[data-grid-row-link]');
    const rowId=rowLink?.closest<HTMLElement>('tr')?.dataset.rowPath;
    if(event.type==='pointerdown' && rowLink && this.root.contains(rowLink) && rowId && this.selectedRows.has(rowId))return;
    if(this.selectedRows.size){this.selectedRows.clear();this.rowAnchor=undefined;this.paintRowSelection();}
  };
  private readonly rowSelectionClick=(event:MouseEvent)=>{
    if(!(event.target as Element)?.closest?.('.manual-order-handle')||!this.root.contains(event.target as Node))this.rowSelectionPointer(event);
  };
  private movingRows=false;
  private direction: Direction = 'asc';
  private valid = true;
  private editor?: CellEditor|ListCellEditor;
  private loadingEditor=false;
  private disposed=false;
  private rowLayout:RowLayout;
  private viewport:RowViewport<Row>;
  private logicalRows:LogicalRow[]=[];
  private logicalByPath=new Map<string,LogicalRow[]>();
  private bodies:HTMLTableSectionElement[]=[];
  private renderedColumns:string[]=[];
  private pendingEditor?:LogicalRow;
  private selection:CellSelection;
  private pasting=false;
  private groupMenuOpen=false;
  private nativeGroupMenu?:ReturnType<NonNullable<GridSource['groupMenu']>>;
  private boardScroll=new Map<string,{left:number;top:number}>();
  private boardLayout:BoardLayout;
  private boardAlignment:BoardAlignment;
  private boardOrder:BoardOrder;
  private primaryStacks:PrimaryGroupStacks;
  private primaryScope?:string;
  private valueSections:ValueSection[]=[];
  private valueMenuOpen=new Set<string>();
  private rowDragScroll:RowDragScroll;
  private rowDragPreview:RowDragPreview;
  private dragFrame?:number;
  private dragPoint?:{x:number;y:number};
  private rowDropPending=false;
  private renderedLayout?:string;
  private renderedGroups?:string;
  private groupViews=new Map<string,GroupView>();
  private pendingRows?:Set<string>;
  private toolbarCount?:HTMLElement;
  private layoutRowIds:string[]=[];
  private mountedRows=new Map<Row,MountedRow>();
  private highlightedRow?:string;
  private highlightSize={lineHeight:0,expandedListHeight:0};
  private highlightFitQueued=false;
  private highlightProbe?:HTMLElement;
  private highlightObserver?:ResizeObserver;
  private retainedBindings:GroupBinding[][]=[];
  private colors?:string;
  private refreshing=false;
  private refreshQueued=false;
  private summaries?:GridSummaries;
  private readonly cancelRowDrag=(event?:Event)=>{
    if(event?.type==='keydown'&&(event as KeyboardEvent).key!=='Escape')return;
    if(this.rowDropPending||!this.drag)return;
    this.drag=undefined;this.dragPoint=undefined;this.rowDragPreview.stop();this.rowDragScroll.unlock();this.clearIndicators();
  };

  constructor(parent:HTMLElement,private source:GridSource,private config:GridViewState) {
    this.root = parent.createDiv({cls:'manual-order-bases'});
    this.rowDragScroll=new RowDragScroll(this.root);
    this.rowDragPreview=new RowDragPreview(this.root);this.register(()=>this.rowDragPreview.destroy());
    this.root.addEventListener('dragover',this.trackDrag,true);
    this.root.addEventListener('dragleave',this.leaveDrag);
    this.register(()=>{
      if(this.dragFrame!==undefined)this.root.ownerDocument.defaultView?.cancelAnimationFrame(this.dragFrame);
      this.root.removeEventListener('dragover',this.trackDrag,true);
      this.root.removeEventListener('dragleave',this.leaveDrag);
    });
    this.summaries=source.summaries?.(this.root);
    this.boardOrder=new BoardOrder(this.root,()=>this.config.get(BOARD_ORDER_KEY),value=>this.config.set(BOARD_ORDER_KEY,value),()=>this.onDataUpdated(),error=>new Notice(`Could not save group positions: ${String(error)}`),()=>!this.locked&&!this.movingRows&&!this.rowDropPending&&!this.drag&&!this.loadingEditor&&!this.boardLayout.active&&!this.primaryStacks.active);
    const doc=this.root.ownerDocument;
    doc.addEventListener('pointerdown',this.rowSelectionPointer,true);doc.addEventListener('click',this.rowSelectionClick,true);
    this.register(()=>{doc.removeEventListener('pointerdown',this.rowSelectionPointer,true);doc.removeEventListener('click',this.rowSelectionClick,true);});
    doc.addEventListener('dragend',this.cancelRowDrag,true);doc.addEventListener('drop',this.cancelRowDrag);doc.addEventListener('keydown',this.cancelRowDrag,true);doc.defaultView?.addEventListener('blur',this.cancelRowDrag);
    this.register(()=>{doc.removeEventListener('dragend',this.cancelRowDrag,true);doc.removeEventListener('drop',this.cancelRowDrag);doc.removeEventListener('keydown',this.cancelRowDrag,true);doc.defaultView?.removeEventListener('blur',this.cancelRowDrag);});
    this.nativeGroupMenu=source.groupMenu?.(this.root,host=>this.renderGroupControls(host,true));
    this.selection=new CellSelection(this.root,(id,property,scope)=>this.revealCell(id,property,scope),()=>this.scrollViewport());
    this.root.addEventListener('paste',this.onPaste,true);
    this.root.addEventListener('copy',this.onCopy,true);
    this.rowLayout=new RowLayout(this.root,()=>this.config.get(ROW_HEIGHT_KEY),value=>this.config.set(ROW_HEIGHT_KEY,value),error=>new Notice(`Could not save row height: ${String(error)}`),()=>{
      const anchor=this.viewport.capture();
      return ()=>{this.viewport.reindex();this.restoreAnchor(anchor);this.scrollViewport();};
    },{
      size:path=>path===this.highlightedRow?this.highlightSize:undefined,
      measured:()=>this.scheduleHighlightFit(),
    });
    this.viewport=new RowViewport(this.root,row=>this.rowLayout.presentedHeight(row.path),()=>this.scrollViewport());
    this.register(()=>this.viewport.destroy());
    this.register(()=>this.highlightObserver?.disconnect());
    if(this.root.onWindowMigrated)this.register(this.root.onWindowMigrated(()=>{
      this.viewport.rebindWindow();
      this.rowLayout.rebindWindow();
      this.observeHighlightProbe();
    }));
    this.boardAlignment=new BoardAlignment(key=>this.boardLayout.widthFor(key),()=>{this.boardLayout.measure();this.viewport.schedule();});
    this.boardLayout=new BoardLayout(this.root,()=>this.config.get(BOARD_WIDTHS_KEY),value=>this.config.set(BOARD_WIDTHS_KEY,value),()=>{this.rowLayout.measure();this.onDataUpdated();},error=>new Notice(`Could not save group width: ${String(error)}`),()=>!this.locked&&!this.movingRows&&!this.rowDropPending&&!this.drag&&!this.loadingEditor&&!this.boardOrder.active&&!this.primaryStacks.active,()=>this.boardAlignment.update());
    this.primaryStacks=new PrimaryGroupStacks(this.root,()=>this.config.get(PRIMARY_STACKS_KEY),value=>this.config.set(PRIMARY_STACKS_KEY,value),()=>this.onDataUpdated(),error=>new Notice(`Could not save primary groups: ${String(error)}`),()=>!this.locked&&!this.loadingEditor&&!this.movingRows&&!this.rowDropPending&&!this.drag&&!this.boardLayout.active&&!this.boardOrder.active);
    this.register(()=>{
      this.boardOrder.destroy();this.primaryStacks.destroy();this.rowDragScroll.destroy();this.boardAlignment.destroy();
      this.boardLayout.destroy();this.nativeGroupMenu?.destroy();this.editor?.dispose();this.rowLayout.destroy();this.selection.destroy();
      this.root.removeEventListener('paste',this.onPaste,true);this.root.removeEventListener('copy',this.onCopy,true);this.root.remove();
    });
    this.register(source.subscribe(()=>this.onDataUpdated()));
    this.onDataUpdated();
  }

  setHighlightedRow(id:string|undefined){
    if(this.disposed||this.highlightedRow===id)return;
    if(id!==undefined&&!this.highlightProbe){
      this.highlightProbe=this.root.createDiv({cls:'manual-order-highlighted-row-measure',attr:{'aria-hidden':'true'}});
      this.highlightProbe.createDiv();
      this.observeHighlightProbe();
    }
    this.updateHighlight(id,this.highlightSize.lineHeight,0);
  }

  private observeHighlightProbe(){
    this.highlightObserver?.disconnect();
    const line=this.highlightProbe?.firstElementChild;
    if(!line)return;
    const measure=()=>{
      const height=line.getBoundingClientRect().height;
      if(height!==this.highlightSize.lineHeight)this.updateHighlight(this.highlightedRow,height,0);
    };
    const Observer=this.root.ownerDocument.defaultView?.ResizeObserver;
    if(Observer){this.highlightObserver=new Observer(measure);this.highlightObserver.observe(line);}
    measure();
  }

  private updateHighlight(id:string|undefined,lineHeight:number,expandedListHeight:number){
    const previous=this.highlightedRow;
    if(this.disposed||previous===id&&this.highlightSize.lineHeight===lineHeight&&this.highlightSize.expandedListHeight===expandedListHeight)return;
    const ids=[...new Set([previous,id])].filter((path):path is string=>path!==undefined);
    const before=ids.map(path=>this.rowLayout.presentedHeight(path));
    this.highlightedRow=id;this.highlightSize={lineHeight,expandedListHeight};
    const groups=new Set<number>();
    ids.forEach((path,index)=>{
      const resized=before[index]!==this.rowLayout.presentedHeight(path);
      for(const location of this.logicalByPath.get(path)??[]){
        if(resized)groups.add(location.group);
      }
    });
    // Indexes and mounted boxes still have their old heights when we capture the anchor.
    const anchors=groups.size?this.viewport.captureHeightChange(groups):[];
    for(const path of ids){
      for(const {row} of this.logicalByPath.get(path)??[]){
        const element=this.mountedRows.get(row)?.element;
        if(!element)continue;
        element.classList.toggle('manual-order-highlighted-row',path===id);
        this.rowLayout.updatePresentation(element);
      }
    }
    if(groups.size){
      this.viewport.reindex(groups);
      for(const anchor of anchors)this.restoreAnchor(anchor);
      this.viewport.schedule();
    }
    if(previous!==id)this.scheduleHighlightFit();
  }

  private scheduleHighlightFit(){
    const expanded=(id:string)=>this.rowLayout.height(id)>DEFAULT_ROW_HEIGHT;
    if(this.highlightFitQueued||this.highlightedRow===undefined||!expanded(this.highlightedRow))return;
    this.highlightFitQueued=true;
    queueMicrotask(()=>{
      this.highlightFitQueued=false;
      const id=this.highlightedRow;
      if(this.disposed||id===undefined||!expanded(id))return;
      const elements=(this.logicalByPath.get(id)??[]).flatMap(({row})=>this.mountedRows.get(row)?.element??[]);
      if(elements.length)this.updateHighlight(id,this.highlightSize.lineHeight,this.rowLayout.fitExpandedLists(elements));
    });
  }

  onDataUpdated() {
    if(this.disposed)return;
    if(this.refreshing){
      if(!this.refreshQueued){
        this.refreshQueued=true;
        queueMicrotask(()=>{if(this.refreshQueued)this.onDataUpdated();});
      }
      return;
    }
    this.refreshQueued=false;
    this.refreshing=true;
    const report=gridPerformance();
    const start=report?performance.now():0;
    const timing=report?newGridTiming():undefined;
    try {this.refresh(timing);}
    finally{
      this.refreshing=false;
      if(report&&timing){
        this.reportTiming(timing,start,report);
      }
    }
  }

  private reportTiming(timing:GridTiming,start:number,report:(timing:GridTiming)=>void){
    timing.totalMs=performance.now()-start;
    timing.rows=this.mountedRows.size;
    timing.logicalRows=this.snapshot?.rows.length??0;
    timing.nodes=this.root.getElementsByTagName('*').length;
    report(timing);
  }

  busyChanged(){
    if(this.source.busy){
      this.boardOrder.cancel();
      this.primaryStacks.cancel();
      this.cancelRowDrag();
    }
    if(this.snapshot)this.updateLiveControls();
  }

  private refresh(timing?:GridTiming) {
    let start=timing?performance.now():0;
    const previous=this.rows,snapshot=this.source.snapshot();
    if(timing)timing.snapshotMs=performance.now()-start;
    if(!snapshot)return;
    if(this.snapshot&&snapshot.datasetId===this.dataset&&snapshot.revision<this.snapshot.revision)return;
    if(this.dataset!==undefined&&this.dataset!==snapshot.datasetId)throw new Error('Mount a new grid for a different dataset.');
    this.dataset=snapshot.datasetId;this.snapshot=snapshot;
    this.rows=new Map(snapshot.rows.map(row=>[row.id,row]));
    this.positions=new Map((snapshot.sequenceOrder??snapshot.rows.map(row=>row.id)).map((id,index)=>[id,index]));
    this.columns=new Map(snapshot.columns.map(column=>[column.id,column]));
    if(this.locked){this.busyChanged();return;}
    if(this.boardLayout.active){this.boardLayout.deferRefresh();return;}
    this.boardOrder.cancel();
    this.primaryStacks.cancel();
    this.cancelRowDrag();
    start=timing?performance.now():0;
    const layout=this.renderedLayout===undefined?undefined:this.layoutStamp();
    if(timing)timing.layoutMs=performance.now()-start;
    start=timing?performance.now():0;
    if(layout!==undefined&&layout===this.renderedLayout){
      const changed=this.patchCells(timing);
      if(timing){timing.result=changed?'patched':'unchanged';timing.patchMs=performance.now()-start;}
      return;
    }
    this.valid=!this.source.orderError&&snapshot.rows.every(row=>row.orderable!==false);
    this.direction=this.config.get('orderDirection')==='desc'?'desc':'asc';
    const rules=this.rules(),visible=[...this.columns.keys()];
    const partitions=snapshot.partitions??[{ids:snapshot.rows.map(row=>row.id)}];
    const nativeRows=partitions.map(part=>this.sort(part.ids.map(id=>({path:id,rank:this.rows.get(id)?.rank}))));
    const savedCollapsed=this.config.get(COLLAPSED_KEY);
    const collapsed=new Set<string>(Array.isArray(savedCollapsed)?savedCollapsed.filter((key):key is string=>typeof key==='string'):[]);
    const value=(row:Row,column:string)=>this.groupValue(row.path,column).value;
    const renderTable=(rows:Row[],parent:HTMLElement,target:GroupTarget)=>{
      const groupIndex=this.groups.length;this.groups.push(rows);
      this.groupTargets.push(target);
      const table=parent.createEl('table',{cls:'manual-order-table'});
      if(parent!==this.root||this.viewport.enabled)table.style.minWidth=`${visible.length*120+38}px`;
      table.setAttribute('role','grid');table.setAttribute('aria-multiselectable','true');
      const header=table.createEl('thead').createEl('tr');
      header.createEl('th',{cls:'manual-order-handle-cell',attr:{'aria-label':'Row handles'}});
      for (const property of visible) {
        const th=header.createEl('th',{text:this.label(property)});
        if(!this.can('summary',undefined,property))continue;
        th.oncontextmenu=event=>{event.preventDefault();this.summaries?.menu(property,event);};
        const summary=th.createEl('button',{cls:'manual-order-summary-trigger',attr:{'aria-label':`Summarize ${this.label(property)}`,title:'Summarize…'}});setIcon(summary,'calculator');summary.onclick=event=>{event.stopPropagation();this.summaries?.menu(property,event);};
      }
      const body=table.createEl('tbody');
      this.bodies.push(body);
      this.viewport.add(body,rows);
      if(this.viewport.enabled){
        table.setAttribute('aria-rowcount',String(rows.length+1));
        body.ondragover=event=>this.dragOnSpacer(groupIndex,event);
        body.ondrop=event=>this.dropOnSpacer(groupIndex,event);
      }else for(const row of rows)body.appendChild(this.renderRow(body,row,groupIndex,visible));
    };
    const decorate=(group:RowGroup<Row>,ancestors:GroupBinding[]=[],renderLabel?:DisplayGroup<Row>['renderLabel'],nativeId?:string,unknownNative=false):DisplayGroup<Row>=>{
      const bindings=[...ancestors];
      if(group.property&&group.rows[0])bindings.push(this.bindingValue(group.property,this.origin(group.rows[0].path),this.groupValue(group.rows[0].path,group.property)));
      return {...group,bindings,renderLabel,nativeId,unknownNative,children:group.children.map(child=>decorate(child,bindings,undefined,nativeId,unknownNative))};
    };
    const groupWidthKey=(group:DisplayGroup<Row>)=>{
      const binding=group.property?[...group.bindings].reverse().find(binding=>binding.property===group.property):group.bindings[0];
      return binding?linkedBoardWidthKey(binding.property,groupValueKey(this.identity(binding.value.value,binding.sourcePath))):group.key;
    };
    const verticalGroup=(group:DisplayGroup<Row>)=>group.property?rules.find(rule=>rule.property===group.property)?.layout==='vertical':this.config.get(NATIVE_LAYOUT_KEY)==='vertical';
    const hiddenChildren=new Set<string>();
    const summaryEntries=(group:DisplayGroup<Row>):string[]=>hiddenChildren.has(group.key)?[]:group.children.length?group.children.flatMap(summaryEntries):group.rows.map(row=>row.path);
    const renderGroup=(group:DisplayGroup<Row>,parent:HTMLElement,depth:number,vertical=false,ancestors:string[]=[],parentGroup?:GroupView)=>{
      const {bindings,nativeId,unknownNative}=group;
      const target:GroupTarget={key:group.key,bindings,rows:group.rows,leaf:!group.children.length,nativeId,unknownNative};
      const section=parent.createDiv({cls:'manual-order-group-section'});
      if(vertical){section.classList.add('manual-order-board-column');section.setAttribute('role','listitem');}
      section.dataset.groupKey=group.key;section.style.setProperty('--manual-group-depth',String(depth));
      section.dataset.groupColorKey=groupWidthKey(group);
      section.dataset.groupDepth=String(depth);
      const closed=collapsed.has(group.key);
      // A focusable header container allows real links without nesting anchors in a button.
      const header=section.createDiv({cls:'manual-order-group-header',attr:{role:'button',tabindex:'0','aria-expanded':String(!closed)}});
      header.createSpan({cls:'manual-order-group-chevron',text:closed?'▸':'▾'});
      const label=header.createSpan({cls:'manual-order-group-label'});
      if(group.property)label.createSpan({text:`${this.label(group.property)}: `});
      const display=label.createSpan({cls:'manual-order-group-value'});
      const paintLabel=(model:DisplayGroup<Row>)=>{
        display.empty();
        const displayBinding=model.property?[...model.bindings].reverse().find(binding=>binding.property===model.property):model.bindings[0];
        const id=displayBinding?.sourcePath??(model.rows[0]?this.origin(model.rows[0].path):undefined)??'';
        if(!this.source.renderValue?.(display,displayBinding?.value.value??model.label,id)){
          if(model.renderLabel&&model.label!=='No value')model.renderLabel(display);
          else if(!model.property||model.label==='No value'||!model.rows[0]||!this.source.renderGroupValue?.(display,model.rows[0].path,model.property))display.setText(model.label);
        }
        if(vertical&&closed)header.title=label.textContent??model.label;
      };
      paintLabel(group);
      const count=header.createSpan({cls:'manual-order-group-count',text:String(group.rows.length)});
      const view:GroupView={model:group,target,section,header,count,paintLabel,parent:parentGroup};
      this.groupViews.set(group.key,view);
      if(this.complete)this.summaries?.group(header,summaryEntries(group));
      if(vertical){
        const widthKey=groupWidthKey(group);
        const primary=depth===0&&!!parent.dataset.primaryColumn;
        this.boardLayout.column(section,group.key,closed,label.textContent??group.label,widthKey,primary?this.primaryStacks.resizeBinding(parent.dataset.primaryColumn!,parent):undefined);if(closed)header.title=label.textContent??group.label;
        if(primary)this.primaryStacks.group(section,widthKey,label.textContent??group.label,header);
        else this.boardOrder.column(section,boardScopeKey(group,ancestors),widthKey,label.textContent??group.label,header);
      }
      header.ondragover=event=>{
        if(!this.drag||this.drag.revision!==this.revision||!!this.source.busy)return;
        event.preventDefault();event.stopPropagation();this.clearIndicators();header.classList.add('manual-order-group-drop-target');
        this.scrollRowDrag(event);
        if(event.dataTransfer)event.dataTransfer.dropEffect='move';
      };
      header.ondragleave=()=>header.classList.remove('manual-order-group-drop-target');
      header.ondrop=event=>{
        if(!this.drag)return;
        event.preventDefault();event.stopPropagation();const drag=this.drag;this.drag=undefined;this.clearIndicators();
        if(drag.revision===this.revision)this.runRowDrop(()=>this.moveRowsToGroup(drag.paths,target));else {this.rowDragPreview.stop();this.rowDragScroll.unlock();}
      };
      section.ondragover=event=>{
          if(!this.drag||this.drag.revision!==this.revision||!!this.source.busy||(event.target as Element).closest('tr[data-row-path]'))return;
          event.preventDefault();event.stopPropagation();this.clearIndicators();section.classList.add('manual-order-group-drop-target');this.scrollRowDrag(event);
          if(event.dataTransfer)event.dataTransfer.dropEffect='move';
      };
      section.ondragleave=event=>{if(!section.contains(event.relatedTarget as Node))section.classList.remove('manual-order-group-drop-target');};
      section.ondrop=event=>{
          if(!this.drag||(event.target as Element).closest('tr[data-row-path]'))return;
          event.preventDefault();event.stopPropagation();const drag=this.drag;this.drag=undefined;this.clearIndicators();
          if(drag.revision===this.revision)this.runRowDrop(()=>this.moveRowsToGroup(drag.paths,target));else {this.rowDragPreview.stop();this.rowDragScroll.unlock();}
      };
      header.onclick=event=>{
        if((event.target as Element).closest('a,[role=link],button'))return;
        void (async()=>{
          if(this.editor&&!(await this.editor.save()))return;
          if(collapsed.has(group.key))collapsed.delete(group.key);else collapsed.add(group.key);
          try {this.config.set(COLLAPSED_KEY,collapsed.size?[...collapsed]:null);this.onDataUpdated();}
          catch(error){new Notice(`Could not save group state: ${String(error)}`);}
        })();
      };
      header.onkeydown=event=>{
        if(event.target!==header||!['Enter',' '].includes(event.key))return;
        event.preventDefault();header.click();
      };
      if(closed)return;
      const content=section.createDiv({cls:'manual-order-group-body'});
      if(vertical)content.dataset.groupScrollKey=group.key;
      if(hiddenChildren.has(group.key)){content.createDiv({cls:'manual-order-empty-group',text:'All group values are hidden. Show them in the Group menu.'});return;}
      if(group.children.length)renderGroups(group.children,content,depth+1,vertical?[...ancestors,groupWidthKey(group)]:ancestors,view);
      else {
        view.content=content;view.keepTable=vertical||!!section.closest('.manual-order-board-column');
        view.index=this.groups.length;
        renderTable(group.rows,content,target);
        view.empty=content.createDiv({cls:'manual-order-empty-group',text:this.source.emptyGroupMessage??'No matching rows.'});
        this.setGroupCount(view,group.rows.length);
      }
    };
    const renderGroups=(groups:DisplayGroup<Row>[],parent:HTMLElement,depth:number,ancestors:string[]=[],parentGroup?:GroupView)=>{
      if(!groups.length)return;
      const property=groups[0].property;
      const vertical=verticalGroup(groups[0]);
      const host=vertical?parent.createDiv({cls:'manual-order-group-board',attr:{role:'list','aria-label':`${property?this.label(property):'Primary'} groups`}}):parent;
      if(vertical&&depth===0){
        this.primaryStacks.registerBoard(host);host.classList.add('manual-order-primary-board');
        const byId=new Map(groups.map(group=>[groupWidthKey(group),group]));
        for(const column of this.primaryStacks.projection([...byId.keys()]).columns){
          const wrapper=host.createDiv({cls:'manual-order-primary-stack'});this.primaryStacks.registerColumn(wrapper,column.id);
          for(const id of column.groups){const group=byId.get(id);if(group)renderGroup(group,wrapper,depth,true,ancestors,parentGroup);}
          wrapper.classList.toggle('is-stack-collapsed',!wrapper.querySelector('.manual-order-board-column:not(.is-board-collapsed)'));
        }
        return;
      }
      if(vertical)this.boardAlignment.register(host,boardScopeKey(groups[0],ancestors));
      const slots=vertical?this.boardOrder.slots(boardScopeKey(groups[0],ancestors)):[];
      const positions=new Map(slots.map((slot,index)=>[slot,index]));
      const ordered=vertical?[...groups].sort((a,b)=>(positions.get(groupWidthKey(a))??0)-(positions.get(groupWidthKey(b))??0)):groups;
      for(const group of ordered)renderGroup(group,host,depth,vertical,ancestors,parentGroup);
    };
    const hasNativeGroups=!!snapshot.primaryProperty||partitions.length>1||partitions.some(group=>group.key);
    const liveGroups:DisplayGroup<Row>[]=[];
    nativeRows.forEach((rows,index)=> {
      const native=partitions[index],nativeKey=native.key?.label??'',nativeType=native.key?.type??'empty';
      const parent=hasNativeGroups?['native',nativeType,nativeKey]:[];
      const children=groupRows(rows,rules,value,parent,(row,property,raw)=>this.identity(raw,this.origin(row.path)));
      const nativeProperty=this.snapshot.primaryProperty;
      const nativeBindings=native.key?.binding?[native.key.binding]:[];
      if(hasNativeGroups)liveGroups.push(decorate({key:JSON.stringify(parent),label:nativeKey||'No value',rows,children},nativeBindings,native.key?.render,JSON.stringify(parent),!nativeProperty));
      else if(children.length)for(const child of children)liveGroups.push(decorate(child));
    });
    const signature=JSON.stringify([this.snapshot.primaryScope,rules.map(rule=>rule.property)]);
    const retainedBindings:GroupBinding[][]=[];
    const findGroup=(bindings:GroupBinding[])=>{
      retainedBindings.push(bindings);
      return this.source.findGroup?.(bindings);
    };
    const valueSettings=readValueSettings(this.config.get(GROUP_VALUES_KEY));
    const levels=[...(hasNativeGroups?[{property:this.snapshot.primaryProperty??'native',vertical:this.config.get(NATIVE_LAYOUT_KEY)==='vertical'}]:[]),...rules.map(rule=>({property:rule.property,vertical:rule.layout==='vertical'}))];
    const valueId=(property:string,value:unknown,source='')=>linkedBoardWidthKey(property,groupValueKey(this.identity(value,source)));
    const pruneRemoved=(groups:DisplayGroup<Row>[])=>{
      for(let i=groups.length-1;i>=0;i--){const group=groups[i],property=group.property??group.bindings[0]?.property;if(property&&valueSettings[property]?.removed?.includes(groupWidthKey(group)))groups.splice(i,1);else pruneRemoved(group.children);}
    };
    pruneRemoved(liveGroups);
    const saved=this.config.get(RETAINED_GROUPS_KEY);
    const retained=retainGroups(liveGroups,saved,signature,findGroup,group=>{
      if(group.unknownNative||!group.bindings.length)return;
      return groupWidthKey(group);
    },row=>row.path,this.source.validGroupColumn);
    let migrationSaved=true;
    if(this.complete&&retained.migratedKeys.size) {
      let changed=false;
      for(const [oldKey,newKey]of retained.migratedKeys)if(collapsed.delete(oldKey)){collapsed.add(newKey);changed=true;}
      if(changed)try{this.config.set(COLLAPSED_KEY,[...collapsed]);}catch(error){migrationSaved=false;new Notice(`Could not migrate collapsed groups: ${String(error)}`);}
      // Old per-instance widths can use group paths. Shared width/color/order IDs
      // already use canonical property/value identities and need no rewrite.
      const rawWidths=this.config.get(BOARD_WIDTHS_KEY);
      if(rawWidths&&typeof rawWidths==='object'&&!Array.isArray(rawWidths)) {
        const widths={...rawWidths as Record<string,unknown>};let widthsChanged=false;
        for(const [oldKey,newKey]of retained.migratedKeys)if(oldKey in widths&&!(newKey in widths)){widths[newKey]=widths[oldKey];widthsChanged=true;}
        if(widthsChanged)try{this.config.set(BOARD_WIDTHS_KEY,widths);}catch(error){migrationSaved=false;new Notice(`Could not migrate group widths: ${String(error)}`);}
      }
    }
    pruneRemoved(retained.groups);
    const retainedKeys=new Set<string>();const rememberKeys=(groups:DisplayGroup<Row>[])=>{for(const group of groups){retainedKeys.add(group.key);rememberKeys(group.children);}};rememberKeys(retained.groups);
    if(retained.memory)retained.memory.groups=retained.memory.groups.filter(group=>retainedKeys.has(group.key));
    const addValues=(groups:DisplayGroup<Row>[],depth=0,parent?:DisplayGroup<Row>)=>{
      const level=levels[depth];if(!level||(depth===0&&hasNativeGroups&&!snapshot.primaryProperty))return;
      const property=level.property,current=valueSettings[property];
      const seen=new Set(groups.map(groupWidthKey));
      // Root catalogues remain available across grouping changes;
      // horizontal nested values retain their observed paths unless explicitly added.
      const values=[...(current?.added??[]),...(depth===0?current?.known??[]:[])];
      for(const value of values) {
        const id=valueId(property,value);if(seen.has(id)||current?.removed?.includes(id))continue;seen.add(id);
        const binding=this.bindingValue(property,'',{exists:value!==null&&value!==undefined&&value!=='',value}),prefix=parent?JSON.parse(parent.key) as unknown[]:[];
        const native=depth===0&&hasNativeGroups,key=native?JSON.stringify(['native-added',property,groupValueKey(this.identity(value,''))]):JSON.stringify([...prefix,property,groupValueKey(this.identity(value,''))]);
        groups.push({key,label:value===null||value===undefined||value===''?'No value':Array.isArray(value)?value.map(String).join(', '):String(value),property:native?undefined:property,bindings:[...(parent?.bindings??[]),binding],rows:[],children:[],nativeId:native?key:parent?.nativeId});
      }
      for(const group of groups)addValues(group.children,depth+1,group);
    };
    addValues(retained.groups);
    completeVerticalGroups(retained.groups,levels,groupWidthKey,(template,parent)=>{
      const property=template.property??template.bindings[0]?.property;
      const own=[...template.bindings].reverse().find(binding=>binding.property===property);
      const prefix=parent?JSON.parse(parent.key) as unknown[]:[];
      const token=own?groupValueKey(this.identity(own.value.value,own.sourcePath)):template.label;
      return {...template,key:JSON.stringify([...prefix,property??'native',token]),rows:[],children:[],
        bindings:[...(parent?.bindings??[]),...(own?[own]:[])],nativeId:parent?.nativeId??template.nativeId,unknownNative:parent?.unknownNative??template.unknownNative};
    });
    const compareGroups=(a:DisplayGroup<Row>,b:DisplayGroup<Row>)=>{
        const left=a.bindings.at(-1),right=b.bindings.at(-1);
        if(!left||!right)return a.label.localeCompare(b.label,undefined,{numeric:true});
        const order=typeof left.value.value==='number'&&typeof right.value.value==='number'?left.value.value-right.value.value:groupValueKey(this.identity(left.value.value,left.sourcePath)).localeCompare(groupValueKey(this.identity(right.value.value,right.sourcePath)),undefined,{numeric:true});
        return rules.find(rule=>rule.property===a.property)?.direction==='desc'?-order:order;
    };
    const sortGroups=(groups:DisplayGroup<Row>[])=>{
      if(groups.length&&groups.every(group=>group.property))groups.sort(compareGroups);
      for(const group of groups)sortGroups(group.children);
    };
    sortGroups(retained.groups);
    const boardPlans=collectBoardPlans(retained.groups,verticalGroup,groupWidthKey,compareGroups);
    for(const [scope,plan]of boardPlans) {
      const property=boardProperty(scope);
      plan.slots=applyBoardOrder(plan.slots,property?valueSettings[property]?.order:undefined);
    }
    const primaryScope=retained.groups.length&&verticalGroup(retained.groups[0])?boardScopeKey(retained.groups[0],[]):undefined;
    const sections=new Map<string,ValueSection>();
    const collectValues=(groups:DisplayGroup<Row>[],ancestors:string[]=[])=>{
      if(!groups.length)return;
      const vertical=verticalGroup(groups[0]),property=groups[0].property??groups[0].bindings[0]?.property;
      if(property) {
        const section=sections.get(property)??{property,items:[],scopes:[],vertical};sections.set(property,section);
        const scope=boardScopeKey(groups[0],ancestors);if(vertical&&!section.scopes.includes(scope))section.scopes.push(scope);
        for(const group of groups) {
          const id=groupWidthKey(group),existing=section.items.find(item=>item.id===id),binding=group.bindings.find(binding=>binding.property===property);
          if(existing)existing.count+=group.rows.length;
          else section.items.push({id,label:group.label,count:group.rows.length,value:binding?binding.value.value:group.label,source:binding?.sourcePath??''});
        }
      }
      for(const group of groups)collectValues(group.children,vertical?[...ancestors,groupWidthKey(group)]:ancestors);
    };
    collectValues(retained.groups);
    for(const rule of rules)if(!sections.has(rule.property))sections.set(rule.property,{property:rule.property,items:[],scopes:[],vertical:rule.layout==='vertical'});
    const primary=this.snapshot.primaryProperty;if(primary&&!sections.has(primary))sections.set(primary,{property:primary,items:[],scopes:[],vertical:this.config.get(NATIVE_LAYOUT_KEY)==='vertical'});
    for(const section of sections.values()) {
      const present=new Set(section.items.map(item=>item.id));
      const current=valueSettings[section.property]??{hidden:[],added:[],order:[]},known=new Map((current.known??[]).map(value=>[valueId(section.property,value),value]));
      for(const item of section.items)if(!current.removed?.includes(item.id))known.set(item.id,this.source.canonicalValue?this.source.canonicalValue(item.value??null,item.source):item.value??null);
      for(const [id,value]of known)if(!current.removed?.includes(id)&&!present.has(id))section.items.push({id,value,label:value===null||value===undefined||value===''?'No value':Array.isArray(value)?value.map(String).join(', '):String(value),count:0,source:''});
      valueSettings[section.property]={...current,known:[...known].filter(([id])=>!current.removed?.includes(id)).map(([,value])=>value)};
    }
    const previousValues=this.config.get(GROUP_VALUES_KEY);
    const valuesChanged=this.complete&&JSON.stringify(readValueSettings(previousValues))!==JSON.stringify(valueSettings);
    if(valuesChanged) {
      try{this.config.set(GROUP_VALUES_KEY,valueSettings);}catch(error){new Notice(`Could not save group catalogue: ${String(error)}`);}
    }
    // Hidden values stay in the catalogue and order settings, but reserve no board space.
    const hideValues=(groups:DisplayGroup<Row>[])=>{
      for(let i=0;i<groups.length;) {
        const group=groups[i],property=group.property??group.bindings[0]?.property;
        if(verticalGroup(group)&&property&&valueSettings[property]?.hidden.includes(groupWidthKey(group)))groups.splice(i,1);
        else{const hadChildren=group.children.length>0;hideValues(group.children);if(hadChildren&&!group.children.length)hiddenChildren.add(group.key);i++;}
      }
    };
    hideValues(retained.groups);
    const shape=this.groupShape(retained.groups);
    const patch=retained.groups.length>0&&this.renderedGroups===shape&&migrationSaved&&!retained.migratedKeys.size&&!valuesChanged&&
      this.viewport.windowedFor(snapshot.rows.length)===this.viewport.enabled;
    const sameRetained=JSON.stringify(this.retainedBindings)===JSON.stringify(retainedBindings);
    this.retainedBindings=retainedBindings;
    const rebuild=patch?undefined:this.prepareRebuild(visible,rules.length);
    this.primaryScope=primaryScope;
    if(rebuild){
      if(primaryScope){
        const plan=boardPlans.get(primaryScope),property=boardProperty(primaryScope);
        const order=applyBoardOrder(plan?.slots??[],readBoardOrders(this.config.get(BOARD_ORDER_KEY)).get(primaryScope));
        this.primaryStacks.begin(primaryScope,order,order.filter(id=>!valueSettings[property??'']?.hidden.includes(id)),valueSettings[property??'']?.removed??[],id=>this.boardLayout.widthFor(id));
        boardPlans.delete(primaryScope);
      }
      this.boardOrder.begin(boardPlans);this.boardAlignment.begin(boardPlans);
    }
    this.valueSections=[...sections.values()];
    for(const section of this.valueSections) {
      const order=applyBoardOrder(section.items.map(item=>item.id),section.scopes.includes(this.primaryScope??'')?this.primaryStacks.flat():this.boardOrder.slots(section.scopes[0]));
      const position=new Map(order.map((id,index)=>[id,index]));
      section.items.sort((a,b)=>position.get(a.id)!-position.get(b.id)!);
    }
    for(const [scope,plan]of boardPlans) {
      const hidden=valueSettings[boardProperty(scope)??'']?.hidden??[];plan.slots=plan.slots.filter(id=>!hidden.includes(id));
    }
    const menu=this.root.querySelector<HTMLElement>('.manual-order-group-menu');if(menu){menu.empty();this.renderGroupControls(menu);}
    this.nativeGroupMenu?.refresh();
    if(!rebuild){
      this.revision++;
      this.patchGroups(retained.groups,previous,summaryEntries,timing);
      if(layout&&sameRetained)this.renderedLayout=layout;
      else{
        this.layoutRowIds=[...this.rows.keys()];
        this.renderedLayout=this.layoutStamp();
      }
      if(timing){timing.result='patched';timing.patchMs=performance.now()-start;}
      return;
    }
    const {activeRow,activeGroup,focusedGroup,anchor,top,left}=rebuild;
    if(!hasNativeGroups&&!rules.length)for(const rows of nativeRows)renderTable(rows,this.root,{key:'ungrouped',bindings:[],rows,leaf:true});
    renderGroups(retained.groups,this.root,0);
    if(this.complete)this.summaries?.total(hasNativeGroups||rules.length?retained.groups.flatMap(summaryEntries):nativeRows.flat().map(row=>row.path));
    this.summaries?.refresh(visible.filter(id=>this.can('summary',undefined,id)));
    this.syncColors(true);
    if(this.complete&&migrationSaved&&JSON.stringify(saved??null)!==JSON.stringify(retained.memory)) {
      try {this.config.set(RETAINED_GROUPS_KEY,retained.memory);}
      catch(error){migrationSaved=false;new Notice(`Could not save known groups: ${String(error)}`);}
    }
    if (!snapshot.rows.length) this.root.createDiv({cls:'manual-order-empty',text:this.source.emptyMessage??'No matching rows.'});
    this.boardAlignment.update();this.boardLayout.measure();
    for(const body of this.root.querySelectorAll<HTMLElement>('[data-group-scroll-key]')){
      const savedScroll=this.boardScroll.get(body.dataset.groupScrollKey!);
      body.scrollLeft=savedScroll?.left??0;body.scrollTop=savedScroll?.top??0;
    }
    this.indexLogicalRows();
    if(this.selectedRows.size){
      this.selectedRows=new Set([...this.selectedRows].filter(path=>this.logicalByPath.has(path)));
    }
    this.root.scrollTop=top; this.root.scrollLeft=left;
    this.restoreAnchor(anchor);
    const focusRows=activeRow?this.logicalByPath.get(activeRow.dataset.rowPath!):undefined;
    const focused=focusRows?.find(row=>this.groupTargets[row.group].key===activeGroup)??focusRows?.[0];
    this.applyViewport(timing,true,focused);
    this.refreshSelection();
    this.paintRowSelection();
    this.rowLayout.measure();
    if(focusedGroup?.key) {
      const section=[...this.root.querySelectorAll<HTMLElement>('[data-group-key]')].find(section=>section.dataset.groupKey===focusedGroup.key);
      section?.querySelector<HTMLElement>(focusedGroup.selector)?.focus({preventScroll:true});
    }
    this.rowDragScroll.restore();
    this.updateLiveControls();
    if(timing){timing.result='rebuilt';timing.rebuildMs=performance.now()-start;}
    start=timing?performance.now():0;
    this.layoutRowIds=[...this.rows.keys()];
    this.renderedLayout=migrationSaved?this.layoutStamp():undefined;
    this.renderedGroups=migrationSaved?this.groupShape(retained.groups):undefined;
    if(timing)timing.layoutMs+=performance.now()-start;
  }

  private prepareRebuild(columns:string[],groups:number){
    this.revision++;
    const active=this.root.ownerDocument.activeElement as HTMLElement|null;
    const activeRow=active&&this.root.contains(active)?active.closest<HTMLElement>('tr[data-row-path]'):undefined;
    const activeGroup=activeRow?.closest<HTMLElement>('[data-group-key]')?.dataset.groupKey;
    const focusTarget=active?.closest<HTMLElement>('[data-group-key]');
    const focusSelector=active?.matches('.manual-order-column-resize')?':scope > .manual-order-column-resize':
      active?.matches('.manual-order-group-move')?':scope > .manual-order-group-header > .manual-order-group-move':
      active?.matches('.manual-order-group-header')?':scope > .manual-order-group-header':undefined;
    const focusedGroup=focusSelector&&focusTarget&&this.root.contains(focusTarget)?{key:focusTarget.dataset.groupKey,selector:focusSelector}:undefined;
    this.selection.beforeRender();
    const anchor=this.viewport.capture();
    this.rowLayout.begin();
    this.boardLayout.begin();
    this.rowDragScroll.restore();
    const top=this.root.scrollTop,left=this.root.scrollLeft;
    for(const body of this.root.querySelectorAll<HTMLElement>('[data-group-scroll-key]'))this.boardScroll.set(body.dataset.groupScrollKey!,{left:body.scrollLeft,top:body.scrollTop});
    this.root.replaceChildren(...(this.highlightProbe?[this.highlightProbe]:[]));
    this.viewport.reset(this.snapshot.rows.length);
    this.bodies=[];
    this.mountedRows.clear();
    this.groupViews.clear();
    this.summaries?.begin();
    const bar=this.root.createDiv({cls:'manual-order-toolbar'});
    this.toolbarCount=bar.createSpan({text:this.countText()});
    if(this.source.undo){
      const undo=bar.createEl('button',{text:'Undo reorder'});
      undo.disabled=this.locked||!this.source.canUndo?.('order');
      undo.onclick=()=>void this.source.undo?.('order');
      const undoEdit=bar.createEl('button',{text:'Undo edit'});
      undoEdit.disabled=this.locked||!this.source.canUndo?.('edit');
      undoEdit.onclick=()=>void this.source.undo?.('edit');
    }
    if(!this.nativeGroupMenu?.available){
      const groupButton=bar.createEl('button',{text:`Groups${groups?` (${groups})`:''}`,attr:{'aria-expanded':String(this.groupMenuOpen)}});
      groupButton.disabled=!!this.source.busy;
      groupButton.onclick=()=>void (async()=>{
        if(this.editor&&!(await this.editor.save()))return;
        this.groupMenuOpen=!this.groupMenuOpen;this.onDataUpdated();
      })();
      if(this.groupMenuOpen)this.root.createDiv({cls:'manual-order-group-menu'});
    }
    bar.createSpan({cls:'manual-order-hint',text:this.hint()});
    if(this.source.orderError)this.root.createDiv({cls:'manual-order-error',text:this.source.orderError});
    this.renderedColumns=columns;
    this.groups=[];this.groupTargets=[];
    return {activeRow,activeGroup,focusedGroup,anchor,top,left};
  }


  private sort(rows:Row[]):Row[] {
    if(!this.snapshot.sequenceOrder&&(this.source.orderLabel||rows.some(row=>row.rank!==undefined)))return sortRows(rows,this.direction,row=>this.rows.get(row.path)?.sortKey??row.path);
    return [...rows].sort((a,b)=>this.positions.get(a.path)!-this.positions.get(b.path)!);
  }

  private layoutStamp():string {
    const snapshot=this.snapshot,properties=this.rules().map(rule=>rule.property);
    if(snapshot.primaryProperty)properties.push(snapshot.primaryProperty);
    const rows=this.layoutRowIds.length===this.rows.size?this.layoutRowIds.map(id=>this.rows.get(id)):[];
    if(rows.length!==this.rows.size||rows.includes(undefined))return '';
    const groups=snapshot.partitions;
    const partitions=groups?.length===1&&!snapshot.primaryProperty&&!groups[0].key&&groups[0].ids.length===rows.length&&
      groups[0].ids.every((id,index)=>id===snapshot.rows[index]?.id)?undefined:
      groups?.map(part=>[part.key?.type,part.key?.label,[...part.ids].sort()]);
    return JSON.stringify([
      this.structureSettings(),
      rows.map(row=>[row!.id,row!.label,row!.sortKey,row!.orderable,properties.length?properties.map(property=>{
        const value=this.groupValue(row!.id,property);
        return [value,this.identity(value.value,this.origin(row!.id))];
      }):undefined]),
      partitions,this.retainedBindings.map(bindings=>this.source.findGroup?.(bindings))
    ]);
  }

  private structureSettings(){
    return [
      ['orderStorage','orderProperty','orderDirection','orderDecimals',GROUPS_KEY,COLLAPSED_KEY,NATIVE_LAYOUT_KEY,BOARD_WIDTHS_KEY,BOARD_ORDER_KEY,PRIMARY_STACKS_KEY,GROUP_VALUES_KEY,RETAINED_GROUPS_KEY].map(key=>this.config.get(key)),
      this.snapshot.columns.map(column=>[column,this.can('summary',undefined,column.id)]),this.snapshot.scope,this.groupMenuOpen,this.snapshot.primaryScope,this.source.orderError,
      this.source.orderLabel,this.snapshot.rows.length===0
    ];
  }

  private groupShape(groups:DisplayGroup<Row>[]){
    const tree=(items:DisplayGroup<Row>[]):unknown[]=>items.map(group=>[group.key,group.label,tree(group.children)]);
    return JSON.stringify([this.structureSettings(),tree(groups)]);
  }

  private countText(){
    const {scope,sequenceOrder,rows}=this.snapshot;
    const partial=scope.kind==='window'?' (partial result'+(scope.total===undefined?'':', '+scope.total+' total')+')':'';
    const direction=sequenceOrder?'':(this.direction==='asc'?'A → Z':'Z → A')+' · ';
    return (this.source.orderLabel?this.source.orderLabel+' · '+direction:'')+rows.length+' '+(this.source.rowNoun??'rows')+partial;
  }

  private setGroupCount(view:GroupView,count:number){
    if(view.count.textContent!==String(count))view.count.setText(String(count));
    if(view.index===undefined||!view.content||!view.empty)return;
    const table=this.bodies[view.index].parentElement!;
    if(count){
      view.empty.remove();
      if(!table.parentNode)view.content.appendChild(table);
    }else{
      if(!view.empty.parentNode)view.content.appendChild(view.empty);
      if(!view.keepTable)table.remove();
    }
    if(this.viewport.enabled&&table.getAttribute('aria-rowcount')!==String(count+1))table.setAttribute('aria-rowcount',String(count+1));
  }

  private labelStamp(group:DisplayGroup<Row>){
    return JSON.stringify([group.label,group.bindings.map(binding=>[binding.property,binding.value,binding.sourcePath])]);
  }

  private patchGroups(groups:DisplayGroup<Row>[],previous:Map<string,GridSnapshot['rows'][number]>,summary:(group:DisplayGroup<Row>)=>string[],timing?:GridTiming){
    const nextRows=new Map<GroupView,Row[]>();
    for(const group of this.walkGroups(groups)){
      const view=this.groupViews.get(group.key);
      if(!view)continue; // Descendants of a collapsed group have no mounted shell.
      const changedLabel=this.labelStamp(view.model)!==this.labelStamp(group);
      if(changedLabel)view.paintLabel(group);
      if(view.index!==undefined){
        const existing=new Map(this.groups[view.index].map(row=>[row.path,row]));
        nextRows.set(view,group.rows.map(next=>{
          const row=existing.get(next.path),old=previous.get(next.path),current=this.rows.get(next.path);
          if(!row||old?.label!==current?.label||old?.sortKey!==current?.sortKey)return next;
          row.rank=next.rank;
          return row;
        }));
        group.rows=this.groups[view.index];
      }
      if(view.index===undefined)this.setGroupCount(view,group.rows.length);
      view.model=group;
      Object.assign(view.target,{bindings:group.bindings,rows:group.rows,nativeId:group.nativeId,unknownNative:group.unknownNative});
    }
    this.replaceGroupRows(nextRows,timing);
    this.selectedRows=new Set([...this.selectedRows].filter(path=>this.logicalByPath.has(path)));
    if(this.toolbarCount&&this.toolbarCount.textContent!==this.countText())this.toolbarCount.setText(this.countText());
    if(this.complete){
      for(const view of this.groupViews.values())this.summaries?.updateGroup?.(view.header,summary(view.model));
      this.summaries?.updateTotal?.(groups.flatMap(summary));
    }
    this.patchCells(timing);
  }

  private *walkGroups(groups:DisplayGroup<Row>[]):Generator<DisplayGroup<Row>>{
    for(const group of groups){yield group;yield* this.walkGroups(group.children);}
  }

  private replaceGroupRows(updates:ReadonlyMap<GroupView,Row[]>,timing?:GridTiming){
    const wanted=new Map([...updates].map(([view,rows])=>[view.index,rows]));
    const anchor=this.viewport.capture((row,group)=>wanted.get(group)?.some(next=>row.path===next.path)??true);
    const dirty:number[]=[];
    for(const [view,next] of updates){
      const index=view.index!;
      const current=this.groups[index];
      if(current.length===next.length&&current.every((row,i)=>row===next[i]))continue;
      if(!this.viewport.enabled){
        const retain=new Set(next),body=this.bodies[index];
        for(const row of current)if(!retain.has(row)){
          this.mountedRows.get(row)?.element.remove();this.unmountRow(row);
        }
        let after:HTMLTableRowElement|null=null;
        for(let i=next.length-1;i>=0;i--){
          const mounted=this.mountedRows.get(next[i]);
          const element=mounted?.element??this.renderRow(body,next[i],index,this.renderedColumns);
          if(element.parentNode!==body||element.nextSibling!==after)body.insertBefore(element,after);
          after=element;
        }
      }
      current.length=next.length;
      next.forEach((row,i)=>{current[i]=row;});
      this.setGroupCount(view,next.length);
      dirty.push(index);
    }
    if(!dirty.length)return;
    this.indexLogicalRows();
    this.viewport.reindex(dirty);
    this.restoreAnchor(anchor);
    this.applyViewport(timing);
    this.refreshSelection();
    this.paintRowSelection();
    this.rowLayout.measure();
  }

  /** Draw only the affected tables while a validated batch owns the write lock. */
  presentGroupMove(ids:string[],target:SourceGroupTarget,position:Position|undefined,ranks:ReadonlyMap<string,number|undefined>,renaming:boolean){
    const destination=this.groupViews.get(target.key);
    if(!destination||this.disposed)return;
    destination.header.classList.add('manual-order-group-saving');
    let projected=false;
    const before=new Map<GroupView,Row[]>(),counts=new Map<GroupView,number>();
    if(!renaming){
      const incoming=new Map<GroupView,Row[]>(),sources=new Map<string,GroupView>();
      const byIndex=new Map([...this.groupViews.values()].filter(view=>view.index!==undefined).map(view=>[view.index,view]));
      const route=(binding:GroupBinding)=>JSON.stringify([binding.property,groupValueKey(this.identity(binding.value.value,binding.sourcePath))]);
      const descendants=[...this.groupViews.values()].filter(view=>{
        if(view.index===undefined)return false;
        for(let parent:GroupView|undefined=view;parent;parent=parent.parent)if(parent===destination)return true;
        return false;
      });
      for(const id of new Set(ids)){
        const location=this.logicalByPath.get(id),source=location?.length===1?byIndex.get(location[0].group):undefined;
        if(!source)break;
        const suffix=source.target.bindings.slice(destination.target.bindings.length).map(route);
        const leaf=descendants.find(view=>JSON.stringify(view.target.bindings.slice(destination.target.bindings.length).map(route))===JSON.stringify(suffix));
        if(!leaf)break;
        sources.set(id,source);
        const row=location![0].row,batch=incoming.get(leaf)??[];
        batch.push({...row,rank:ranks.has(id)?ranks.get(id):row.rank});incoming.set(leaf,batch);
      }
      if(sources.size===ids.length&&[...sources.values()].some(source=>!incoming.has(source)||incoming.size>1||source!==destination)){
        const affected=new Set([...sources.values(),...incoming.keys()]),next=new Map<GroupView,Row[]>();
        let valid=true;
        for(const view of affected){
          const rows=this.groups[view.index!];
          before.set(view,rows.slice());
          const projected=rows.filter(row=>!sources.has(row.path)).map(row=>ranks.has(row.path)?{...row,rank:ranks.get(row.path)}:row);
          const moved=incoming.get(view)??[];
          if(this.snapshot.sequenceOrder&&moved.length){
            const anchor=position?projected.findIndex(row=>row.path===position.rowId):-1;
            if(position&&anchor<0){valid=false;break;}
            projected.splice(position?anchor+Number(position.below):0,0,...moved);
          }
          next.set(view,this.snapshot.sequenceOrder?projected:this.sort([...projected,...moved]));
        }
        if(valid){
          const deltas=new Map<GroupView,number>();
          for(const [view,rows] of next)for(let parent=view.parent;parent;parent=parent.parent){
            deltas.set(parent,(deltas.get(parent)??0)+rows.length-before.get(view)!.length);
          }
          this.pendingRows=new Set(ids);
          this.replaceGroupRows(next);
          for(const [view,delta] of deltas){
            const count=view.model.rows.length;counts.set(view,count);this.setGroupCount(view,count+delta);
          }
          projected=true;
        }else before.clear();
      }
    }
    return {projected,visual:projected&&this.moveVisible(ids,target.key)?'pending-row' as const:'pending-target' as const,finish:(success:boolean)=>{
      if(this.disposed)return;
      this.pendingRows=undefined;
      destination.header.classList.remove('manual-order-group-saving');
      for(const {element} of this.mountedRows.values()){element.classList.remove('manual-order-move-pending');element.removeAttribute('aria-busy');}
      if(!success){
        this.replaceGroupRows(before);
        for(const [view,count] of counts)this.setGroupCount(view,count);
      }
    }};
  }
  private cellStamp(id:string,column:string){
    if(this.source.cellDependsOnLayout?.(column))return '';
    return JSON.stringify([this.source.value(id,column),this.source.cellVersion?.(id,column),this.can('edit',id,column),this.can('open',id,column),this.can('links',id,column),this.column(column).type]);
  }
  private patchCells(timing?:GridTiming):boolean {
    let anchor:ReturnType<RowViewport<Row>['capture']>;
    const heightsChanged=this.rowLayout.syncHeights(()=>{anchor=this.viewport.capture();});
    let cellsChanged=false,orderChanged=false;
    const active=this.root.ownerDocument.activeElement as HTMLElement|null;
    for(const [row,mounted] of this.mountedRows){
      for(const [property,cell] of mounted.cells){
        const stamp=this.cellStamp(row.path,property);
        if(cell.stamp===stamp)continue;
        if(!cellsChanged)this.selection.beforeRender();
        this.rowLayout.forgetCell(cell.element);
        const replacement=this.renderCell(mounted.element,row,property);
        cell.element.replaceWith(replacement);cell.element=replacement;cell.stamp=stamp;
        cell.checkbox=replacement.querySelector<HTMLInputElement>('input[type=checkbox]');
        cellsChanged=true;
        if(timing)timing.cellReplacements++;
      }
    }
    for(const group of this.groups) {
      for(const row of group)row.rank=this.rows.get(row.path)?.rank;
      const next=this.sort(group);if(next.every((row,index)=>row===group[index]))continue;
      if(!orderChanged&&!heightsChanged)anchor=this.viewport.capture();
      if(!cellsChanged&&!orderChanged)this.selection.beforeRender();
      orderChanged=true;
      if(!this.viewport.enabled)this.reorderRows(group,next,timing);
      next.forEach((row,index)=>{group[index]=row;});
    }
    if(orderChanged){this.revision++;this.indexLogicalRows();}
    if(orderChanged||heightsChanged){this.viewport.reindex();this.restoreAnchor(anchor);this.applyViewport(timing,!orderChanged);}
    if(cellsChanged||orderChanged||heightsChanged)this.refreshSelection();
    if(orderChanged&&active?.isConnected&&this.root.contains(active)&&active!==active.ownerDocument.activeElement)active.focus({preventScroll:true});
    if(cellsChanged||heightsChanged){this.rowLayout.measure();this.boardLayout.measure();}
    this.syncColors();
    this.summaries?.refresh([...this.columns.keys()].filter(id=>this.can('summary',undefined,id)));
    this.updateLiveControls();
    return cellsChanged||orderChanged||heightsChanged;
  }

  private reorderRows(previous:Row[],next:Row[],timing?:GridTiming) {
    const element=(row:Row)=>this.mountedRows.get(row)!.element;
    const body=element(next[0]).parentElement!;
    let first=0,last=next.length-1;
    while(previous[first]===next[first])first++;
    while(previous[last]===next[last])last--;
    // A single row moved up or down needs just one DOM operation, even across a long table.
    const span=next.slice(first,last+1);
    if(span.every((row,index)=>row===previous[first+(index+span.length-1)%span.length])){
      body.insertBefore(element(next[first]),element(previous[first]));
      if(timing)timing.rowMoves++;
      return;
    }
    if(span.every((row,index)=>row===previous[first+(index+1)%span.length])){
      body.insertBefore(element(next[last]),element(previous[last]).nextSibling);
      if(timing)timing.rowMoves++;
      return;
    }
    let anchor:Node|null=last+1<next.length?element(next[last+1]):null;
    for(let i=last;i>=first;i--){
      const row=element(next[i]);
      if(row.nextSibling!==anchor){body.insertBefore(row,anchor);if(timing)timing.rowMoves++;}
      anchor=row;
    }
  }

  private syncColors(force=false){
    const raw=this.config.get(GROUP_COLORS_KEY),stamp=JSON.stringify(raw);
    if(force||stamp!==this.colors){this.colors=stamp;applyGroupColors(this.root,readGroupColors(raw));}
  }

  private refreshSelection(){
    this.selection.mount([...this.mountedRows.values()].flatMap(row=>[...row.cells.values()].map(cell=>cell.element)));
  }

  private indexLogicalRows(){
    this.logicalRows=[];this.logicalByPath.clear();
    for(const [group,rows] of this.groups.entries()){
      const scope=this.bodies[group].closest('.manual-order-board-column');
      rows.forEach((row,index)=>{
        const location={row,group,index,scope,position:this.logicalRows.length};
        this.logicalRows.push(location);
        const other=this.logicalByPath.get(row.path);
        if(other)other.push(location);else this.logicalByPath.set(row.path,[location]);
      });
    }
    this.selection.setLayout(this.logicalRows.map(({row,scope})=>({path:row.path,scope})),[...this.columns.keys()]);
  }

  private location(path:string,scope?:Element|null){
    const matches=this.logicalByPath.get(path);
    return scope===undefined||scope&&!this.root.contains(scope)?matches?.[0]:matches?.find(row=>row.scope===scope);
  }

  private restoreAnchor(anchor:ReturnType<RowViewport<Row>['capture']>){
    if(!anchor)return;
    const locations=this.logicalByPath.get(anchor.row.path);
    const location=locations?.find(location=>location.group===anchor.group)??locations?.[0];
    if(location)this.viewport.restore(anchor,location);
  }

  private applyViewport(timing?:GridTiming,preservePins=true,focused?:LogicalRow){
    if(!this.viewport.enabled)return false;
    const pins=new Map<number,number[]>();
    const pin=(location?:LogicalRow)=>{
      if(!location)return;
      const positions=pins.get(location.group);
      if(positions)positions.push(location.index);else pins.set(location.group,[location.index]);
    };
    const pinElement=(element?:Element|null)=>{
      const row=element?.closest<HTMLElement>('tr[data-row-path]');
      if(row&&this.root.contains(row))pin(this.location(row.dataset.rowPath!,row.closest('.manual-order-board-column')));
    };
    pinElement(this.root.ownerDocument.activeElement);
    pinElement(this.editor?.element);
    pin(focused);
    pin(this.pendingEditor);
    if(this.drag)pin(this.logicalByPath.get(this.drag.path)?.find(location=>location.group===this.drag?.group));
    const columns=this.renderedColumns,columnsAvailable=columns.every(column=>this.columns.has(column));
    const change=this.viewport.sync(pins,(row,group)=>this.renderRow(this.bodies[group],row,group,columns),row=>this.unmountRow(row),
      row=>columnsAvailable&&this.rows.has(row.path),preservePins);
    if(timing){timing.mounts+=change.mounts;timing.unmounts+=change.unmounts;timing.rowMoves+=change.moves;}
    if(change.mounts||change.unmounts){this.paintRowSelection();return true;}
    return !!change.moves;
  }

  private unmountRow(row:Row){
    const mounted=this.mountedRows.get(row);
    if(!mounted)return;
    this.rowLayout.forgetRow(mounted.element);
    this.rowDragPreview.forget(mounted.element);
    this.mountedRows.delete(row);
  }

  moveVisible(ids:string[],target:string){
    const section=this.groupViews.get(target)?.section;
    if(!section)return false;
    const moved=new Set(ids);
    for(const [row,mounted] of this.mountedRows){
      if(!moved.has(row.path)||!section.contains(mounted.element))continue;
      const location=this.logicalByPath.get(row.path)?.find(location=>location.row===row);
      if(location&&this.viewport.visible(location.group,location.index))return true;
    }
    return false;
  }

  private scrollViewport(){
    if(this.disposed||!this.viewport.enabled)return;
    const report=gridPerformance(),start=report?performance.now():0,timing=report?newGridTiming():undefined;
    if(!this.applyViewport(timing))return;
    this.refreshSelection();
    this.rowLayout.measure();
    if(timing&&report){timing.result='viewport';timing.patchMs=performance.now()-start;this.reportTiming(timing,start,report);}
  }

  private hint(){
    if(this.source.busy)return 'Saving…';
    const hints=['Drag across cells to select'];
    if(this.can('edit'))hints.unshift('Click to edit');
    if(this.complete&&(this.config.reorder||this.can('sourceOrder')))hints.push('Drag ⋮⋮ to reorder');
    return hints.join(' · ');
  }

  private updateLiveControls() {
    const locked=this.locked;
    const toolbar=this.root.querySelector('.manual-order-toolbar');
    for(const button of toolbar?.querySelectorAll<HTMLButtonElement>('button')??[]) {
      let disabled:boolean;
      if(button.textContent==='Undo reorder')disabled=locked||!this.source.canUndo?.('order');
      else if(button.textContent==='Undo edit')disabled=locked||!this.source.canUndo?.('edit');
      else if(button.hasAttribute('aria-expanded'))disabled=!!this.source.busy;
      else continue;
      if(button.disabled!==disabled)button.disabled=disabled;
    }
    const hint=toolbar?.querySelector<HTMLElement>('.manual-order-hint'),text=this.hint();
    if(hint&&hint.textContent!==text)hint.setText(text);
    for(const [row,{handle,cells,group}] of this.mountedRows) {
      if(handle.disabled!==locked)handle.disabled=locked;
      const movable=!locked&&this.movable(row.path,group);
      if(handle.draggable!==movable)handle.draggable=movable;
      for(const [property,{checkbox}] of cells)if(checkbox){
        const disabled=locked||!this.can('edit',row.path,property);
        if(checkbox.disabled!==disabled)checkbox.disabled=disabled;
      }
    }
    for(const handle of this.root.querySelectorAll<HTMLButtonElement>('.manual-order-group-move')) {
      if(handle.dataset.orderController==='primary')continue;
      const scope=handle.closest('.manual-order-board-column')?.parentElement?.dataset.boardAlignmentKey;
      const disabled=locked||!scope||this.boardOrder.slots(scope).length<2;
      if(handle.disabled!==disabled)handle.disabled=disabled;
      if(handle.draggable===disabled)handle.draggable=!disabled;
    }
    this.primaryStacks.updateControls();
  }

  private renderGroupControls(host:HTMLElement,native=false) {
    if(!this.snapshot||this.disposed)return;
    const rules=this.rules();
    const settings=readValueSettings(this.config.get(GROUP_VALUES_KEY));
    const renderValues=(section:ValueSection,target:HTMLElement)=>{
      const current=settings[section.property]??{hidden:[],added:[],order:[]};
      renderValueMenu(target,section,current,this.label(section.property),(element,item)=>{
        if(!this.source.renderValue?.(element,item.value,item.source))element.setText(item.label);
      },(next,reorder)=>{
        void (async()=>{
          if(this.editor&&!(await this.editor.save()))return;
          const previous=this.config.get(GROUP_VALUES_KEY),previousOrder=this.config.get(BOARD_ORDER_KEY),previousStacks=this.config.get(PRIMARY_STACKS_KEY);
          try {
            if(reorder) {
              if(this.primaryScope&&section.scopes.includes(this.primaryScope))this.primaryStacks.reorderSingletons(next.order);
              const orders=readBoardOrders(previousOrder);for(const scope of section.scopes)if(scope!==this.primaryScope)orders.set(scope,next.order);
              if(section.scopes.some(scope=>scope!==this.primaryScope))this.config.set(BOARD_ORDER_KEY,Object.fromEntries(orders));
            }
            this.config.set(GROUP_VALUES_KEY,{...settings,[section.property]:next});this.onDataUpdated();this.nativeGroupMenu?.refresh();
          } catch(error) {
            try{this.config.set(BOARD_ORDER_KEY,previousOrder??null);this.config.set(PRIMARY_STACKS_KEY,previousStacks??null);if(this.config.get(GROUP_VALUES_KEY)!==previous)this.config.set(GROUP_VALUES_KEY,previous??null);}catch(rollbackError){console.error('NosyGrid: could not restore view settings.',rollbackError);}
            new Notice(`Could not save group values: ${String(error)}`);this.onDataUpdated();this.nativeGroupMenu?.refresh();
          }
        })();
      },text=>parsePastedValue(text,this.column(section.property).type).value,error=>new Notice(`Could not add group: ${String(error)}`),{
        get:id=>readGroupColors(this.config.get(GROUP_COLORS_KEY))[id],
        set:(id,color)=>{
          void (async()=>{
            if(this.editor&&!(await this.editor.save()))return;
            const previous=this.config.get(GROUP_COLORS_KEY),colors=readGroupColors(previous);
            if(color)colors[id]=color;else delete colors[id];
            try{this.config.set(GROUP_COLORS_KEY,Object.keys(colors).length?colors:null);this.onDataUpdated();}
            catch(error){try{this.config.set(GROUP_COLORS_KEY,previous??null);}catch(rollbackError){console.error('NosyGrid: could not restore view settings.',rollbackError);}new Notice(`Could not save group color: ${String(error)}`);applyGroupColors(this.root,readGroupColors(previous));}
            const menu=this.root.querySelector<HTMLElement>('.manual-order-group-menu');if(menu){menu.empty();this.renderGroupControls(menu);}this.nativeGroupMenu?.refresh();
          })();
        },
      },value=>linkedBoardWidthKey(section.property,groupValueKey(this.identity(value,''))),!(this.primaryScope&&section.scopes.includes(this.primaryScope))||this.primaryStacks.singletons);
      const details=target.lastElementChild as HTMLDetailsElement;details.open=this.valueMenuOpen.has(section.property);
      details.ontoggle=()=>{if(!details.isConnected)return;if(details.open)this.valueMenuOpen.add(section.property);else this.valueMenuOpen.delete(section.property);};
    };
    if(readBoardOrders(this.config.get(BOARD_ORDER_KEY)).size||Object.keys(readPrimaryStackLayouts(this.config.get(PRIMARY_STACKS_KEY)).boards).length) {
      const reset=host.createEl('button',{text:'Reset vertical group positions',cls:'manual-order-reset-group-order'});
      reset.onclick=()=>{
        void (async()=>{
          if(this.editor&&!(await this.editor.save()))return;
          const previousOrder=this.config.get(BOARD_ORDER_KEY),previousValues=this.config.get(GROUP_VALUES_KEY),previousStacks=this.config.get(PRIMARY_STACKS_KEY);
          try{this.config.set(BOARD_ORDER_KEY,null);this.config.set(PRIMARY_STACKS_KEY,null);this.config.set(GROUP_VALUES_KEY,Object.fromEntries(Object.entries(settings).map(([property,value])=>[property,{...value,order:[]}])));this.onDataUpdated();this.nativeGroupMenu?.refresh();}
          catch(error){try{this.config.set(BOARD_ORDER_KEY,previousOrder??null);this.config.set(PRIMARY_STACKS_KEY,previousStacks??null);this.config.set(GROUP_VALUES_KEY,previousValues??null);}catch(rollback){console.error('NosyGrid: could not restore view settings.',rollback);}new Notice(`Could not reset group positions: ${String(error)}`);this.onDataUpdated();}
        })();
      };
    }
    if(native||this.snapshot.primaryProperty) {
      const row=host.createDiv({cls:'manual-order-group-rule manual-order-primary-layout'});
      row.createEl('label',{text:'Primary group layout'});
      const layout=row.createEl('select',{attr:{'aria-label':'Primary group layout'}});
      layout.createEl('option',{text:'Horizontal',attr:{value:'horizontal'}});layout.createEl('option',{text:'Vertical',attr:{value:'vertical'}});
      layout.value=this.config.get(NATIVE_LAYOUT_KEY)==='vertical'?'vertical':'horizontal';
      layout.onchange=()=>{
        void (async()=>{
          if(this.editor&&!(await this.editor.save()))return;
          try {this.config.set(NATIVE_LAYOUT_KEY,layout.value==='vertical'?'vertical':null);this.onDataUpdated();this.nativeGroupMenu?.refresh();}
          catch(error){new Notice(`Could not save group layout: ${String(error)}`);}
        })();
      };
    }
    const primaryValues=this.valueSections.find(section=>section.property===this.snapshot.primaryProperty);if(primaryValues)renderValues(primaryValues,host);
    const properties=[...new Set([...(this.source.groupColumns?.()??[]),...this.columns.keys(),...rules.map(rule=>rule.property)])];
    properties.sort((a,b)=>this.label(a).localeCompare(this.label(b)));
    renderGroupMenu(host,rules,properties,id=>this.label(id),next=>{
      void (async()=>{
        if(this.editor&&!(await this.editor.save()))return;
        try {this.config.set(GROUPS_KEY,next.length?next:null);this.onDataUpdated();this.nativeGroupMenu?.refresh();}
        catch(error){new Notice(`Could not save grouping: ${String(error)}`);}
      })();
    },native,(host,rule)=>{const section=this.valueSections.find(section=>section.property===rule.property);if(section)renderValues(section,host);});
  }

  private paintRowSelection() {
    for(const [row,{element,handle}] of this.mountedRows) {
      const selected=this.selectedRows.has(row.path),value=String(selected);
      if(element.getAttribute('aria-selected')===value)continue;
      element.classList.toggle('manual-order-row-selected',selected);
      element.setAttribute('aria-selected',value);handle.setAttribute('aria-pressed',value);
    }
  }

  private selectRow(path:string,event:MouseEvent) {
    const rows=this.displayedRowPaths();
    if(event.shiftKey&&this.rowAnchor&&rows.includes(this.rowAnchor)) {
      const a=rows.indexOf(this.rowAnchor),b=rows.indexOf(path);
      if(!event.ctrlKey&&!event.metaKey)this.selectedRows.clear();
      for(const path of rows.slice(Math.min(a,b),Math.max(a,b)+1))this.selectedRows.add(path);
    } else {
      if(event.ctrlKey||event.metaKey){if(this.selectedRows.has(path))this.selectedRows.delete(path);else this.selectedRows.add(path);}
      else this.selectedRows=new Set([path]);
      this.rowAnchor=path;
    }
    this.paintRowSelection();
  }

  async moveRowsToGroup(paths:string[],target:GroupTarget,position?:DropPosition) {
    if(this.locked||this.movingRows||!paths.every(id=>this.can('moveGroup',id)))return;
    if(position&&paths.some(id=>!this.canOrder(id)))return;
    for(const id of paths)for(const binding of target.bindings){
      if(!this.can('moveGroup',id,binding.property))return;
    }
    this.movingRows=true;
    try{await this.source.moveGroup?.(paths,{...target,rows:orderedRows(target.rows)},position&&{rowId:position.path,below:position.below});}finally{this.movingRows=false;}
  }
  async move(id:string,target:string,below:boolean,group:number){
    if(!this.valid||this.locked||!this.canOrder(id)||!this.canOrder(target))return;
    const rows=this.groups[group];
    if(!rows?.some(row=>row.path===id)||!rows.some(row=>row.path===target))return;
    if(this.config.reorder)await this.config.reorder(id,target,below,orderedRows(rows));
    else await this.source.reorder?.(id,target,below,orderedRows(rows));
  }
  private renderRow(body: HTMLElement, row: Row, group:number, columns:string[]) {
    // Build the row detached in its own document so mounting does not disturb focus or scroll.
    // eslint-disable-next-line obsidianmd/prefer-create-el
    const tr=body.ownerDocument.createElement('tr');
    if(row.path===this.highlightedRow)tr.classList.add('manual-order-highlighted-row');
    this.rowLayout.row(tr,row.path);
    if(this.pendingRows?.has(row.path)){tr.classList.add('manual-order-move-pending');tr.setAttribute('aria-busy','true');}
    const gripCell=tr.createEl('td',{cls:'manual-order-handle-cell'}).createDiv({cls:'manual-order-cell-content manual-order-row-controls'});
    const handle=gripCell.createEl('button',{cls:'manual-order-handle',attr:{'aria-label':`Move ${this.rows.get(row.path)!.label}`,'title':'Drag to reorder or move groups; Ctrl/Cmd-click or Shift-click to select rows'}});
    setIcon(handle,'grip-vertical');
    const movable=this.movable(row.path,group);
    handle.draggable=movable && !this.source.busy && !this.editor;
    handle.disabled=this.locked;
    handle.ondragstart=event=> {
      if(this.rowDropPending||this.primaryStacks.active||this.boardOrder.active||this.boardLayout.active||!handle.draggable){event.preventDefault();return;}
      this.rowDragScroll.lock();
      if(!this.selectedRows.has(row.path)){this.selectedRows=new Set([row.path]);this.rowAnchor=row.path;this.paintRowSelection();}
      const paths=this.displayedRowPaths().filter(path=>this.selectedRows.has(path));
      this.drag={path:row.path,paths,group,revision:this.revision};
      event.dataTransfer?.setData(ROW_DRAG_TYPE,JSON.stringify(paths));
      if(paths.every(id=>this.can('nativeDrag',id)))this.source.nativeDrag?.(paths,event);
      this.rowDragPreview.start(paths,tr,event);
    };
    handle.ondragend=()=>{this.drag=undefined;this.dragPoint=undefined;this.clearIndicators();if(!this.rowDropPending){this.rowDragPreview.stop();this.rowDragScroll.unlock();}};
    handle.onkeydown=event=> {
      if (!event.altKey || !['ArrowUp','ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const below=event.key==='ArrowDown';
      this.moveAdjacent(row,group,below);
    };
    handle.onclick=event=> {
      event.preventDefault();this.selection.clear();
      if(event.ctrlKey||event.metaKey||event.shiftKey||!this.selectedRows.has(row.path))this.selectRow(row.path,event);
    };
    handle.oncontextmenu=event=> {
      if(!this.can('contextMenu',row.path))return;
      event.preventDefault();
      if(!this.selectedRows.has(row.path))this.selectRow(row.path,event);
      if(this.source.contextMenu){this.source.contextMenu(row.path,event);return;}
      const menu=new Menu();
      const copySelection=new Set(this.selectedRows),copyPaths=this.displayedRowPaths();
      if(this.source.copyRows)menu.addItem(item=>item.setTitle(copySelection.size===1?'Copy link':'Copy links').setIcon('link').onClick(()=>void this.copySelectedRowLinks(copyPaths,copySelection)));
      const liveIndex=this.groups[group].indexOf(row);
      menu.addItem(item=>item.setTitle('Move up').setIcon('arrow-up').setDisabled(liveIndex===0 || !this.valid || !this.canOrder(row.path) || this.locked).onClick(()=>this.moveAdjacent(row,group,false)));
      menu.addItem(item=>item.setTitle('Move down').setIcon('arrow-down').setDisabled(liveIndex===this.groups[group].length-1 || !this.valid || !this.canOrder(row.path) || this.locked).onClick(()=>this.moveAdjacent(row,group,true)));
      menu.showAtMouseEvent(event);
    };
    tr.ondragover=event=> {
      if (!this.drag || this.drag.revision!==this.revision || !!this.source.busy) return;
      event.preventDefault();
      this.clearIndicators();
      tr.addClass(event.clientY>tr.getBoundingClientRect().top+tr.clientHeight/2?'drop-below':'drop-above');
      this.scrollRowDrag(event);
    };
    tr.ondrop=event=> {
      event.preventDefault();
      const below=event.clientY>tr.getBoundingClientRect().top+tr.clientHeight/2;
      this.dropAt(row,group,below);
    };
    const cells=new Map<string,MountedCell>();
    for(const property of columns){
      const element=this.renderCell(tr,row,property),fixed=this.source.cellDependsOnLayout?.(property);
      cells.set(property,{element,stamp:this.cellStamp(row.path,property),checkbox:fixed?undefined:element.querySelector('input[type=checkbox]')});
    }
    this.mountedRows.set(row,{element:tr,handle,cells,group});
    if(this.drag&&this.selectedRows.has(row.path))this.rowDragPreview.shadow(tr);
    return tr;
  }

  private moveAdjacent(row:Row,group:number,below:boolean){
    const rows=this.groups[group],index=rows?.indexOf(row)??-1;
    const target=index<0?undefined:rows[index+(below?1:-1)];
    if(target)void this.move(row.path,target.path,below,group);
  }

  private dropAt(row:Row,group:number,below:boolean){
    const drag=this.drag;this.drag=undefined;this.clearIndicators();
    if(!drag||drag.revision!==this.revision||drag.paths.includes(row.path)){
      this.rowDragPreview.stop();this.rowDragScroll.unlock();return;
    }
    if(drag.group===group&&drag.paths.length===1)this.runRowDrop(()=>this.move(drag.path,row.path,below,group));
    else this.runRowDrop(()=>this.moveRowsToGroup(drag.paths,this.groupTargets[group],{path:row.path,below}));
  }

  private dragOnSpacer(group:number,event:DragEvent){
    if(!this.drag||this.drag.revision!==this.revision||this.locked||!(event.target as Element).closest('.manual-order-row-gap'))return;
    event.preventDefault();event.stopPropagation();
    this.clearIndicators();
    const hit=this.viewport.hit(group,event.clientY);
    this.scrollViewport();
    if(hit)this.mountedRows.get(hit.row)?.element.classList.add(hit.below?'drop-below':'drop-above');
    this.scrollRowDrag(event);
  }

  private dropOnSpacer(group:number,event:DragEvent){
    if(!this.drag||!(event.target as Element).closest('.manual-order-row-gap'))return;
    const hit=this.viewport.hit(group,event.clientY);
    if(!hit)return;
    event.preventDefault();event.stopPropagation();
    this.dropAt(hit.row,group,hit.below);
  }

  private invalidateCell(id:string,property:string){
    for(const [row,mounted] of this.mountedRows)if(row.path===id){
      const cell=mounted.cells.get(property);
      if(cell)cell.stamp=undefined;
    }
  }

  private renderCell(tr:HTMLTableRowElement,row:Row,property:string):HTMLTableCellElement {
      const cell=tr.createEl('td');
      const content=cell.createDiv({cls:'manual-order-cell-content'});
      cell.dataset.path=row.path;cell.dataset.property=property;
      if(this.can('links',row.path,property))this.source.bindCell?.(cell,row.path,property);
      const editable=this.can('edit',row.path,property);
      if(editable) {
        cell.addClass('manual-order-editable');cell.tabIndex=0;
        cell.setAttribute('aria-label',`${this.label(property)} for ${this.rows.get(row.path)!.label}. Click or press Enter to edit.`);
        cell.onclick=event=>{
          if(this.editor?.element.closest('td')===cell)return;
          if((event.target as HTMLElement).closest('a,button,input,select,textarea')) return;
          let caret:number|undefined;
          let itemIndex:number|undefined;
          const point=caretRangeAtPoint(cell.ownerDocument,event.clientX,event.clientY);
          if(point && cell.contains(point.startContainer)) {
            const item=(event.target as HTMLElement).closest('.manual-order-list-items > li')??point.startContainer.parentElement?.closest('.manual-order-list-items > li');
            if(item)itemIndex=[...item.parentElement!.children].indexOf(item);
            if(item && !item.contains(point.startContainer))caret=0;
            else {
              const prefix=cell.ownerDocument.createRange();prefix.selectNodeContents(item??cell);prefix.setEnd(point.startContainer,point.startOffset);caret=prefix.toString().length;
              for(const link of prefix.cloneContents().querySelectorAll<HTMLElement>('[data-manual-order-raw-link]'))caret+=(link.dataset.manualOrderRawLink?.length??0)-(link.textContent?.length??0);
            }
          }
          void this.editCell(row.path,property,caret,itemIndex);
        };
        cell.onkeydown=event=>{
          if(event.target!==cell) return;
          if(event.key==='Enter'||event.key==='F2') {event.preventDefault();void this.editCell(row.path,property);}
          else if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) {
            event.preventDefault();this.navigateCell(cell,event.key);
          }
        };
      } else cell.title=this.column(property).readOnlyReason??'Read-only';
      if(this.can('open',row.path,property))cell.ondblclick=event=>this.source.open?.(row.path,event);
      if(this.source.renderCell?.(content,row.path,property))return cell;
      const current=this.source.value(row.path,property),type=this.column(property).type;
      if(type==='list'||Array.isArray(current.value)){
        this.rowLayout.list(content,current.value,property,(item,value)=>{
          if(!this.source.renderValue?.(item,value,this.origin(row.path)))item.setText(value==null?'':typeof value==='object'?JSON.stringify(value):String(value));
        });
      }else if(type==='checkbox'){
        const checkbox=content.createEl('input',{attr:{type:'checkbox','aria-label':this.column(property).label}});
        checkbox.checked=current.value===true;checkbox.disabled=this.locked||!editable;
        checkbox.onchange=()=>void this.toggleCheckbox(row.path,property,checkbox,current);
      }else if(!this.source.renderValue?.(content,current.value,this.origin(row.path)))content.setText(formatValue(current.value,type));
      return cell;
  }
  private clearIndicators() { this.root.querySelectorAll('.drop-above,.drop-below,.manual-order-group-drop-target').forEach(el=>el.removeClass('drop-above','drop-below','manual-order-group-drop-target')); }

  private readonly trackDrag=(event:DragEvent)=>{
    if(!this.viewport.enabled||!this.drag)return;
    this.dragPoint={x:event.clientX,y:event.clientY};
    this.queueDragPan();
  };
  private readonly leaveDrag=(event:DragEvent)=>{
    const related=event.relatedTarget as Node|null;
    if(related&&!this.root.contains(related))this.dragPoint=undefined;
  };

  private queueDragPan(){
    if(this.dragFrame===undefined)this.dragFrame=this.root.ownerDocument.defaultView?.requestAnimationFrame(this.panDrag);
  }

  private readonly panDrag=()=>{
    this.dragFrame=undefined;
    const point=this.dragPoint;
    if(!point||!this.drag||!this.viewport.enabled)return;
    const live=this.root.ownerDocument.elementFromPoint?.(point.x,point.y);
    if(!live||!this.root.contains(live))return;
    const bounds=this.root.getBoundingClientRect();
    const speed=(value:number,start:number,end:number)=>value<start+42?-Math.min(26,(start+42-value)/2):
      value>end-42?Math.min(26,(value-end+42)/2):0;
    const board=!!this.root.querySelector('.manual-order-group-board');
    let moved=false;
    if(board){
      for(let body=live.closest<HTMLElement>('[data-group-scroll-key]');body;body=body.parentElement?.closest<HTMLElement>('[data-group-scroll-key]')??null){
        const box=body.getBoundingClientRect();
        const x=body.scrollWidth>body.clientWidth?speed(point.x,Math.max(box.left,bounds.left),Math.min(box.right,bounds.right)):0;
        const y=body.scrollHeight>body.clientHeight?speed(point.y,Math.max(box.top,bounds.top),Math.min(box.bottom,bounds.bottom)):0;
        if((x||y)&&this.rowDragScroll.pan(x,y,body)){moved=true;break;}
      }
    }
    if(!moved){
      const x=speed(point.x,bounds.left,bounds.right),y=speed(point.y,bounds.top,bounds.bottom);
      if(!x&&!y)return;
      if(board)moved=this.rowDragScroll.pan(x,y);
      else{
        const left=this.root.scrollLeft,top=this.root.scrollTop;
        this.root.scrollLeft+=x;this.root.scrollTop+=y;
        moved=this.root.scrollLeft!==left||this.root.scrollTop!==top;
      }
    }
    if(!moved)return;
    this.scrollViewport();
    this.clearIndicators();
    const target=this.root.ownerDocument.elementFromPoint(point.x,point.y);
    const row=target?.closest<HTMLElement>('tr[data-row-path]');
    if(row)row.classList.add(point.y>row.getBoundingClientRect().top+row.clientHeight/2?'drop-below':'drop-above');
    else target?.closest('.manual-order-group-header')?.classList.add('manual-order-group-drop-target');
    this.queueDragPan();
  };

  private scrollRowDrag(event:DragEvent) {
    if(this.viewport.enabled)return;
    const bounds=this.root.getBoundingClientRect();
    if(this.root.querySelector('.manual-order-group-board')){this.rowDragScroll.restore();return;}
    if(event.clientY<bounds.top+48)this.root.scrollTop-=18;
    if(event.clientY>bounds.bottom-48)this.root.scrollTop+=18;
    let body=(event.target as Element)?.closest?.<HTMLElement>('[data-group-scroll-key]');
    while(body) {
      const box=body.getBoundingClientRect(),before=body.scrollLeft;
      if(body.scrollWidth>body.clientWidth) {
        if(event.clientX<Math.max(box.left,bounds.left)+40)body.scrollLeft-=18;
        else if(event.clientX>Math.min(box.right,bounds.right)-40)body.scrollLeft+=18;
        if(body.scrollLeft!==before)return;
      }
      body=body.parentElement?.closest<HTMLElement>('[data-group-scroll-key]')??null;
    }
    if(event.clientX<bounds.left+40)this.root.scrollLeft-=18;
    if(event.clientX>bounds.right-40)this.root.scrollLeft+=18;
  }

  private runRowDrop(action:()=>Promise<void>) {
    this.rowDropPending=true;
    this.dragPoint=undefined;
    this.rowDragPreview.release();
    void action().finally(()=>{this.rowDropPending=false;this.rowDragPreview.stop();this.rowDragScroll.unlock();});
  }

  selectedIds(id:string){return this.selectedRows.has(id)?this.displayedRowPaths().filter(path=>this.selectedRows.has(path)):[id];}
  get activeEditor(){return this.editor;}
  get layoutRevision(){return this.revision;}
  displayedRowPaths():string[] {
    return this.groups.flatMap(group=>group.map(row=>row.path));
  }

  private async copySelectedRowLinks(paths:string[],selection:ReadonlySet<string>) {
    try {
      const text=this.source.copyRows?.(paths.filter(id=>selection.has(id)))??'',clipboard=this.root.ownerDocument.defaultView?.navigator.clipboard;
      if(!clipboard?.writeText)throw new Error('Clipboard access is unavailable.');
      await clipboard.writeText(text);
      this.source.rememberCopy?.(text);
      new Notice(selection.size===1?'Copied link.':'Copied links.');
    } catch(error) {new Notice(`Could not copy links: ${error instanceof Error?error.message:String(error)}`,8000);}
  }

  private readonly onCopy=(event:ClipboardEvent)=>{
    if(!event.clipboardData)return;
    const target=event.target as HTMLElement;
    const input=target.closest?.<HTMLInputElement|HTMLTextAreaElement>('input,textarea');
    // Highlighted editor text keeps the browser's normal copy behavior.
    if(input&&input.selectionStart!==input.selectionEnd)return;
    if(target.closest?.('select,[contenteditable=true]'))return;
    try {
      if(this.selectedRows.size&&this.source.copyRows) {
        const text=this.source.copyRows(this.displayedRowPaths().filter(id=>this.selectedRows.has(id)));
        event.clipboardData.setData('text/plain',text);this.source.rememberCopy?.(text);event.preventDefault();event.stopImmediatePropagation();return;
      }
      const range=this.selection.getRange();if(!range.length)return;
      const activeCell=this.editor?.element.closest<HTMLElement>('td');
      const rows=range.map(row=>row.map(({path,property})=>{
        if(this.editor&&activeCell?.dataset.path===path&&activeCell.dataset.property===property)return this.editor.copyText();
        return this.source.copyCell?.(path,property)??formatValue(this.source.value(path,property).value,this.column(property).type);
      }));
      event.clipboardData.setData('text/plain',serializeClipboard(rows));
      event.preventDefault();event.stopImmediatePropagation();
    } catch(error) {event.preventDefault();new Notice(`Could not copy: ${String(error)}`,8000);}
  };

  private readonly onPaste=(event:ClipboardEvent)=>{
    const data=event.clipboardData;if(!data)return;
    const text=data.getData('text/plain');if(!text&&!Array.from(data.types).includes('text/plain'))return;
    try {
      const range=this.selection.getRange();if(!range.length)return;
      event.preventDefault();event.stopImmediatePropagation();void this.pasteRange(text,range);
    } catch(error) {event.preventDefault();new Notice(`Could not paste: ${String(error)}`,8000);}
  };

  private async pasteRange(text:string,range:{path:string;property:string}[][]) {
    if(this.pasting){new Notice('A paste is already in progress.');return;}
    this.pasting=true;
    try {
      const single=range.length===1&&range[0].length===1;
      const matrix=parseClipboard(text);
      const values=single?[[matrix.map(row=>row.join('\t')).join('\n')]]:mapClipboard(matrix,range.length,range[0].length);
      if(single&&this.editor)this.editor.cancel();
      if(this.editor&&!(await this.editor.save()))return;
      for(const row of range)for(const {path,property} of row)if(!this.can('paste',path,property)||!this.can('edit',path,property))throw new Error(property+' is read-only.');
      await this.source.paste?.(range.map(row=>row.map(({path,property})=>({rowId:path,columnId:property}))),values);
    } catch(error) {new Notice(`Could not paste: ${error instanceof Error?error.message:String(error)}`,10000);}
    finally {this.pasting=false;}
  }

  private findCell(path:string,property:string,scope?:Element|null):HTMLTableCellElement|undefined {
    const location=this.location(path,scope);
    if(location)return this.mountedRows.get(location.row)?.cells.get(property)?.element;
  }

  private revealCell(path:string,property:string,scope?:Element|null){
    const location=this.location(path,scope);
    if(!location)return;
    this.viewport.reveal(location.group,location.index);
    this.scrollViewport();
    const cell=this.mountedRows.get(location.row)?.cells.get(property)?.element;
    if(this.viewport.enabled)cell?.scrollIntoView?.({block:'nearest',inline:'nearest'});
    return cell;
  }

  private adjacentCell(cell:HTMLElement,direction:number,vertical:boolean,stayInScope:boolean){
    const from=this.location(cell.dataset.path!,cell.closest('.manual-order-board-column'));
    if(!from)return;
    const columns=this.renderedColumns,count=columns.length,column=columns.indexOf(cell.dataset.property!);
    if(column<0||!direction)return;
    const step=vertical?direction*count:direction;
    const limit=this.logicalRows.length*count;
    for(let i=from.position*count+column+step;i>=0&&i<limit;i+=step){
      const row=this.logicalRows[Math.floor(i/count)],property=columns[i%count];
      if(stayInScope&&row.scope!==from.scope)continue;
      if(this.can('edit',row.row.path,property))return {path:row.row.path,property,scope:row.scope};
    }
  }

  private navigateCell(cell:HTMLElement,key:string) {
    const next=this.adjacentCell(cell,key==='ArrowLeft'||key==='ArrowUp'?-1:1,key==='ArrowUp'||key==='ArrowDown',true);
    if(next)this.revealCell(next.path,next.property,next.scope)?.focus();
  }

  private async toggleCheckbox(id:string,column:string,input:HTMLInputElement,before:CellValue){
    const checked=input.checked;input.disabled=true;
    try{
      if(this.editor&&!(await this.editor.save()))return;
      if(!this.can('edit',id,column)||!this.source.beginEdit)return;
      const session=await this.source.beginEdit(id,column);
      if(!this.can('edit',id,column))return;
      if(session.type!=='checkbox'){await this.editCell(id,column);return;}
      if(session.before.exists!==before.exists||session.before.value!==before.value)throw new Error('The value changed. Try again.');
      await session.save({exists:true,value:checked});
    }catch(error){new Notice(String(error),8000);}
    finally{this.invalidateCell(id,column);this.onDataUpdated();}
  }

  async editCell(id:string,property:string,caret?:number,initialItem?:number,scope?:Element|null) {
    if(!this.can('edit',id,property)||!this.source.beginEdit)return;
    if(this.loadingEditor || this.disposed || this.primaryStacks.active || this.boardOrder.active || this.boardLayout.active || (!!this.source.busy && !this.editor)) return;
    if(this.editor && !(await this.editor.save())) return;
    this.pendingEditor=this.location(id,scope);
    if(!this.pendingEditor)return;
    this.loadingEditor=true;this.updateLiveControls();
    try{
      const session=await this.source.beginEdit(id,property);
      if(!this.can('edit',id,property))return;
      const cell=this.revealCell(id,property,scope);
      if(!cell) throw new Error('This row is no longer visible.');
      this.selection.selectCell(cell);
      const {type}=session;
      const Editor=type==='list'?ListCellEditor:CellEditor;
      this.editor=new Editor({cell,snapshot:{...session.before,path:id,property},type,...session.options,initialItem,
        onHeight:(height:number)=>this.rowLayout.expandForEditor(id,height),
        onInput:()=>this.rowLayout.measure(),
        save:async next=>{
          if(!this.can('edit',id,property))throw new Error('This cell is read-only.');
          await session.save(toGridCell(next));
        },
        close:navigation=>{
          const restoreFocus=cell.contains(cell.ownerDocument.activeElement);
          const next=this.adjacentCell(cell,navigation,false,false);
          this.invalidateCell(id,property);
          this.editor=undefined;this.loadingEditor=false;this.onDataUpdated();
          if(next)void this.editCell(next.path,next.property,undefined,undefined,next.scope);
          else if(restoreFocus)this.findCell(id,property,scope)?.focus();
        },
      });
      this.editor.focus(caret);
      this.rowLayout.measure();
    } catch(error) {
      new Notice(`Cannot edit: ${error instanceof Error?error.message:String(error)}`,8000);
    }finally{this.pendingEditor=undefined;this.loadingEditor=false;if(!this.editor)this.onDataUpdated();}
  }
}
