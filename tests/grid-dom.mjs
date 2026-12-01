export function installGridDOM(dom){
  const proto=dom.window.HTMLElement.prototype;
  proto.createEl=function(tag,options={}) {
    const el=this.ownerDocument.createElement(tag);
    if(options.cls)el.className=options.cls;
    if(options.text)el.textContent=options.text;
    for(const [k,v] of Object.entries(options.attr??{}))el.setAttribute(k,v);
    this.append(el);return el;
  };
  proto.createDiv=function(options){return this.createEl('div',options);};
  proto.createSpan=function(options){return this.createEl('span',options);};
  proto.empty=function(){this.replaceChildren();};
  proto.setText=function(text){this.textContent=text;};
  proto.addClass=function(...classes){this.classList.add(...classes);};
  proto.removeClass=function(...classes){this.classList.remove(...classes);};
}
