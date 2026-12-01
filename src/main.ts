import {BasesWrites} from './adapters/bases/bases-operations';
import {ActiveNoteRow} from './adapters/bases/active-note-row';
import {Plugin,Notice,View,type BasesAllOptions,type BasesViewConfig,type TFile} from 'obsidian';
import {ManualOrderView,VIEW} from './adapters/bases/bases-view';
import {PropertyPaste,nativeListTarget} from './adapters/bases/property-paste';
import {NATIVE_LAYOUT_KEY} from './grouping';
import {NEW_FILES_KEY} from './file-sequence';
export {ManualOrderView};
export default class ManualOrderPlugin extends Plugin {
  readonly propertyPaste=new PropertyPaste(message=>new Notice(message,8000),Date.now,target=>nativeListTarget(this.app,target));
  private availabilityTimer?:number;
  views = new Set<ManualOrderView>();
  readonly writes=new BasesWrites();
  readonly activeNoteRow=new ActiveNoteRow(path=>{for(const view of this.views)view.highlightNote(path);});
  refresh(files?:Iterable<TFile>){
    for(const view of this.views){
      if(this.writes.busy)view.grid.busyChanged();
      else{
        if(files&&view.source.grouped)view.source.groupMetadataChanged(files);
        view.source.updateSoon();
      }
    }
  }
  activeView?:ManualOrderView;
  private pasteDocuments=new Map<Document,()=>void>();
  bindPropertyPaste(doc:Document) {if(!this.pasteDocuments.has(doc))this.pasteDocuments.set(doc,this.propertyPaste.bind(doc));}
  onunload() {for(const unbind of this.pasteDocuments.values())unbind();this.pasteDocuments.clear();this.propertyPaste.clear();}
  async onload() {
    this.activeNoteRow.start(this);
    this.registerEvent(this.app.workspace.on('css-change',()=>{for(const view of this.views)view.syncHighlightSettings();}));
    this.app.workspace.trigger('parse-style-settings');
    this.bindPropertyPaste(document);
    this.app.workspace.iterateAllLeaves(leaf=>this.bindPropertyPaste(leaf.view.containerEl.ownerDocument));
    this.registerEvent(this.app.workspace.on('window-open',(_workspaceWindow,win)=>this.bindPropertyPaste(win.document)));
    this.registerEvent(this.app.workspace.on('window-close',(_workspaceWindow,win)=>{this.pasteDocuments.get(win.document)?.();this.pasteDocuments.delete(win.document);}));
    this.registerHoverLinkSource('manual-order-bases',{display:'NosyGrid',defaultMod:true});
    const registered = this.registerBasesView(VIEW, {
      name: 'NosyGrid', icon: 'list-ordered',
      factory: (controller, container) => new ManualOrderView(controller, container, this),
      options: (config):BasesAllOptions[] => {
        // Obsidian before 1.12 passed the config to shouldHide.
        const hideNumericOrder=(legacyConfig?:BasesViewConfig)=>(legacyConfig??config)?.get('orderStorage')==='sequence';
        return [
          {type:'dropdown',key:'orderStorage',displayName:'Order storage',default:'note',options:{note:'Note property',view:'Base view',sequence:'File sequence'}},
          {type:'dropdown',key:NEW_FILES_KEY,displayName:'New files',default:'bottom',options:{top:'Top',bottom:'Bottom'}},
          {type:'text',key:'orderProperty',displayName:'Ordering property',default:'priority',placeholder:'priority',shouldHide:hideNumericOrder},
          {type:'dropdown',key:'orderDirection',displayName:'Order direction',default:'asc',options:{asc:'A → Z (lowest first)',desc:'Z → A (highest first)'},shouldHide:hideNumericOrder},
          {type:'dropdown',key:'orderDecimals',displayName:'Maximum decimal places',default:'2',options:{'0':'0 (integers)','1':'1','2':'2','3':'3','4':'4','5':'5','6':'6'},shouldHide:hideNumericOrder},
          {type:'dropdown',key:NATIVE_LAYOUT_KEY,displayName:'Primary group layout',default:'horizontal',options:{horizontal:'Horizontal groups',vertical:'Vertical board columns'}},
        ];
      },
    });
    if (!registered) new Notice('NosyGrid: enable the Bases core plugin, then reload this plugin.');
    this.addCommand({id:'undo-reorder',name:'Undo last row reorder',callback:()=>void this.commandView()?.source.operations.undo()});
    this.addCommand({id:'undo-cell-edit',name:'Undo last table cell edit',callback:()=>void this.commandView()?.source.operations.undoEdit()});
    const changedFiles=new Set<TFile>();
    let pathsChanged=false;
    const availability=()=>{
      if(this.availabilityTimer!==undefined)return;
      this.availabilityTimer=window.setTimeout(()=>{
        this.availabilityTimer=undefined;
        const files=pathsChanged?undefined:[...changedFiles];
        pathsChanged=false;changedFiles.clear();
        for(const view of this.views)view.refreshGroupAvailability(files);
      },150);
    };
    this.registerEvent(this.app.metadataCache.on('changed',file=>{changedFiles.add(file);availability();}));
    this.registerEvent(this.app.vault.on('create',()=>{pathsChanged=true;availability();}));
    this.registerEvent(this.app.vault.on('delete',file=>{
      this.activeNoteRow.deleted(file);
      for(const view of this.views)view.deleteRow(file.path);
      pathsChanged=true;availability();
    }));
    this.registerEvent(this.app.vault.on('rename',(file,oldPath)=>{
      for(const view of this.views)view.renameRow(oldPath,file.path);
      this.activeNoteRow.renamed();pathsChanged=true;availability();
    }));
    this.register(()=>{if(this.availabilityTimer!==undefined)window.clearTimeout(this.availabilityTimer);changedFiles.clear();});
  }

  private commandView(){
    const leaf=this.app.workspace.getActiveViewOfType(View)?.containerEl;
    const views=[...this.views].filter(view=>leaf?.contains(view.container));
    if(this.activeView&&views.includes(this.activeView))return this.activeView;
    if(views.length===1)return views[0];
  }
}
