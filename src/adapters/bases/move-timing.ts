export interface MoveTiming {
  rows:number;
  preparationMs:number;
  preparationReadMs:number;
  preparationFiles:number;
  preflightMs:number;
  preflightFiles:number;
  writeMs:number;
  orderSaveMs:number;
  pendingRenderMs:number;
  reconciliationMs:number;
  feedbackFrameMs:number|null;
  firstFrameMs:number|null;
  committedMs:number|null;
  visual:'pending-row'|'pending-target'|'committed'|null;
  outcome:'committed'|'cancelled'|'failed';
}

export function timeGroupMove(rows:number,view:Window|null){
  if(!view)return;
  const report=(view as Window & {__nosyGridMovePerf?:(sample:MoveTiming)=>void}).__nosyGridMovePerf;
  if(typeof report!=='function')return;
  const clock=view.performance,start=clock.now();
  const elapsed=()=>clock.now()-start;
  const sample:MoveTiming={rows,preparationMs:0,preparationReadMs:0,preparationFiles:0,preflightMs:0,preflightFiles:0,
    writeMs:0,orderSaveMs:0,pendingRenderMs:0,reconciliationMs:0,feedbackFrameMs:null,firstFrameMs:null,committedMs:null,visual:null,outcome:'cancelled'};
  let frames=0,done=false,destinationScheduled=false;
  const emit=()=>{if(done&&!frames)report(sample);};
  return {
    sample,
    elapsed,
    visual(kind:NonNullable<MoveTiming['visual']>,visible?:()=>boolean){
      const feedback=!sample.visual,arrival=kind!=='pending-target'&&!destinationScheduled;
      if(!feedback&&!arrival)return;
      if(feedback)sample.visual=kind;
      destinationScheduled||=arrival;
      const paint=()=>{
        const time=elapsed();
        if(feedback)sample.feedbackFrameMs=time;
        if(arrival&&(!visible||visible()))sample.firstFrameMs=time;
      };
      if(view.requestAnimationFrame&&view.document.visibilityState!=='hidden'){
        frames++;
        view.requestAnimationFrame(()=>{frames--;paint();emit();});
      }else paint();
    },
    finish(){done=true;emit();}
  };
}
export type MoveTrace=NonNullable<ReturnType<typeof timeGroupMove>>;
