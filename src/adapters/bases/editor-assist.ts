import {Keymap,type App} from 'obsidian';
import {LinkSuggest} from './link-suggest';
import {bindSelectedLinkDrag} from './link-drag';
import {wikilinkAt} from '../../link-syntax';
import type {EditorAssist} from '../../cell-editor';

export function editorAssist(app:App,path:string){
  return (input:HTMLInputElement|HTMLTextAreaElement):EditorAssist=>{
    const suggest=new LinkSuggest(app,input,path);
    const stopDrag=bindSelectedLinkDrag(input,app,path);
    const click=(event:MouseEvent)=>{
      if(input.readOnly||!Keymap.isModEvent(event)||input.selectionStart===null||input.selectionStart!==input.selectionEnd)return;
      const link=wikilinkAt(input.value,input.selectionStart);
      if(!link?.target)return;
      event.preventDefault();event.stopImmediatePropagation();suggest.dismiss();
      void app.workspace.openLinkText(link.target,path,Keymap.isModEvent(event));
    };
    const onClick=(event:Event)=>click(event as MouseEvent);
    input.addEventListener('click',onClick,true);
    return {
      handleKey:event=>suggest.handleKey(event),close:()=>suggest.close(),
      destroy:()=>{input.removeEventListener('click',onClick,true);stopDrag();suggest.destroy();}
    };
  };
}
