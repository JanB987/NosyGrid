import type {CellAddress,GridAction,GridCell,GridColumn,GridSnapshot,GridSource,GridValue,ResultScope} from '../../src/grid/contracts';
import {sameValue} from '../../src/grid/values';

export class InboxSource implements GridSource {
  readonly records=new Map<string,Map<string,GridValue>>();
  readonly listeners=new Set<()=>void>();
  readonly columns:GridColumn[]=[
    {id:'subject',label:'Subject',type:'text'},
    {id:'account',label:'Account',type:'text',readOnlyReason:'Assigned by the mailbox'},
    {id:'receivedAt',label:'Received',type:'datetime',readOnlyReason:'Recorded on receipt'},
    {id:'unread',label:'Unread',type:'checkbox'},
    {id:'size',label:'Bytes',type:'number'},
    {id:'labels',label:'Labels',type:'list'},
    {id:'sender',label:'Sender',type:'yaml',readOnlyReason:'Envelope metadata'}
  ];
  scope:ResultScope={kind:'complete'};
  revision=0;
  writes=0;
  constructor(){
    this.records.set('msg:7',new Map<string,GridValue>(Object.entries({subject:'Design review',account:'Studio',receivedAt:new Date('2026-11-27T10:15Z'),unread:true,size:720,labels:[],sender:{name:'Carla'}})));
    this.records.set('msg:#8',new Map<string,GridValue>(Object.entries({subject:'November invoice',account:'Accounts',receivedAt:new Date('2026-11-27T11:20Z'),unread:false,size:1200,labels:['finance'],sender:{name:'Jules'}})));
  }
  snapshot():GridSnapshot{
    return {datasetId:'inbox-demo',revision:this.revision,scope:this.scope,columns:this.columns,rows:[...this.records.keys()].map(id=>({id,label:id}))};
  }
  subscribe(listener:()=>void){this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};}
  publish(){this.revision++;for(const listener of this.listeners)listener();}
  value(id:string,column:string):GridCell{
    const record=this.records.get(id);
    return record?.has(column)?{exists:true,value:record.get(column)!}:{exists:false,value:undefined};
  }
  can(action:GridAction,id?:string,column?:string){
    if(action!=='edit'&&action!=='paste')return false;
    if(action==='paste'&&column!==undefined&&column!=='subject')return false;
    if(id&&(!this.records.has(id)||(id==='msg:#8'&&column==='size')))return false;
    return !column||this.columns.some(item=>item.id===column&&!item.readOnlyReason);
  }
  beginEdit(id:string,column:string){
    if(!this.can('edit',id,column))throw new Error('Read-only cell.');
    const before=this.value(id,column);
    return Promise.resolve({before,type:this.columns.find(item=>item.id===column)!.type,save:(next:GridCell)=>{
      if(!sameValue(this.value(id,column),before))throw new Error('The record changed.');
      if(!this.can('edit',id,column))throw new Error('Read-only cell.');
      const record=this.records.get(id)!;
      if(next.exists)record.set(column,structuredClone(next.value));else record.delete(column);
      this.writes++;this.publish();return Promise.resolve();
    }});
  }
  paste(range:CellAddress[][],values:string[][]){
    const changes=range.flatMap((row,r)=>row.map(({rowId,columnId},c)=>{
      if(columnId!=='subject'||!this.can('paste',rowId,columnId))throw new Error('Paste is supported for subjects only.');
      return {id:rowId,value:values[r][c]};
    }));
    for(const change of changes)this.records.get(change.id)!.set('subject',change.value);
    this.writes+=changes.length;this.publish();return Promise.resolve();
  }
}
