// Set window.__nosyGridPerf in the owning window's developer console to opt in.
export interface GridTiming {
  snapshotMs: number;
  layoutMs: number;
  patchMs: number;
  rebuildMs: number;
  totalMs: number;
  result: 'skipped'|'unchanged'|'patched'|'rebuilt'|'viewport';
  rows: number;
  logicalRows: number;
  nodes: number;
  rowMoves: number;
  cellReplacements: number;
  mounts: number;
  unmounts: number;
}

export function gridPerformance(view:Window|null) {
  if(!view)return;
  const callback=(view as Window & {
    __nosyGridPerf?: (sample: GridTiming) => void;
  }).__nosyGridPerf;
  if(typeof callback!=='function')return;
  const clock=view.performance,start=clock.now();
  const sample:GridTiming={snapshotMs:0,layoutMs:0,patchMs:0,rebuildMs:0,totalMs:0,result:'skipped',rows:0,logicalRows:0,nodes:0,rowMoves:0,cellReplacements:0,mounts:0,unmounts:0};
  return {sample,elapsed:()=>clock.now()-start,report:()=>callback(sample)};
}

export type GridTrace=NonNullable<ReturnType<typeof gridPerformance>>;
