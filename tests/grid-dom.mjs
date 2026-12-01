export function installGridDOM(dom){
  const view=dom.window;
  view.createEl=function(tag,options={},callback) {
    const el=view.document.createElement(tag);
    if(typeof options==='string')options={cls:options};
    if(options.cls)el.className=Array.isArray(options.cls)?options.cls.join(' '):options.cls;
    if(options.text)el.append(options.text);
    for(const [k,v] of Object.entries(options.attr??{}))el.setAttribute(k,v);
    callback?.(el);
    if(options.parent)options.parent.insertBefore(el,options.prepend?options.parent.firstChild:null);
    return el;
  };
  const node=view.Node.prototype;
  node.createEl=function(tag,options={},callback){
    if(typeof options==='string')options={cls:options};
    return view.createEl(tag,{...options,parent:this},callback);
  };
  const proto=view.HTMLElement.prototype;
  proto.createDiv=function(options){return this.createEl('div',options);};
  proto.createSpan=function(options){return this.createEl('span',options);};
  proto.empty=function(){this.replaceChildren();};
  proto.setText=function(text){this.textContent=text;};
  proto.addClass=function(...classes){this.classList.add(...classes);};
  proto.removeClass=function(...classes){this.classList.remove(...classes);};
}
