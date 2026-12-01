import {access} from 'node:fs/promises';
import path from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';

const paths=[process.argv[2]??'test-build/step2/main.js','src/main.ts'];
const candidates=[process.env.OBSIDIAN_TEST_BROWSER,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe'].filter(Boolean);
let executablePath;
for(const candidate of candidates)try{await access(candidate);executablePath=candidate;break;}catch{/* Try the next browser. */}
if(!executablePath)throw new Error('Set OBSIDIAN_TEST_BROWSER to a Chromium executable.');
const options={bundle:true,platform:'browser',format:'iife',write:false};
const [shim,...bundles]=await Promise.all([
  build({...options,stdin:{contents:"import {installGridDOM} from './tests/grid-dom.mjs'; installGridDOM(window);",resolveDir:process.cwd()}}),
  ...paths.map(entry=>build({...options,entryPoints:[entry],globalName:'BenchmarkPlugin',
    alias:{obsidian:path.resolve('tests/obsidian-mock.mjs')}}))
]);

async function trial({count,native,mode='sequence'}){
  const {default:Plugin,ManualOrderView}=globalThis.BenchmarkPlugin;
  const host=document.body.appendChild(document.createElement('main'));
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
  const settings={orderStorage:mode,manualGroups:native?[{property:'note.stage'}]:
    [{property:'note.team',layout:'vertical'},{property:'note.stage'}],manualNativeGroupLayout:'vertical'};
  const id=index=>'Note '+String(index).padStart(5,'0')+'.md';
  const records=new Map(Array.from({length:2665},(_,index)=>{
    const path=id(index),file={path,name:path,basename:path.slice(0,-3),extension:'md'},fm={
      team:['A','B','C'][index%3],stage:['Ready','Waiting'][Math.floor(index/3)%2],priority:index
    };
    return [path,{file,fm,cached:{...fm}}];
  }));
  const entries=[...records.values()].map(({file})=>({file,getValue:()=>null}));
  const sourceIds=Array.from({length:count},(_,index)=>id(index*6));
  let reads=0,writes=0,sequenceWrites=0,committedAt,queryAt,timer;
  globalThis.notices=[];
  const app={
    vault:{getFileByPath:file=>records.get(file)?.file,getMarkdownFiles:()=>[...records.values()].map(({file})=>file),
      read:async file=>{
        reads++;await wait(12);
        return '---\n'+JSON.stringify(records.get(file.path).fm)+'\n---\nBody';
      }},
    metadataCache:{getFileCache:file=>({frontmatter:records.get(file.path).cached})},
    fileManager:{processFrontMatter:async(file,edit)=>{
      await wait(45);const record=records.get(file.path),next={...record.fm};edit(next);record.fm=next;writes++;
      clearTimeout(timer);
      timer=setTimeout(()=>{
        for(const row of records.values())row.cached={...row.fm};
        queryAt=performance.now();publish();
      },70);
    }},
    renderContext:{},workspace:{openLinkText:async()=>{}}
  };
  class Key{
    static type='string';
    constructor(label){this.label=label;}
    toString(){return this.label;}
    renderTo(el){el.setText(this.label);}
  }
  globalThis.testApp=app;
  const plugin=new Plugin(),view=new ManualOrderView({app},host,plugin);
  const traces=[],refreshes=[];
  globalThis.__nosyGridMovePerf=sample=>traces.push(sample);
  globalThis.__nosyGridPerf=sample=>refreshes.push(sample);
  let moving=false;
  function publish(){
    const groupedData=native?['A','B','C'].map(label=>({
      key:new Key(label),entries:entries.filter(({file})=>records.get(file.path).cached.team===label),hasKey:()=>true
    })):[{entries,hasKey:()=>false}];
    view.data={data:entries,groupedData};
    view.onDataUpdated();
  }
  view.config={get:key=>settings[key],set:(key,value)=>{
    settings[key]=structuredClone(value);
    if(moving&&key==='manualFileSequences'){committedAt??=performance.now();sequenceWrites++;}
  },getOrder:()=>['file.name'],getDisplayName:()=> 'Filename'};
  try{
    if(native)view.config.groupBy={property:'note.team'};
    publish();await nextFrame();
    const target=view.grid.groupTargets.find(group=>group.rows.some(row=>row.path===id(1)));
    const unrelated=view.grid.groupTargets.find(group=>group.rows.some(row=>row.path===id(2)));
    const section=key=>[...host.querySelectorAll('[data-group-key]')].find(el=>el.dataset.groupKey===key);
    const targetTable=section(target.key).querySelector('table'),otherTable=section(unrelated.key).querySelector('table');
    refreshes.length=0;moving=true;
    const start=performance.now();
    const move=view.grid.moveRowsToGroup(sourceIds,target,{path:id(1),below:false});
    let visualAt,screen;
    for(let i=0;i<180;i++){
      await nextFrame();
      screen=[...section(target.key).querySelectorAll('tr[data-row-path]')].map(row=>row.dataset.rowPath);
      if(screen[0]===sourceIds[0]&&screen[sourceIds.length]===id(1)){visualAt=performance.now();break;}
    }
    await move;
    if(writes!==count||!committedAt||!visualAt)
      throw new Error('Move did not commit or reach the exact position: '+JSON.stringify({writes,visualAt,sequenceWrites,screen,notices}));
    while(!queryAt)await nextFrame();
    await nextFrame();
    const order=view.grid.groupTargets.find(group=>group.key===target.key).rows.map(row=>row.path);
    if(order.slice(0,count).join()!==sourceIds.join()||order[count]!==id(1))throw new Error('The saved position changed after the Bases result.');
    return {readCalls:reads,noteWrites:writes,sequenceWrites,firstFrameMs:visualAt-start,commitMs:committedAt-start,
      coreQueryMs:queryAt-start,stableTables:section(target.key).querySelector('table')===targetTable&&section(unrelated.key).querySelector('table')===otherTable,
      rebuilds:refreshes.filter(sample=>sample.result==='rebuilt').length,traces};
  }finally{
    clearTimeout(timer);
    view.unload();host.remove();delete globalThis.__nosyGridMovePerf;delete globalThis.__nosyGridPerf;
  }
}

const median=values=>Math.round([...values].sort((a,b)=>a-b)[Math.floor(values.length/2)]*10)/10;
const browser=await chromium.launch({executablePath,headless:true});
try{
  const pages=[];
  for(const bundle of bundles){
    const page=await browser.newPage({viewport:{width:1480,height:800}});
    await page.setContent('<style>body{margin:0;font:14px/20px Arial}main{height:760px}</style>');
    await page.addStyleTag({path:'styles.css'});
    await page.addScriptTag({content:shim.outputFiles[0].text});
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    pages.push(page);
  }
  for(const native of [false,true])for(const count of [1,4]){
    const runs=pages.map(()=>[]);
    for(let repeat=0;repeat<5;repeat++)for(let offset=0;offset<pages.length;offset++){
      const index=(repeat+offset)%pages.length;
      runs[index].push(await pages[index].evaluate(trial,{count,native}));
    }
    console.table(runs.map((run,index)=>{
      const {traces,...sample}=run[0];
      return {bundle:path.basename(paths[index]),layout:native?'Native board':'NosyGrid board',moved:count,...sample,
        ...Object.fromEntries(['firstFrameMs','commitMs','coreQueryMs'].map(key=>[key,median(run.map(result=>result[key]))]))};
    }));
    console.table(runs[1].flatMap(result=>result.traces).slice(0,1).map(sample=>Object.fromEntries(Object.entries(sample)
      .map(([key,value])=>[key,typeof value==='number'?Math.round(value*10)/10:value]))));
  }
}finally{await browser.close();}
