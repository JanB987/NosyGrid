// Set globalThis.__nosyGridPerf to a callback in the developer console to opt in.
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

export function newGridTiming():GridTiming {
  return {snapshotMs:0,layoutMs:0,patchMs:0,rebuildMs:0,totalMs:0,result:'skipped',rows:0,logicalRows:0,nodes:0,rowMoves:0,cellReplacements:0,mounts:0,unmounts:0};
}

export function gridPerformance() {
  const callback=(globalThis as typeof globalThis & {
    __nosyGridPerf?: (sample: GridTiming) => void;
  }).__nosyGridPerf;
  return typeof callback==='function'?callback:undefined;
}
