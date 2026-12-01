import {access} from 'node:fs/promises';
import path from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';

const sizes=[250,1000,2665,5000];
const trials=5;
const paths=[...process.argv.slice(2),'src/main.ts'];
const candidates=[process.env.OBSIDIAN_TEST_BROWSER,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe'].filter(Boolean);
let executablePath;
for(const candidate of candidates)try{await access(candidate);executablePath=candidate;break;}catch{/* Try the next browser. */}
if(!executablePath)throw new Error('Set OBSIDIAN_TEST_BROWSER to a Chromium executable.');
const buildOptions={bundle:true,platform:'browser',format:'iife',write:false};
const [domShim,...bundles]=await Promise.all([
  build({...buildOptions,stdin:{contents:"import {installGridDOM} from './tests/grid-dom.mjs'; installGridDOM(window);",resolveDir:process.cwd()}}),
  ...paths.map(entry=>build({...buildOptions,entryPoints:[entry],globalName:'BenchmarkPlugin',
    alias:{obsidian:path.resolve('tests/obsidian-mock.mjs')}}
  ))
]);

async function trial({count,profile=false}) {
  const {default:Plugin,ManualOrderView}=globalThis.BenchmarkPlugin;
  const assert=(condition,message)=>{if(!condition)throw new Error(message);};
  const host=document.body.appendChild(document.createElement('main'));
  const entries=Array.from({length:count},(_,index)=>{
    const basename='Note '+String(index).padStart(5,'0');
    const file={path:basename+'.md',name:basename+'.md',basename,extension:'md'};
    return {file,getValue:()=>null};
  });
  const files=new Map(entries.map(({file})=>[file.path,file]));
  globalThis.testApp={
    vault:{getFileByPath:file=>files.get(file),getMarkdownFiles:()=>[...files.values()]},
    metadataCache:{getFileCache:()=>({frontmatter:{}})},renderContext:{},workspace:{}
  };
  globalThis.notices=[];
  const plugin=new Plugin();
  const view=new ManualOrderView({app:globalThis.testApp},host,plugin);
  const settings={orderStorage:'sequence'};
  let writes=0,refreshes=0;
  const refresh=view.grid.onDataUpdated.bind(view.grid);
  view.grid.onDataUpdated=()=>{refreshes++;return refresh();};
  view.config={
    get:key=>settings[key],
    set:(key,value)=>{writes++;settings[key]=structuredClone(value);},
    getOrder:()=>['file.name'],getDisplayName:()=> 'Filename'
  };
  view.data={data:entries,groupedData:[{entries,hasKey:()=>false}]};
  const first=entries[0].file.path,last=entries.at(-1).file.path;
  const samples=[];
  if(profile)globalThis.__nosyGridPerf=sample=>samples.push(sample);
  try {
    let start=performance.now();
    view.onDataUpdated();
    void host.offsetHeight;
    const open=performance.now()-start;
    const table=()=>host.querySelector('table[role=grid]');
    const rows=()=>[...table().tBodies[0].querySelectorAll('tr[data-row-path]')];
    const order=()=>view.grid.displayedRowPaths?.()??view.grid.visibleRowPaths();
    assert(order().length===count,'Incorrect logical row count');
    const originalTable=table(),originalRows=new Set(rows());
    const beforeWrites=writes,beforeRefreshes=refreshes;
    start=performance.now();
    await view.grid.move(last,first,false,0);
    void host.offsetHeight;
    const move=performance.now()-start,reorderRefreshes=refreshes-beforeRefreshes,reorderWrites=writes-beforeWrites;
    const replaced=table()!==originalTable;
    const reordered=rows();
    assert(order()[0]===last,'Move to first failed');
    const preserved=reordered.filter(row=>originalRows.has(row)).length;
    const beforeNoopWrites=writes;
    start=performance.now();
    view.onDataUpdated();
    void host.offsetHeight;
    const noop=performance.now()-start;
    assert(writes===beforeNoopWrites,'No-op refresh wrote configuration');
    assert(rows().every((row,index)=>row===reordered[index]),'No-op refresh replaced rows');
    start=performance.now();
    await view.grid.move(last,entries.at(-2).file.path,true,0);
    void host.offsetHeight;
    const moveDown=performance.now()-start;
    assert(order().at(-1)===last,'Move to last failed');
    const beforeBurst=refreshes;
    plugin.refresh();plugin.refresh();plugin.refresh();view.onDataUpdated();
    await Promise.resolve();
    return {open,move,moveDown,noop,reorderRefreshes,reorderWrites,replaced,preserved,
      burstRefreshes:refreshes-beforeBurst,mounted:rows().length,nodes:host.getElementsByTagName('*').length,samples};
  } finally {
    delete globalThis.__nosyGridPerf;
    view.unload();
    host.remove();
  }
}

const median=values=>Math.round([...values].sort((a,b)=>a-b)[Math.floor(values.length/2)]*100)/100;
const browser=await chromium.launch({executablePath,headless:true});
try {
  const pages=[];
  for(const bundle of bundles){
    const page=await browser.newPage({viewport:{width:1200,height:800}});
    await page.setContent('<style>body{margin:0}main{height:800px;overflow:auto}</style>');
    await page.addStyleTag({path:'styles.css'});
    await page.addScriptTag({content:domShim.outputFiles[0].text});
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    await page.evaluate(trial,{count:sizes[0]});
    pages.push(page);
  }
  for(const count of sizes){
    const runs=pages.map(()=>[]);
    for(let repetition=0;repetition<trials;repetition++){
      // Alternate before/after order to reduce systematic warm-up effects.
      for(let offset=0;offset<pages.length;offset++){
        const index=(repetition+offset)%pages.length;
        runs[index].push(await pages[index].evaluate(trial,{count}));
      }
    }
    console.table(runs.map((run,index)=>{
      const {samples,...counters}=run[0];
      return {bundle:path.basename(paths[index]),rows:count,...counters,
        ...Object.fromEntries(['open','move','moveDown','noop'].map(key=>[key,median(run.map(result=>result[key]))]))};
    }));
  }
  const {samples}=await pages.at(-1).evaluate(trial,{count:2665,profile:true});
  console.table(samples.map(sample=>Object.fromEntries(Object.entries(sample).map(([key,value])=>[
    key,typeof value==='number'?Math.round(value*100)/100:value
  ]))));
} finally {await browser.close();}
