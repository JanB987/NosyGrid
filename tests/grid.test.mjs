import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {JSDOM} from 'jsdom';
import {installGridDOM} from './grid-dom.mjs';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const output=path.resolve('test-build/memory-grid.mjs');
const bundle=await build({
  stdin:{contents:"export {Grid} from './src/grid/grid'; export {gridPerformance} from './src/grid/performance'; export {InboxSource} from './tests/fixtures/memory-source';",resolveDir:process.cwd()},
  outfile:output,bundle:true,metafile:true,format:'esm',platform:'node',external:['yaml'],
  alias:{obsidian:path.resolve('tests/obsidian-mock.mjs')}
});
const {Grid,gridPerformance,InboxSource}=await import(pathToFileURL(output));
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
function page(t){
  const dom=new JSDOM('<main></main>');installGridDOM(dom);
  t.after(()=>dom.window.close());
  globalThis.notices=[];
  return dom.window.document;
}
function mount(t,doc,source=new InboxSource(),settings={}){
  const state=new Map(Object.entries(settings));
  const host=doc.body.createEl('section');
  const grid=new Grid(host,source,{get:key=>state.get(key),set:(key,value)=>state.set(key,value)});
  t.after(()=>grid.dispose());
  const cell=(id,column)=>[...host.querySelectorAll('td[data-property]')].find(el=>el.dataset.path===id&&el.dataset.property===column);
  return {host,source,grid,cell,state};
}
function key(el,name){
  el.dispatchEvent(new el.ownerDocument.defaultView.KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true}));
}
function paste(el,text){
  const event=new el.ownerDocument.defaultView.Event('paste',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'clipboardData',{value:{getData:()=>text}});
  el.dispatchEvent(event);
}

test('an inbox mounts the production grid without loading the Bases adapter or a vault',async t=>{
  assert.deepEqual(Object.keys(bundle.metafile.inputs).filter(name=>name.includes('adapters/bases')),[]);
  const {host,cell,source}=mount(t,page(t),new InboxSource(),{manualGroups:[{property:'account',layout:'vertical'}]});
  assert.equal(host.querySelectorAll('.manual-order-primary-stack').length,2);
  assert.deepEqual([...host.querySelectorAll('.manual-order-group-value')].map(el=>el.textContent),['Accounts','Studio']);
  assert.equal(cell('msg:7','receivedAt').textContent,'2026-11-27T10:15:00.000');
  assert.equal(cell('msg:7','unread').querySelector('input').checked,true);
  assert.equal(cell('msg:7','size').textContent,'720');
  assert.match(cell('msg:7','sender').textContent,/Carla/);
  assert.equal(cell('msg:#8','labels').querySelector('li').textContent,'finance');
  const selected=cell('msg:7','subject');selected.focus();
  assert.equal(selected.getAttribute('aria-selected'),'true');
  key(selected,'Enter');await tick();
  const draft=selected.querySelector('textarea');draft.value='Approved';key(draft,'Enter');await tick();
  assert.equal(source.records.get('msg:7').get('subject'),'Approved');
  assert.equal(source.writes,1);
  assert.equal(cell('msg:7','subject').textContent,'Approved');
});

test('rows are created detached by the owning window and grid timings use its clock',t=>{
  const main=page(t).defaultView,popup=page(t).defaultView;
  const rowsCreated=[],mainSamples=[],popupSamples=[];
  main.__nosyGridPerf=sample=>mainSamples.push(sample);
  popup.__nosyGridPerf=sample=>popupSamples.push(sample);
  let time=100;
  t.mock.method(popup.performance,'now',()=>time+=10);
  const createEl=popup.createEl;
  t.mock.method(popup,'createEl',(tag,...args)=>{
    const element=createEl(tag,...args);
    if(tag==='tr'&&!args[0]?.parent)rowsCreated.push({element,detached:!element.parentNode,owner:element.ownerDocument});
    return element;
  });
  const {host}=mount(t,popup.document);
  assert.equal(rowsCreated.length,2);
  assert.deepEqual(rowsCreated.map(record=>record.element),[...host.querySelectorAll('tr[data-row-path]')]);
  assert.ok(rowsCreated.every(({element,detached,owner})=>detached&&owner===popup.document&&element instanceof popup.HTMLTableRowElement));
  assert.equal(mainSamples.length,0);
  assert.equal(popupSamples.length,1);
  assert.equal(popupSamples[0].snapshotMs,10);
  assert.equal(popupSamples[0].totalMs,time-110);
  assert.equal(gridPerformance(null),undefined);
});

test('stateful source validation applies to configured rules and retained empty groups',t=>{
  const checked=[];
  class ValidatingSource extends InboxSource {
    validGroupColumn(id){checked.push(id);return this.columns.some(column=>column.id===id);}
  }
  const {host,source,state}=mount(t,page(t),new ValidatingSource(),{manualGroups:[{property:'account'}]});
  assert.ok(checked.includes('account'));
  assert.equal(state.get('manualKnownGroups').groups.length,2);
  checked.length=0;
  source.records.delete('msg:7');source.publish();
  const headers=[...host.querySelectorAll('.manual-order-group-header')];
  const empty=headers.find(header=>header.querySelector('.manual-order-group-value')?.textContent==='Studio');
  assert.equal(empty?.querySelector('.manual-order-group-count')?.textContent,'0');
  assert.ok(checked.filter(id=>id==='account').length>=2);
});

test('absent, null, empty text and an empty list survive reads and incremental updates',t=>{
  const {source,cell}=mount(t,page(t));
  const record=source.records.get('msg:7'),originalRow=cell('msg:7','subject').parentElement;
  const other=cell('msg:7','size');
  for(const value of [undefined,null,'',[]]){
    const previous=cell('msg:7','subject');
    if(value===undefined)record.delete('subject');else record.set('subject',value);
    source.publish();
    assert.deepEqual(source.value('msg:7','subject'),{exists:value!==undefined,value});
    assert.equal(cell('msg:7','subject').parentElement,originalRow);
    assert.notEqual(cell('msg:7','subject'),previous);
    assert.equal(cell('msg:7','size'),other);
  }
  assert.equal(cell('msg:7','subject').querySelectorAll('li').length,0);
  assert.ok(source.value('msg:7','receivedAt').value instanceof Date);
});

test('read-only columns, row overrides and revoked permissions prevent editing and paste',async t=>{
  const {source,cell}=mount(t,page(t));
  for(const [id,column] of [['msg:7','account'],['msg:#8','size']]){
    const el=cell(id,column);el.focus();key(el,'Enter');paste(el,'blocked');await tick();
    assert.equal(el.querySelector('.manual-order-editor'),null);
    assert.match(el.title,/read.only|mailbox/i);
  }
  assert.equal(source.writes,0);
  const el=cell('msg:7','subject');el.focus();paste(el,'Pasted');await tick();
  assert.equal(cell('msg:7','subject').textContent,'Pasted');
  key(cell('msg:7','subject'),'Enter');await tick();
  const draft=cell('msg:7','subject').querySelector('textarea');draft.value='Revoked';
  source.can=()=>false;source.publish();key(draft,'Enter');await tick();
  assert.equal(source.writes,1);assert.equal(draft.getAttribute('aria-invalid'),'true');
});

test('two mounts have separate drafts, layout and selection while consuming the same updates',async t=>{
  const doc=page(t),source=new InboxSource();
  const first=mount(t,doc,source),second=mount(t,doc,source,{manualGroups:[{property:'account',layout:'vertical'}]});
  const left=first.cell('msg:7','subject'),right=second.cell('msg:#8','account');
  left.focus();right.focus();assert.equal(left.getAttribute('aria-selected'),'true');
  assert.equal(right.getAttribute('aria-selected'),'true');
  assert.equal(first.host.querySelectorAll('.manual-order-primary-board').length,0);
  assert.equal(second.host.querySelectorAll('.manual-order-primary-board').length,1);
  key(left,'Enter');await tick();
  const draft=left.querySelector('textarea');draft.value='Pending';
  source.records.get('msg:7').set('size',900);source.publish();
  assert.equal(draft.value,'Pending');assert.equal(second.cell('msg:7','size').textContent,'900');
  assert.equal(second.host.querySelector('.manual-order-editor'),null);
  key(draft,'Escape');await tick();
  assert.equal(first.cell('msg:7','size').textContent,'900');
  first.grid.dispose();assert.equal(source.listeners.size,1);assert.equal(first.host.childElementCount,0);
  source.publish();assert.equal(second.host.querySelectorAll('tbody tr').length,2);
});

test('disposal unsubscribes and a late read or notification cannot remount a grid',async t=>{
  const {grid,source,cell,host}=mount(t,page(t));
  const [lateUpdate]=source.listeners;
  const begin=source.beginEdit.bind(source);let release;
  source.beginEdit=async(...args)=>{await new Promise(resolve=>{release=resolve;});return begin(...args);};
  key(cell('msg:7','subject'),'Enter');grid.dispose();grid.dispose();release();lateUpdate();await tick();
  assert.equal(source.listeners.size,0);assert.equal(host.childElementCount,0);assert.equal(source.writes,0);
});

test('partial results identify the window and suppress whole-result operations',async t=>{
  const source=new InboxSource(),calls=[];
  source.scope={kind:'window',total:60,continuation:'page-2'};
  source.can=()=>true;source.reorder=()=>calls.push('order');source.moveGroup=()=>calls.push('group');
  source.summaries=()=>({begin(){},group(){calls.push('summary');},total(){calls.push('total');},refresh(columns){assert.deepEqual(columns,[]);}});
  const {host}=mount(t,page(t),source,{manualGroups:[{property:'account',layout:'vertical'}]});
  assert.match(host.textContent,/2 rows \(partial result, 60 total\)/);
  assert.equal(host.querySelector('.manual-order-summary-trigger'),null);
  for(const handle of host.querySelectorAll('.manual-order-handle')){
    assert.equal(handle.draggable,false);
    handle.dispatchEvent(new host.ownerDocument.defaultView.KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true}));
  }
  assert.deepEqual(calls,[]);
});

test('schema notifications accept arbitrary column IDs, including object method names',t=>{
  const {host,source,cell}=mount(t,page(t));
  const id='constructor',first=source.records.get('msg:7');
  source.columns.push({id,label:'Channel',type:'text'});
  first.set(id,'Archive');source.publish();assert.equal(cell('msg:7',id).textContent,'Archive');
  const menu=[...host.querySelectorAll('button')].find(button=>button.textContent==='Groups');menu.click();
  const property=host.querySelector('[aria-label="New grouping property"]');property.value=id;
  [...host.querySelectorAll('button')].find(button=>button.textContent==='Add group by').click();
  assert.ok([...host.querySelectorAll('.manual-order-group-value')].some(label=>label.textContent==='Archive'));
  source.columns.pop();source.publish();assert.equal(cell('msg:7',id),undefined);
  assert.equal(host.querySelector('.manual-order-group-section'),null);
});
