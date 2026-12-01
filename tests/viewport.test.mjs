import {test} from 'node:test';
import assert from 'node:assert/strict';
import {access,readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import path from 'node:path';
import {parse} from 'yaml';

const candidates=[process.env.OBSIDIAN_TEST_BROWSER,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe'].filter(Boolean);
let executablePath;
for(const candidate of candidates)try{await access(candidate);executablePath=candidate;break;}catch{/* Try the next browser. */}

test('Style Settings exposes the six active note controls with their ranges',async()=>{
  const css=await readFile('styles.css','utf8');
  const metadata=parse(css.match(/\/\* @settings\s*([\s\S]+?)\*\//)[1]);
  assert.equal(metadata.name,'NosyGrid');
  assert.equal(metadata.settings[0].title,'Active note row');
  const controls=metadata.settings.slice(1);
  assert.equal(controls.length,6);
  for(const control of controls)assert.ok(css.includes(`var(--${control.id},`),control.id);
  assert.deepEqual(controls.filter(control=>control.type==='variable-number-slider').map(({min,max,step,default:value})=>[min,max,step,value]),
    [[0,6,1,2],[80,150,1,100],[100,900,100,600]]);
  assert.equal(controls.find(control=>control.id.endsWith('-background-color')).opacity,true);
});

test('real browser: viewport rendering and interactions over complete Bases results',{skip:!executablePath},async t=>{
  const bundle=await build({
    stdin:{contents:"export {default,ManualOrderView} from './src/main.ts'; export {installGridDOM} from './tests/grid-dom.mjs';",resolveDir:process.cwd()},
    bundle:true,platform:'browser',format:'iife',globalName:'ViewportTest',write:false,
    alias:{obsidian:path.resolve('tests/obsidian-mock.mjs')}
  });
  const browser=await chromium.launch({executablePath,headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:950,height:720}});
  await page.setContent('<style>body{font:14px/20px Arial;margin:0} #viewport-host{width:860px;height:560px} button{font:inherit}</style><main id="viewport-host"></main>');
  await page.addStyleTag({path:'styles.css'});
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  await page.evaluate(()=>{
    ViewportTest.installGridDOM(window);
    HTMLElement.prototype.onWindowMigrated=function(listener){
      this.viewportTestMigrate=listener;return ()=>{delete this.viewportTestMigrate;};
    };
    globalThis.notices=[];
    globalThis.noteId=index=>'Note '+String(index).padStart(5,'0')+'.md';
    globalThis.root=()=>document.querySelector('.manual-order-bases');
    globalThis.rows=()=>[...root().querySelectorAll('tr[data-row-path]')];
    globalThis.cell=(index,property='note.text')=>root().querySelector(`td[data-path="${noteId(index)}"][data-property="${property}"]`);
    globalThis.frames=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    globalThis.scroll=async (y,x=0)=>{root().scrollTop=y;root().scrollLeft=x;await frames();};
    globalThis.key=(el,key,extra={})=>el.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...extra}));
    globalThis.clip=(el,type,value)=>{
      const clipboardData=new DataTransfer();
      if(value!==undefined)clipboardData.setData('text/plain',value);
      el.dispatchEvent(new ClipboardEvent(type,{bubbles:true,cancelable:true,clipboardData}));
      return clipboardData.getData('text/plain');
    };
    globalThis.openGrid=(count,layout='flat',columns=['file.name'],host=document.querySelector('#viewport-host'))=>{
      window.view?.unload();
      globalThis.events=[];
      window.__nosyGridPerf=sample=>events.push(sample);
      globalThis.writes=0;
      globalThis.saves=0;
      globalThis.columns=columns;
      globalThis.options={orderStorage:'sequence',orderProperty:'priority'};
      if(layout!=='flat')options.manualGroups=[{property:'note.team',layout:layout==='horizontal'?'horizontal':'vertical'}];
      if(layout==='nested')options.manualGroups.push({property:'note.bucket',layout:'vertical'});
      globalThis.records=new Map(Array.from({length:count},(_,index)=>{
        const path=noteId(index),basename=path.slice(0,-3);
        const file={path,name:path,basename,extension:'md'},fm={
          priority:index,text:'value '+index,items:Array.from({length:8},(_,item)=>'item '+item),
          team:['A','B','C','D'][index%4],bucket:['Ready','Later'][Math.floor(index/4)%2]
        };
        return [path,{file,fm}];
      }));
      globalThis.app={
        vault:{getFileByPath:id=>records.get(id)?.file,getMarkdownFiles:()=>[...records.values()].map(({file})=>file),
          read:async file=>'---\n'+JSON.stringify(records.get(file.path).fm)+'\n---\nBody'},
        metadataCache:{getFileCache:file=>({frontmatter:records.get(file.path)?.fm})},
        fileManager:{processFrontMatter:async(file,edit)=>{writes++;edit(records.get(file.path).fm);}},
        workspace:{openLinkText:async()=>{},trigger:()=>{},containerEl:document.body},renderContext:{}
      };
      globalThis.testApp=app;
      globalThis.plugin=new ViewportTest.default();
      globalThis.view=new ViewportTest.ManualOrderView({app},host,plugin);
      view.config={get:key=>options[key],set:(key,value)=>{saves++;if(value===null)delete options[key];else options[key]=structuredClone(value);},
        getOrder:()=>columns,getDisplayName:id=>id};
      globalThis.entries=[...records.values()].map(({file,fm})=>({file,getValue:id=>id.startsWith('note.')?{
        toString:()=>String(fm[id.slice(5)]??''),renderTo:el=>el.setText(String(fm[id.slice(5)]??''))
      }:null}));
      globalThis.show=items=>{view.data={data:items,groupedData:[{entries:items,hasKey:()=>false}]};view.onDataUpdated();};
      show(entries);
    };
  });

  await t.test('mounted rows stay bounded across all supported layouts and scroll positions',async()=>{
    const measurements=await page.evaluate(async()=>{
      const results=[];
      for(const layout of ['flat','horizontal','board','nested']){
        for(const count of [1000,2665,5000]){
          openGrid(count,layout);
          const logical=view.grid.displayedRowPaths();
          const result={layout,count,logical:logical.length,mounted:[],seen:false,viewportEvents:0,redraws:0};
          const firstTable=root().querySelector('table');
          await frames();
          events.length=0;
          const maxY=root().scrollHeight-root().clientHeight,maxX=root().scrollWidth-root().clientWidth;
          for(const [y,x] of [[0,0],[maxY*.35,0],[maxY,0],[maxY*.45,maxX],[maxY,maxX]]){
            await scroll(y,x);
            result.mounted.push(rows().length);
          }
          const last=logical.at(-1),lastCell=view.grid.revealCell(last,'file.name');
          result.seen=lastCell?.dataset.path===last&&lastCell.isConnected;
          result.viewportEvents=events.filter(event=>event.result==='viewport').length;
          result.redraws=events.filter(event=>event.result==='rebuilt').length;
          result.stableTable=root().querySelector('table')===firstTable;
          results.push(result);
        }
      }
      return results;
    });
    for(const result of measurements){
      assert.equal(result.logical,result.count);
      assert.ok(result.seen,JSON.stringify(result));
      assert.ok(Math.max(...result.mounted)<=90,JSON.stringify(result));
      assert.ok(result.mounted.every(count=>count>0),JSON.stringify(result));
      assert.ok(result.viewportEvents>0,JSON.stringify(result));
      assert.equal(result.redraws,0);
      assert.equal(result.stableTable,true);
    }
    t.diagnostic('Peak mounted rows by layout and result count '+JSON.stringify(measurements.map(({layout,count,mounted})=>[layout,count,Math.max(...mounted)])));
  });

  await t.test('nested board bodies use their own scroll offsets and clip across columns',async()=>{
    const result=await page.evaluate(async()=>{
      openGrid(1000,'nested',['file.name','note.text','note.items']);
      const scroller=root().querySelector('[data-group-scroll-key]');
      scroller.style.maxHeight='275px';
      await frames();
      const first=rows().filter(row=>scroller.contains(row)).map(row=>row.dataset.rowPath);
      scroller.scrollTop=4200;
      await frames();
      const later=rows().filter(row=>scroller.contains(row)).map(row=>row.dataset.rowPath);
      return {first,later,scrollTop:scroller.scrollTop,rootTop:root().scrollTop};
    });
    assert.ok(result.first.length&&result.later.length);
    assert.ok(result.scrollTop>0);
    assert.equal(result.rootTop,0);
    assert.notEqual(result.first[0],result.later[0]);
  });

  await t.test('board drag scrolling keeps the drag source mounted',async()=>{
    const result=await page.evaluate(async()=>{
      openGrid(1000,'board');
      const source=rows()[0],handle=source.querySelector('.manual-order-handle');
      const box=root().getBoundingClientRect(),dataTransfer=new DataTransfer();
      handle.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer,clientX:80,clientY:120}));
      root().dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer,clientX:100,clientY:box.bottom-8}));
      for(let i=0;i<5;i++)await frames();
      const top=root().scrollTop,pinned=source.isConnected;
      handle.dispatchEvent(new DragEvent('dragend',{bubbles:true,cancelable:true,dataTransfer}));
      await frames();
      return {top,pinned,stopped:top===root().scrollTop};
    });
    assert.ok(result.top>50,JSON.stringify(result));
    assert.equal(result.pinned,true);
    assert.equal(result.stopped,true);
  });

  await t.test('keyboard, range clipboard and pending editors cross the window',async()=>{
    await page.evaluate(async()=>{openGrid(300,'flat',['note.text']);await frames();cell(0).focus();});
    for(let i=0;i<32;i++)await page.keyboard.press('Shift+ArrowDown');
    const keyboard=await page.evaluate(()=>({
      focus:document.activeElement?.dataset.path,range:view.grid.selection.getRange().length,top:root().scrollTop
    }));
    assert.equal(keyboard.focus,'Note 00032.md');
    assert.equal(keyboard.range,33);
    assert.ok(keyboard.top>0);
    const selected=await page.evaluate(async()=>{
      await scroll(48*61);
      const target=cell(63);
      const event=new PointerEvent('pointerdown',{bubbles:true,cancelable:true,button:0,shiftKey:true,pointerType:'mouse',pointerId:1,isPrimary:true});
      target.dispatchEvent(event);
      target.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,cancelable:true,button:0,pointerType:'mouse',pointerId:1,isPrimary:true}));
      const copied=clip(target,'copy').split('\n');
      clip(target,'paste','new text');
      for(let attempt=0;view.grid.pasting&&attempt<60;attempt++)await frames();
      return {first:copied[0],last:copied.at(-1),length:copied.length,writes,values:[0,31,63,64].map(index=>records.get(noteId(index)).fm.text)};
    });
    assert.deepEqual(selected,{first:'value 0',last:'value 63',length:64,writes:64,values:['new text','new text','new text','value 64']});
    const editor=await page.evaluate(async()=>{
      const original=view.source.beginEdit.bind(view.source);
      let release;
      view.source.beginEdit=(...args)=>new Promise(resolve=>{release=()=>resolve(original(...args));});
      const pending=view.grid.editCell(noteId(63),'note.text');
      await scroll(48*180);
      const heldWhileLoading=!!cell(63);
      release();await pending;
      view.source.beginEdit=original;
      const input=root().querySelector('.manual-order-editor-input');
      input.value='draft';
      await scroll(48*200);
      const pinned=input.isConnected&&document.activeElement===input&&input.value==='draft';
      key(input,'Escape');
      await frames();
      const closed=!input.isConnected&&!view.grid.activeEditor;
      await view.grid.editCell(noteId(66),'note.text');
      key(root().querySelector('.manual-order-editor-input'),'Tab');
      for(let attempt=0;attempt<60&&!cell(67)?.contains(view.grid.activeEditor?.element);attempt++)await frames();
      return {heldWhileLoading,pinned,closed,writes,path:document.activeElement.closest('td')?.dataset.path};
    });
    assert.deepEqual(editor,{heldWhileLoading:true,pinned:true,closed:true,writes:64,path:'Note 00067.md'});
  });

  await t.test('height changes and membership edits preserve the scroll anchor',async()=>{
    const result=await page.evaluate(async()=>{
      openGrid(400,'flat',['file.name','note.items']);
      options.manualRowHeights={[noteId(200)]:140};
      view.onDataUpdated();
      await scroll(48*198);
      const top=row=>Math.round(row.getBoundingClientRect().top);
      const anchor=root().querySelector(`tr[data-row-path="${noteId(201)}"]`);
      const old=top(anchor),expanded=Math.round(root().querySelector(`tr[data-row-path="${noteId(200)}"]`).getBoundingClientRect().height);
      options.manualRowHeights={[noteId(0)]:180,[noteId(200)]:140};
      view.onDataUpdated();
      const resized=top(anchor);
      show(entries.slice(1));
      const filtered=top(root().querySelector(`tr[data-row-path="${noteId(201)}"]`));
      show(entries);
      const returned=top(root().querySelector(`tr[data-row-path="${noteId(201)}"]`));
      return {old,resized,filtered,returned,expanded,logical:view.grid.displayedRowPaths().length};
    });
    assert.equal(result.expanded,140);
    assert.equal(result.logical,400);
    for(const position of [result.resized,result.filtered,result.returned])assert.ok(Math.abs(position-result.old)<=1,JSON.stringify(result));
  });

  await t.test('the active note stays virtualized through focus changes, filter and row remount',async()=>{
    const result=await page.evaluate(async()=>{
      openGrid(2665);await frames();
      const table=root().querySelector('table'),initial=rows();
      const marked=()=>root().querySelector('.manual-order-highlighted-row');
      events.length=0;const before=saves;
      view.highlightNote(noteId(0));
      const first=marked()===initial[0];
      view.highlightNote(noteId(1900));
      await frames();
      const offScreen=!marked()&&root().scrollTop===0&&rows().every((row,index)=>row===initial[index]);
      const focusEvents=events.length;
      await scroll(48*1898);
      const later=marked()?.dataset.rowPath;
      const mounted=rows().length;
      await scroll(0);
      const gone=!marked();
      await scroll(48*1898);
      const remounted=marked()?.dataset.rowPath;
      const sameTable=table===root().querySelector('table'),rebuilds=events.filter(event=>event.result==='rebuilt').length;
      show(entries.filter(entry=>entry.file.path!==noteId(1900)));
      const filtered=!marked();
      show(entries);await frames();
      const returned=marked()?.dataset.rowPath;
      return {first,offScreen,focusEvents,later,mounted,gone,remounted,filtered,returned,writes,focusSaves:saves-before,sameTable,rebuilds};
    });
    assert.ok(result.mounted>0&&result.mounted<=25,JSON.stringify(result));
    assert.deepEqual({...result,mounted:undefined},{first:true,offScreen:true,focusEvents:0,later:'Note 01900.md',mounted:undefined,
      gone:true,remounted:'Note 01900.md',filtered:true,returned:'Note 01900.md',writes:0,focusSaves:0,sameTable:true,rebuilds:0});
    t.diagnostic(`Active note remount in 2,665 results used ${result.mounted} mounted rows.`);
  });

  await t.test('expanded lists fit larger wrapped text and save their base height',async()=>{
    const result=await page.evaluate(async()=>{
      openGrid(2665,'flat',['file.name','note.items']);
      records.get(noteId(0)).fm.items=['Long words that wrap in large type','Similar wrap in the second item','And the third'];
      view.onDataUpdated();await frames();
      const td=cell(0,'note.items'),row=td.closest('tr'),list=td.querySelector('.manual-order-list-items');
      list.style.width='140px';
      const css=document.body.style;
      css.setProperty('--font-ui-small','16px');
      css.setProperty('--nosygrid-active-note-text-size','150%');
      try{
        const base=list.scrollHeight+27;
        view.highlightNote(noteId(0));await frames();
        const before=saves;
        td.querySelector('.manual-order-list-toggle').click();await frames();
        const shown=list.parentElement.clientHeight>=list.scrollHeight;
        const saved=options.manualRowHeights[noteId(0)],height=row.getBoundingClientRect().height;
        const following=view.grid.viewport.hit(0,row.nextElementSibling.getBoundingClientRect().top+1)?.row.path;
        view.highlightNote(noteId(1));await frames();
        return {base,saved,height,shown,following,unmarked:row.getBoundingClientRect().height,saveCount:saves-before};
      }finally{
        css.removeProperty('--font-ui-small');css.removeProperty('--nosygrid-active-note-text-size');
      }
    });
    assert.ok(result.shown&&result.height>result.saved,JSON.stringify(result));
    assert.deepEqual([result.saved,result.unmarked,result.saveCount,result.following],[result.base,result.base,1,'Note 00001.md']);
  });

  await t.test('a typography change anchors the affected scrolled board column',async()=>{
    const result=await page.evaluate(async()=>{
      openGrid(2665,'board');
      const scrollers=[...root().querySelectorAll('[data-group-scroll-key]')].slice(0,2);
      for(const scroller of scrollers){scroller.style.maxHeight='275px';scroller.scrollTop=48*39;}
      await frames();
      const locations=view.grid.logicalRows;
      const anchored=group=>locations.find(location=>location.group===group&&location.index===41).row.path;
      const tops=()=>scrollers.map((scroller,group)=>scroller.querySelector(`tr[data-row-path="${anchored(group)}"]`).getBoundingClientRect().top);
      const target=locations.find(location=>location.group===1&&location.index===0).row.path;
      view.highlightNote(target);
      const before=tops(),variables={'--font-ui-small':'16px','--nosygrid-active-note-text-size':'150%'};
      for(const [name,value] of Object.entries(variables))document.body.style.setProperty(name,value);
      try{
        await frames();
        return {delta:tops().map((top,index)=>top-before[index]),scrolled:scrollers.map(scroller=>scroller.scrollTop)};
      }finally{
        for(const name of Object.keys(variables))document.body.style.removeProperty(name);
      }
    });
    assert.ok(result.delta.every(delta=>Math.abs(delta)<=1),JSON.stringify(result));
    assert.ok(result.scrolled[1]>result.scrolled[0],JSON.stringify(result));
  });

  await t.test('a grid moved to another document keeps the marker and its virtual viewport',async()=>{
    const result=await page.evaluate(async()=>{
      openGrid(2665);await frames();
      const host=document.querySelector('#viewport-host'),grid=root(),table=grid.querySelector('table');
      events.length=0;
      view.highlightNote(noteId(1400));
      const frame=document.createElement('iframe');frame.style.cssText='width:900px;height:600px';document.body.append(frame);
      const other=frame.contentDocument,win=frame.contentWindow;
      ViewportTest.installGridDOM(win);
      const popupEvents=[];
      win.__nosyGridPerf=sample=>popupEvents.push(sample);
      for(const style of document.querySelectorAll('style'))other.head.append(style.cloneNode(true));
      const move=doc=>{doc.body.append(host);host.viewportTestMigrate(doc.defaultView);grid.viewportTestMigrate(doc.defaultView);};
      const style='--nosygrid-active-note-text-size';
      document.body.style.setProperty(style,'150%');
      try{
        move(other);await frames();
        const focus=other.body.createEl('button',{text:'Keep focus'});focus.focus();
        const hidden=grid.scrollTop===0&&!grid.querySelector('.manual-order-highlighted-row');
        grid.scrollTop=48*1398;await frames();
        const target=grid.querySelector('.manual-order-highlighted-row'),size=win.getComputedStyle(target.querySelector('a')).fontSize;
        return {hidden,path:target.dataset.rowPath,size,mounted:grid.querySelectorAll('tr[data-row-path]').length,
          sameTable:table===grid.querySelector('table'),writes,focusKept:other.activeElement===focus,
          owner:target instanceof win.HTMLTableRowElement,mainSamples:events.length,
          popupScrollOnly:popupEvents.length>0&&popupEvents.every(event=>event.result==='viewport')};
      }finally{
        document.body.style.removeProperty(style);move(document);frame.remove();
      }
    });
    assert.ok(result.mounted>0&&result.mounted<=25,JSON.stringify(result));
    assert.deepEqual({...result,mounted:undefined},{hidden:true,path:'Note 01400.md',size:'21px',mounted:undefined,sameTable:true,writes:0,
      focusKept:true,owner:true,mainSamples:0,popupScrollOnly:true});
  });

  await t.test('primary groups drag and split with owning-window stack IDs at 2,665 results',async()=>{
    const outcomes=await page.evaluate(async()=>{
      const frame=document.body.appendChild(document.createElement('iframe'));
      frame.style.cssText='width:900px;height:600px';
      const other=frame.contentDocument;
      ViewportTest.installGridDOM(frame.contentWindow);
      for(const style of document.querySelectorAll('style'))other.head.append(style.cloneNode(true));
      const popupHost=other.body.createEl('main',{attr:{id:'viewport-host'}});
      const mainHost=document.querySelector('#viewport-host');
      const stackId='00000000-0000-4000-8000-000000000001';
      const outcomes=[];
      try{
        for(const host of [mainHost,popupHost]){
          const doc=host.ownerDocument,win=doc.defaultView;
          let uuidCalls=0;
          const uuid=Object.getOwnPropertyDescriptor(win.crypto,'randomUUID');
          Object.defineProperty(win.crypto,'randomUUID',{configurable:true,value:()=>{uuidCalls++;return stackId;}});
          try{
            openGrid(2665,'board',['file.name'],host);await frames();
            const groups=()=>[...host.querySelectorAll('[data-primary-group]')];
            const [a,b]=groups();
            const grip=group=>group.querySelector('[data-order-controller="primary"]');
            const label=group=>group.querySelector('.manual-order-group-value').textContent;
            const groupB=()=>groups().find(group=>label(group)==='B');
            const bounds=a.getBoundingClientRect(),dataTransfer=new win.DataTransfer();
            grip(b).dispatchEvent(new win.DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));
            const target={bubbles:true,cancelable:true,dataTransfer,clientX:bounds.left+bounds.width/2,clientY:bounds.top+2};
            a.dispatchEvent(new win.DragEvent('dragover',target));
            const indicator=a.classList.contains('primary-stack-above');
            a.dispatchEvent(new win.DragEvent('drop',target));
            const stacked=groupB()?.parentElement.querySelectorAll('[data-primary-group]').length;
            const focused=doc.activeElement===grip(groupB());
            grip(groupB()).dispatchEvent(new win.KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true}));
            await frames();
            outcomes.push({indicator,stacked,focused,uuidCalls,id:groupB()?.parentElement.dataset.primaryColumn,
              rows:host.querySelectorAll('tr[data-row-path]').length,logical:view.grid.displayedRowPaths().length,writes});
          }finally{
            if(uuid)Object.defineProperty(win.crypto,'randomUUID',uuid);else delete win.crypto.randomUUID;
          }
        }
      }finally{view.unload();frame.remove();}
      return outcomes;
    });
    for(const outcome of outcomes){
      assert.ok(outcome.rows>0&&outcome.rows<=60,JSON.stringify(outcome));
      assert.deepEqual({...outcome,rows:undefined},{indicator:true,stacked:2,focused:true,uuidCalls:2,
        id:'stack-00000000-0000-4000-8000-000000000001',rows:undefined,logical:2665,writes:0});
    }
  });

  await t.test('live active note styles compose with selection and keep displayed heights indexed',async()=>{
    const result=await page.evaluate(async()=>{
      const css=document.body.style;
      css.setProperty('--font-ui-small','16px');
      css.setProperty('--text-normal','rgb(22, 33, 44)');
      css.setProperty('--interactive-accent','rgb(10, 30, 50)');
      css.setProperty('--background-modifier-border','rgb(20, 40, 60)');
      const settings={'outline-width':'6px','outline-color':'#ee22cc','background-color':'#12345680',
        'text-color':'#1060b0','text-size':'150%','font-weight':'900'};
      const set=(name,value)=>css.setProperty('--nosygrid-active-note-'+name,value);
      const row=index=>cell(index,'file.name').closest('tr');
      const top=row=>Math.round(row.getBoundingClientRect().top);
      try{
        openGrid(2665,'flat',['file.name','note.text','note.items']);await frames();
        view.highlightNote(noteId(0));
        const table=root().querySelector('table'),first=row(0),text=first.querySelector('.manual-order-file-link');
        const defaults={color:getComputedStyle(text).color,weight:getComputedStyle(text).fontWeight,
          outline:getComputedStyle(first.cells[0],'::before').borderTopColor};
        events.length=0;const before=saves;
        await scroll(48*70);
        const anchorBefore=top(row(72));
        for(const [name,value] of Object.entries(settings))set(name,value);
        await frames();
        const anchorAfter=top(row(72));
        await scroll(0);
        const active=row(0),last=active.cells[active.cells.length-1],middle=active.cells[1];
        const name=active.querySelector('.manual-order-file-link'),outline=cell=>getComputedStyle(cell,'::before');
        const actual={text:getComputedStyle(name).color,font:getComputedStyle(name).fontSize,weight:getComputedStyle(name).fontWeight,
          tint:getComputedStyle(middle).backgroundImage,top:outline(middle).borderTopWidth,bottom:outline(middle).borderBottomWidth,
          color:outline(middle).borderTopColor,start:outline(active.cells[0]).borderInlineStartWidth,
          end:outline(last).borderInlineEndWidth,middle:outline(middle).borderInlineEndWidth};
        const height=active.getBoundingClientRect().height;
        const hit=view.grid.viewport.hit(0,row(1).getBoundingClientRect().top+1)?.row.path;
        const list=active.querySelector('.manual-order-list-viewport');
        const wholeLine=list.clientHeight+1>=parseFloat(getComputedStyle(list.firstElementChild).lineHeight);
        const handle=active.querySelector('.manual-order-handle');
        handle.click();
        const selected=active.getAttribute('aria-selected')==='true'&&getComputedStyle(middle).backgroundImage!=='none';
        active.classList.add('drop-above','manual-order-move-pending');
        const status=outline(active.cells[0]).boxShadow;
        active.classList.remove('drop-above','manual-order-move-pending');
        const drag=new DataTransfer();
        handle.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:drag}));
        const preview=document.querySelector('.manual-order-row-drag-preview tr');
        const cleanPreview=preview&&!preview.classList.contains('manual-order-highlighted-row')&&!preview.style.getPropertyValue('--manual-order-row-presentation-height');
        handle.dispatchEvent(new DragEvent('dragend',{bubbles:true,cancelable:true,dataTransfer:drag}));
        await view.grid.editCell(noteId(0),'note.text');
        const editor=root().querySelector('.manual-order-editor-input');
        editor.value='draft';
        set('text-size','80%');set('outline-width','0px');set('font-weight','100');
        await frames();
        const editorKept=editor.isConnected&&document.activeElement===editor&&editor.value==='draft';
        const minimum={height:active.getBoundingClientRect().height,outline:outline(middle).borderTopWidth,
          font:getComputedStyle(name).fontSize,weight:getComputedStyle(name).fontWeight};
        const result={defaults,anchorDelta:anchorAfter-anchorBefore,actual,height,hit,wholeLine,selected,status,cleanPreview,editorKept,minimum,
          writes,saves:saves-before,rebuilt:events.some(event=>event.result==='rebuilt'),sameTable:table===root().querySelector('table')};
        key(editor,'Escape');
        return result;
      }finally{
        for(const name of Object.keys(settings))css.removeProperty('--nosygrid-active-note-'+name);
        for(const name of ['--font-ui-small','--text-normal','--interactive-accent','--background-modifier-border'])css.removeProperty(name);
      }
    });
    assert.deepEqual(result.defaults,{color:'rgb(22, 33, 44)',weight:'600',outline:'rgb(10, 30, 50)'});
    assert.ok(Math.abs(result.anchorDelta)<=1,JSON.stringify(result));
    assert.deepEqual(result.actual,{text:'rgb(16, 96, 176)',font:'24px',weight:'900',tint:'linear-gradient(rgba(18, 52, 86, 0.5), rgba(18, 52, 86, 0.5))',
      top:'6px',bottom:'6px',color:'rgb(238, 34, 204)',start:'6px',end:'6px',middle:'0px'});
    assert.ok(result.height>48,JSON.stringify(result));
    assert.equal(result.hit,'Note 00001.md');
    assert.ok(result.wholeLine&&result.selected&&result.cleanPreview&&result.editorKept&&result.sameTable,JSON.stringify(result));
    assert.match(result.status,/0px 3px.*inset.*3px 0px.*inset/);
    assert.deepEqual(result.minimum,{height:48,outline:'0px',font:'12.8px',weight:'100'});
    assert.deepEqual([result.writes,result.saves,result.rebuilt],[0,0,false]);
  });

  await t.test('off-screen row selection, spacer drops, rename, delete and undo use full ordering',async()=>{
    const result=await page.evaluate(async()=>{
      openGrid(300);
      const grip=index=>cell(index,'file.name').closest('tr').querySelector('.manual-order-handle');
      grip(0).click();
      await scroll(48*95);
      grip(100).dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}));
      const data=new DataTransfer();
      grip(100).dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:data,clientX:40,clientY:100}));
      const payload=JSON.parse(data.getData('application/x-manual-order-bases-rows'));
      const links=clip(grip(100),'copy').split('\n');
      const preview=document.querySelectorAll('.manual-order-row-drag-preview tr').length;
      root().scrollTop=48*220;
      const y=root().getBoundingClientRect().top+130;
      const gap=document.elementFromPoint(150,y)?.closest('.manual-order-row-gap');
      const hit=view.grid.viewport.hit(0,y);
      if(gap)gap.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data,clientX:150,clientY:y}));
      for(let attempt=0;view.grid.rowDropPending&&attempt<60;attempt++)await frames();
      const order=view.grid.displayedRowPaths();
      const sourceStart=order.indexOf(noteId(0)),destination=order.indexOf(hit.row.path);
      const nextToTarget=hit.below?sourceStart===destination+1:sourceStart+100===destination-1;
      await view.source.operations.undoEdit();
      const undo=view.grid.displayedRowPaths()[0]===noteId(0);
      const renamed='Renamed.md',from=noteId(240),record=records.get(from);
      records.delete(from);Object.assign(record.file,{path:renamed,name:renamed,basename:'Renamed'});records.set(renamed,record);
      view.renameRow(from,renamed);show(entries);
      const renamedInPlace=view.grid.displayedRowPaths()[240]===from&&view.grid.revealCell(from,'file.name')?.textContent==='Renamed';
      records.delete(renamed);view.deleteRow(renamed);show(entries.filter(entry=>entry.file.path!==renamed));
      const remains=view.grid.displayedRowPaths().length;
      return {payload:payload.length,first:payload[0],last:payload.at(-1),links:links.length,preview,spacer:!!gap,nextToTarget,undo,renamedInPlace,remains,writes};
    });
    assert.deepEqual(result,{payload:101,first:'Note 00000.md',last:'Note 00100.md',links:101,preview:6,spacer:true,nextToTarget:true,undo:true,renamedInPlace:true,remains:299,writes:0});
  });

  await t.test('all three order modes move and undo across the viewport',async()=>{
    const results=await page.evaluate(async()=>{
      const outcomes=[];
      for(const mode of ['note','view','sequence']){
        openGrid(300);
        options.orderStorage=mode;
        view.onDataUpdated();
        const table=root().querySelector('table'),before=saves;
        await view.grid.move(noteId(240),noteId(2),false,0);
        const moved=view.grid.displayedRowPaths()[2]===noteId(240);
        const movedWrites=writes,movedSaves=saves-before;
        const stable=root().querySelector('table')===table;
        await view.source.operations.undo();
        outcomes.push({mode,moved,movedSaves,movedWrites,stable,restored:view.grid.displayedRowPaths()[240]===noteId(240)});
      }
      return outcomes;
    });
    for(const result of results){
      assert.equal(result.moved,true);
      assert.equal(result.stable,true);
      assert.equal(result.restored,true);
      assert.equal(result.movedWrites,result.mode==='note'?1:0);
      assert.equal(result.movedSaves,result.mode==='note'?0:1);
    }
  });
});
