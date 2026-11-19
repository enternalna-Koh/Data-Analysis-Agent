import {resolve} from 'node:path';
import {nativeSessionHeader,observedSessionHeader} from '../../integrations/native-agent-identity.mjs';

export const analysisTurnKey='notebookAnalysisTurn';
const validTime=value=>Number.isSafeInteger(value)&&value>=0;
const human=message=>message?.source?.kind==='user'&&typeof message.id==='string'&&typeof message.source.rpcId==='string'&&message.source.rpcId.length>0;

/** Pure public projection over durable host events. No prompt content or model timestamps. */
export function createAnalysisTurnProjection(z){
  const entry=z.object({messageId:z.string(),rpcId:z.string(),acceptedAt:z.number().int().nonnegative(),acceptedSeq:z.number().int().nonnegative()});
  const current=z.object({turn:z.number().int().positive(),startSeq:z.number().int().nonnegative(),turnStartedAt:z.number().int().nonnegative(),messageId:z.string().nullable(),rpcId:z.string().nullable(),acceptedAt:z.number().int().nonnegative().nullable(),acceptedSeq:z.number().int().nonnegative().nullable(),endedAt:z.number().int().nonnegative().nullable(),outcome:z.enum(['completed','stopped']).nullable()}).nullable();
  return {
    key:analysisTurnKey,stateVersion:2,
    stateSchema:z.object({inheritedEventCount:z.number().int().nonnegative(),pending:z.object({'next-turn':z.array(z.string()),'next-step':z.array(z.string())}),accepted:z.record(z.string(),entry),activeTurn:z.object({turn:z.number().int().positive(),startSeq:z.number().int().nonnegative(),turnStartedAt:z.number().int().nonnegative()}).nullable(),current}),
    init:(_header,inheritedEventCount)=>({inheritedEventCount,pending:{'next-turn':[],'next-step':[]},accepted:{},activeTurn:null,current:null}),
    apply(state,event){
      if(event.seq<state.inheritedEventCount||!validTime(event.time))return state;
      if(event.type==='agent/inbox/spliced'){
        const {target,start,removedCount=0,inserted=[],outcome}=event.data;
        if(!['next-turn','next-step'].includes(target))return state;
        const ids=state.pending[target],removed=ids.slice(start,start+removedCount),accepted={...state.accepted};
        if(outcome==='canceled')for(const id of removed)delete accepted[id];
        for(const message of inserted)if(human(message)&&!accepted[message.id])accepted[message.id]={messageId:message.id,rpcId:message.source.rpcId,acceptedAt:event.time,acceptedSeq:event.seq};
        return {...state,accepted,pending:{...state.pending,[target]:ids.toSpliced(start,removedCount,...inserted.map(m=>m.id))}};
      }
      // A resumed or autonomous continuation can open a native turn without a
      // new human question. Retain the original logical round until a real new
      // user message is admitted; native turn/start alone is not a new analysis.
      if(event.type==='turn/start')return {...state,activeTurn:{turn:event.data.turn,startSeq:event.seq,turnStartedAt:event.time},current:state.current?{...state.current,endedAt:null,outcome:null}:null};
      if(event.type==='user/message'&&state.activeTurn&&event.data?.source?.kind==='user'&&typeof event.data.id==='string'){
        const admitted=state.accepted[event.data.id],accepted={...state.accepted};delete accepted[event.data.id];
        // A later steering message belongs to the same turn; it must not reset
        // the original user wait or borrow a future queued message's timestamp.
        if(state.current?.turn===state.activeTurn.turn&&state.current.messageId)return {...state,accepted};
        const exact=admitted&&human(event.data)&&admitted.rpcId===event.data.source.rpcId&&admitted.acceptedAt<=event.time;
        return {...state,accepted,current:{...state.activeTurn,messageId:event.data.id,rpcId:event.data.source.rpcId??null,acceptedAt:exact?admitted.acceptedAt:null,acceptedSeq:exact?admitted.acceptedSeq:null,endedAt:null,outcome:null}};
      }
      if(event.type==='turn/end'&&state.current&&state.activeTurn?.turn===event.data.turn)return {...state,current:{...state.current,endedAt:event.time,outcome:(event.data.reason?.kind??event.data.reason)==='completed'?'completed':'stopped'}};
      return state;
    },
    wire:{viewSchema:current,view:state=>state.current},
  };
}

/** Only the host reads this callback; tool arguments cannot supply turn identity. */
export function createAnalysisTurnResolver({sessions,sessionProjections,sessionQuery,agents},sessionOwner){
  return async(project,sessionId,signal)=>{
    signal?.throwIfAborted();
    const owner=await sessionOwner(project,sessionId,signal);
    const live=sessions.get(owner);let header=live?nativeSessionHeader(live,sessionProjections):null,current,lease;
    try{
      if(live)current=sessionProjections.stateOf(live,analysisTurnKey)?.current;
      else{
        lease=await sessionQuery.observeSession(owner,{signal,projectionMode:'all'});
        header=observedSessionHeader(lease);current=lease.projections?.values?.[analysisTurnKey];
      }
      if(header?.id!==owner||header.origin==='subagent'||header.agentPreset!=='data-analyst'||typeof header.cwd!=='string'||resolve(header.cwd).toLowerCase()!==resolve(project.workspace).toLowerCase())return null;
      if(!current||!Number.isInteger(current.turn)||!validTime(current.turnStartedAt))return null;
      // An unclosed durable turn after a crash is not proof of live work.
      // Only this already-validated owner can supply an active registry state.
      const agent=agents?.get?.(owner),active=agent?.session?.header?.id===owner&&agent.status==='running';
      const ended=validTime(current.endedAt)&&['completed','stopped'].includes(current.outcome);
      const state=active&&current.endedAt===null?'processing':ended?'ended':'unknown';
      return {ownerSessionId:owner,turn:current.turn,startSeq:current.startSeq,turnKey:`${owner}:${current.startSeq}`,messageId:current.messageId,rpcId:current.rpcId,acceptedAt:current.acceptedAt,acceptedSeq:current.acceptedSeq,turnStartedAt:current.turnStartedAt,source:current.acceptedAt!==null?'native-user-inbox-event':'processing-only',state,endedAt:ended?current.endedAt:null,outcome:ended?current.outcome:null,observedAt:Date.now()};
    }finally{lease?.[Symbol.dispose]();}
  };
}
