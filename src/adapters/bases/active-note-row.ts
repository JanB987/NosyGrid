import {MarkdownView,type Plugin,type TAbstractFile,type TFile} from 'obsidian';

const styleVariables=['outline-width','outline-color','background-color','text-color','text-size','font-weight']
  .map(setting=>'--nosygrid-active-note-'+setting);

/** Use the main window's configured values in popouts as well. */
export function syncActiveNoteStyles(main:Document,container:HTMLElement){
  const styles=main!==container.ownerDocument?main.defaultView?.getComputedStyle(main.body):undefined;
  for(const name of styleVariables){
    const value=styles?.getPropertyValue(name).trim();
    if(value)container.style.setProperty(name,value);
    else container.style.removeProperty(name);
  }
}

/** Track the last focused Markdown note across all panes and windows. */
export class ActiveNoteRow {
  private file?:TFile;
  private currentPath?:string;
  private deletedFiles=new WeakSet<TAbstractFile>();
  get path(){return this.currentPath;}

  constructor(private changed:(path:string|undefined)=>void){}

  start(plugin:Plugin){
    const workspace=plugin.app.workspace;
    let disposed=false,closeCheckQueued=false;
    const checkOpen=()=>{
      if(!this.file||closeCheckQueued)return;
      closeCheckQueued=true;
      queueMicrotask(()=>{
        closeCheckQueued=false;
        const file=this.file;
        if(disposed||!file)return;
        let open=false;
        workspace.iterateAllLeaves(leaf=>{
          if(open)return;
          if(leaf.view instanceof MarkdownView)open=leaf.view.file?.path===file.path;
          else if(leaf.isDeferred){
            const state=leaf.getViewState();
            open=state.type==='markdown'&&state.state?.file===file.path;
          }
        });
        if(!open)this.set(undefined);
      });
    };
    plugin.registerEvent(workspace.on('active-leaf-change',leaf=>{
      if(leaf?.view instanceof MarkdownView)this.focus(leaf.view.file);
      else checkOpen();
    }));
    plugin.registerEvent(workspace.on('file-open',file=>{
      const focused=()=>file&&workspace.getActiveViewOfType(MarkdownView)?.file===file;
      if(focused()){this.focus(file);return;}
      // The active view can finish swapping files after the workspace event fires.
      queueMicrotask(()=>{
        if(disposed)return;
        if(focused())this.focus(file);
        else checkOpen();
      });
    }));
    plugin.registerEvent(workspace.on('layout-change',checkOpen));
    plugin.registerEvent(workspace.on('window-close',checkOpen));
    workspace.onLayoutReady(()=>{if(!disposed)this.focus(workspace.getActiveViewOfType(MarkdownView)?.file);});
    plugin.register(()=>{disposed=true;this.set(undefined);});
  }

  renamed(){
    const file=this.file;
    if(file?.path!==this.currentPath)this.set(file?.extension.toLowerCase()==='md'?file:undefined);
  }

  deleted(file:TAbstractFile){
    this.deletedFiles.add(file);
    if(this.file&&(file===this.file||this.path===file.path||this.path?.startsWith(file.path+'/'))){
      this.deletedFiles.add(this.file);
      this.set(undefined);
    }
  }

  private focus(file:TFile|null|undefined){
    if(file?.extension.toLowerCase()==='md'&&!this.deletedFiles.has(file))this.set(file);
  }

  private set(file:TFile|undefined){
    this.file=file;
    const path=file?.path;
    if(path===this.currentPath)return;
    this.currentPath=path;
    this.changed(path);
  }
}
