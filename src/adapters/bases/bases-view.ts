import {BasesView,type QueryController,type TFile} from 'obsidian';
import type ManualOrderPlugin from '../../main';
import {Grid} from '../../grid/grid';
import {BasesSource} from './bases-source';
import {syncActiveNoteStyles} from './active-note-row';

export const VIEW='manual-order-table';
export class ManualOrderView extends BasesView {
  readonly type=VIEW;
  readonly source:BasesSource;
  readonly grid:Grid;

  constructor(controller:QueryController,readonly container:HTMLElement,plugin:ManualOrderPlugin){
    super(controller);
    this.source=new BasesSource(this,controller,plugin);
    this.grid=new Grid(container,this.source,this.source.state);
    plugin.bindPropertyPaste(container.ownerDocument);
    plugin.views.add(this);
    this.syncHighlightSettings();
    if(container.onWindowMigrated)this.register(container.onWindowMigrated(()=>this.syncHighlightSettings()));
    this.highlightNote(plugin.activeNoteRow.path);
    const activate=()=>{plugin.activeView=this;};
    container.addEventListener('focusin',activate);
    container.addEventListener('pointerdown',activate);
    this.register(()=>{
      container.removeEventListener('focusin',activate);
      container.removeEventListener('pointerdown',activate);
      syncActiveNoteStyles(container.ownerDocument,container);
      plugin.views.delete(this);
      if(plugin.activeView===this)plugin.activeView=undefined;
      this.grid.dispose();this.source.dispose();
    });
  }
  highlightNote(path:string|undefined){
    this.grid.setHighlightedRow(path===undefined?undefined:this.source.state.id(path));
  }
  syncHighlightSettings(){
    const main=this.app.workspace.containerEl?.ownerDocument;
    if(main)syncActiveNoteStyles(main,this.container);
  }
  onDataUpdated(){this.source.update();}
  refreshGroupAvailability(files?:Iterable<TFile>){
    if(!this.source.grouped)return;
    if(files){if(!this.source.groupMetadataChanged(files))return;}
    else this.source.clearGroupEvidence();
    this.source.update();
  }
  renameRow(oldId:string,newId:string){this.source.renameRow(oldId,newId);}
  deleteRow(path:string){this.source.deleteRow(path);}
}
