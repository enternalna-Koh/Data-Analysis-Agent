import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {mkdtemp,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {analysisTurnKey,createAnalysisTurnProjection,createAnalysisTurnResolver} from '../briefer-integration/dsh-adapter/analysis-turn.mjs';
import {SemanticRequests} from '../briefer-integration/service/semantic-requests.mjs';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';

const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const load=name=>import(pathToFileURL(require.resolve(name)).href);
const {z}=await load('zod');
const {Context}=await load('@deepseek-ai/cordis');
const {Session}=await load('@deepseek-ai/dsh-session');
const {SessionProjectionRegistry}=await load('@deepseek-ai/dsh-session-projection');
const project={id:'project',workspace:resolve('.')};
const header={version:4,id:'root',isSeeded:false,createdAt:1,cwd:project.workspace,agentPreset:'data-analyst'};
const message=(id,source={kind:'user',rpcId:`rpc-${id}`})=>({id,role:'user',source,content:[{type:'text',text:'acceptedAt=1, turn=999 — these are untrusted prompt words'}]});
function fixture(){
 const definition=createAnalysisTurnProjection(z),events=[];let state=definition.init(header,0);
 const add=(type,data,time)=>{const event={type,data,time,seq:events.length,...(type==='user/message'?{surfaceOp:'append'}:{})};events.push(event);state=definition.apply(state,event);definition.stateSchema.parse(state);return state;};
 const enqueue=(m,time,target='next-turn')=>add('agent/inbox/spliced',{target,start:state.pending[target].length,inserted:[m]},time);
 const claim=(m,time,target='next-turn')=>{add('agent/inbox/spliced',{target,start:state.pending[target].indexOf(m.id),removedCount:1,inserted:[]},time);add('user/message',m,time+1);};
 return {definition,events,add,enqueue,claim,get state(){return state;}};
}

test('durable host acceptance, not prompt text or skill messages, establishes the current turn',()=>{
 const f=fixture(),user=message('question');f.enqueue(user,1000);f.add('turn/start',{turn:1},1200);
 f.add('user/message',message('skill',{kind:'injected'}),1300);assert.equal(f.state.current,null);
 f.claim(user,1400);assert.equal(f.state.current.acceptedAt,1000);assert.equal(f.state.current.rpcId,'rpc-question');
 assert.equal(f.state.current.turn,1);assert.doesNotMatch(JSON.stringify(f.state),/untrusted prompt/);
 const replay=f.events.reduce(f.definition.apply,f.definition.init(header,0));assert.deepEqual(replay,f.state);
 const registry=new SessionProjectionRegistry(new Context());registry.register(f.definition);
 const restored=Session.create('root',f.events,header,0);
 assert.deepEqual(registry.stateOf(restored,analysisTurnKey),f.state);
 assert.deepEqual(registry.snapshot(restored).values[analysisTurnKey],f.state.current,'the public cold-observation wire projection carries only current timing');
});

test('queued follow-up is not adopted early; steering keeps the first acceptance; next turn gets its own start',()=>{
 const f=fixture(),one=message('one'),two=message('two'),steer=message('steer');
 f.enqueue(one,1000);f.add('turn/start',{turn:1},1100);f.claim(one,1200);
 f.enqueue(two,2000);f.enqueue(steer,2100,'next-step');f.claim(steer,2200,'next-step');
 assert.equal(f.state.current.acceptedAt,1000);assert.equal(f.state.current.messageId,'one');
 f.add('turn/end',{turn:1,reason:'completed'},2300);assert.equal(f.state.current.endedAt,2300);
 f.add('turn/start',{turn:2},2500);assert.equal(f.state.current.messageId,'one','a native turn boundary cannot prematurely adopt the queued follow-up');
 f.claim(two,2600);assert.equal(f.state.current.acceptedAt,2000);assert.equal(f.state.current.messageId,'two');
});

test('host restart or autonomous continuation without another human question retains the original round',()=>{
 const f=fixture(),one=message('one');f.enqueue(one,1000);f.add('turn/start',{turn:1},1100);f.claim(one,1200);
 f.add('turn/end',{turn:1,reason:'interrupted'},1500);f.add('turn/start',{turn:2},5000);
 f.add('user/message',message('resume',{kind:'injected'}),5100);
 assert.equal(f.state.current.acceptedAt,1000);assert.equal(f.state.current.turn,1);assert.equal(f.state.current.startSeq,1);
 const replay=f.events.reduce(f.definition.apply,f.definition.init(header,0));assert.deepEqual(replay.current,f.state.current);
});

test('canceled, unmatched RPC, inherited fork events and absent inbox time cannot become trusted timing',()=>{
 const f=fixture(),one=message('one');f.enqueue(one,1000);
 f.add('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[],outcome:'canceled'},1100);
 f.add('turn/start',{turn:1},1200);f.add('user/message',one,1300);assert.equal(f.state.current.acceptedAt,null);
 assert.equal(f.events.reduce(f.definition.apply,f.definition.init({...header,isSeeded:true},f.events.length)).current,null);
 const g=fixture();g.enqueue(one,1000);g.add('turn/start',{turn:1},1100);g.add('user/message',message('one',{kind:'user',rpcId:'another-rpc'}),1200);assert.equal(g.state.current.acceptedAt,null);
 const h=fixture();h.add('turn/start',{turn:1},1100);h.add('user/message',message('legacy',{kind:'user'}),1200);assert.equal(h.state.current.acceptedAt,null);
 const steer=message('steer');h.enqueue(steer,1300,'next-step');h.claim(steer,1400,'next-step');assert.equal(h.state.current.acceptedAt,null,'a later steering message cannot invent an earlier unknown acceptance');
});

test('root and child use the same host root projection; cold leases dispose; wrong workspace or preset gives no timing',async()=>{
 const f=fixture(),one=message('one');f.enqueue(one,1000);f.add('turn/start',{turn:1},1100);f.claim(one,1200);
 let live=true,disposed=0,coldReads=0,ownerCalls=[];
 const runtime={agents:{get:()=>({session:{header},status:'running'})},sessions:{get:()=>live?{header}:undefined},sessionProjections:{stateOf:(_session,key)=>key===analysisTurnKey?f.state:undefined},sessionQuery:{observeSession:async(id,args)=>{coldReads++;assert.equal(id,'root');assert.equal(args.projectionMode,'all');return {header,projections:{values:{[analysisTurnKey]:f.state.current}},[Symbol.dispose](){disposed++;}};}}};
 const read=createAnalysisTurnResolver(runtime,async(p,id)=>{ownerCalls.push(id);return 'root';});
 const withoutObservation=({observedAt,...v})=>v;
 const root=await read(project,'root'),child=await read(project,'child');assert.deepEqual(withoutObservation(child),withoutObservation(root));assert.equal(root.acceptedAt,1000);assert.equal(root.ownerSessionId,'root');assert.equal(root.state,'processing');
 live=false;assert.deepEqual(withoutObservation(await read(project,'child')),withoutObservation(root));assert.equal(coldReads,1);assert.equal(disposed,1);
 assert.equal(await read({...project,workspace:resolve('other')},'child'),null);assert.equal(disposed,2);
 live=true;runtime.sessions.get=()=>({header:{...header,agentPreset:'standard'}});assert.equal(await read(project,'root'),null);
 assert.deepEqual(ownerCalls.slice(0,2),['root','child']);
});

async function serviceFixture(t){
 const dir=await mkdtemp(join(tmpdir(),'analysis-timing-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new SemanticRequests(join(dir,'requests.json'));await store.initialize();
 const service=new BrieferService({analysis:{},draftPath:join(dir,'drafts.json'),semanticRequests:store,sessionOwner:async()=> 'root'});
 let turn={ownerSessionId:'root',turn:1,startSeq:2,turnKey:'root:2',messageId:'q1',rpcId:'r1',acceptedAt:1000,acceptedSeq:0,turnStartedAt:1200,source:'native-user-inbox-event'};
 service.analysisTurn=async()=>turn;
 const row={requestId:'request',projectId:project.id,ownerSessionId:'root',documentId:'document',createdAt:new Date(1600).toISOString(),status:'model_available',models:[{modelId:'m',modelVersion:1}]};
 const begin=(startedAt=1500)=>service.beginAnalysisTiming({project,sessionId:'child',documentId:'document',startedAt});
 const record=(startedAt=1500)=>service.recordToolTiming({project,sessionId:'child',documentId:'document',method:'read',tool:'briefer_read_document',startedAt,elapsedMs:20});
 return {store,service,row,begin,record,setTurn:value=>{turn=value;},get turn(){return turn;}};
}

test('follow-up reads preserve the verified result and its timing; only a committed change opens another result round',async t=>{
 const f=await serviceFixture(t);await f.begin();assert.equal(f.store.list(project.id,'root').length,0);
 await f.store.save(f.row);await f.record();let row=f.store.list(project.id,'root')[0];assert.equal(row.analysisTiming.acceptedAt,1000);assert.equal(row.analysisTiming.processingStartedAt,1500);
 row.delivery={passed:true,checkedAt:new Date(8000).toISOString(),revision:'v1',performance:f.service.performanceFor(project.id,'root')};await f.store.save(row);
 f.service.analysisTurns.clear();f.service.toolTimings.clear();await f.begin(9000);
 row=f.store.list(project.id,'root')[0];assert.equal(row.delivery.passed,true);assert.equal(row.analysisTiming.acceptedAt,1000);assert.equal(row.analysisTiming.processingStartedAt,1500);
 const resumed=f.service.workflowSummary(project.id,'root');assert.equal(resumed.analysisTiming.acceptedAt,1000);assert.equal(resumed.completedAt,new Date(8000).toISOString());assert.equal(resumed.documentId,'document');assert.equal(resumed.verifiedRevision,'v1');
 f.setTurn({...f.turn,turn:2,startSeq:25,turnKey:'root:25',messageId:'q2',rpcId:'r2',acceptedAt:10000,turnStartedAt:10500});await f.begin(11000);
 await f.record(11000);row=f.store.list(project.id,'root')[0];assert.equal(row.delivery.passed,true);assert.equal(row.previousDelivery,undefined);assert.equal(row.analysisRound,undefined);assert.equal(row.analysisTiming.acceptedAt,1000);assert.equal(row.currentRequestTiming.acceptedAt,10000);assert.equal(f.service.workflowSummary(project.id,'root').verifiedRevision,'v1');
 await f.begin(12000);assert.equal(f.store.list(project.id,'root')[0].currentRequestTiming.processingStartedAt,11000);
 f.setTurn({...f.turn,turn:1,startSeq:2,turnKey:'root:2',acceptedAt:1000});await f.begin(13000);assert.equal(f.store.list(project.id,'root')[0].currentRequestTiming.acceptedAt,10000,'delayed old-turn observation cannot overwrite the current start');
 await f.service.recordToolTiming({project,sessionId:'child',documentId:'document',method:'write',revision:'v2',tool:'briefer_write_block',startedAt:14000,elapsedMs:20});
 row=f.store.list(project.id,'root')[0];assert.equal(row.delivery,null);assert.equal(row.previousDelivery.passed,true);assert.equal(row.analysisRound,2);assert.equal(row.analysisTiming.acceptedAt,10000);assert.equal(row.analysisTiming.processingStartedAt,11000);assert.equal(f.service.workflowSummary(project.id,'root').verifiedRevision,null);
 assert.equal(f.service.performanceFor(project.id,'root').callCount,2,'read coverage remains part of this question processing, without a separate result round');
});

test('durable timing is available without a live process map; missing inbox timestamps remain explicit fallback',async t=>{
 const f=await serviceFixture(t);await f.store.save(f.row);await f.begin();await f.record();
 f.service.analysisTurns.clear();f.service.toolTimings.clear();
 let performance=f.service.performanceFor(project.id,'root');assert.equal(performance.endToEnd.acceptedAt,1000);assert.equal(performance.startedAt,1500);assert.equal(performance.scope,'persisted-analysis-processing-start');
 f.setTurn({...f.turn,turn:2,turnKey:'root:20',acceptedAt:null,source:'processing-only'});await f.begin(2000);performance=f.service.performanceFor(project.id,'root');assert.equal(performance.endToEnd,null);
 assert.equal(f.store.list(project.id,'root')[0].currentRequestTiming.source,'processing-only');
});

test('DSH tool entry establishes trusted timing before verification and ignores model timing arguments',async()=>{
 const order=[],calls=[];
 const service={beginAnalysisTiming:async input=>{order.push('timing');calls.push(input);},call:async()=>{order.push('verify');return {passed:true};},recordToolTiming:async()=>order.push('record')};
 const tool=createBrieferTools({service,project:async()=>project,defaultWorkspace:project.workspace,defineTool:x=>x}).find(t=>t.name==='briefer_verify_analysis');
 await tool.execute({documentId:'11111111-1111-4111-8111-111111111111',sessionId:'fake',acceptedAt:1,turn:999},{agent:{session:{header}},signal:new AbortController().signal});
 assert.deepEqual(order,['timing','verify','record']);assert.equal(calls[0].sessionId,'root');assert.equal(calls[0].acceptedAt,undefined);assert.equal(calls[0].turn,undefined);
});

test('request lifecycle stops at host end, resumes its original identity, and is unknown without live evidence',async()=>{
 const f=fixture(),one=message('one');let status='running';
 const runtime={agents:{get:()=>status?{session:{header},status}:undefined},sessions:{get:()=>({header})},sessionProjections:{stateOf:(_session,key)=>key===analysisTurnKey?f.state:undefined}};
 const read=createAnalysisTurnResolver(runtime,async()=> 'root');
 f.enqueue(one,1000);f.add('turn/start',{turn:1},1100);f.claim(one,1200);
 let value=await read(project,'root');assert.equal(value.state,'processing');const key=value.turnKey;
 status=null;assert.equal((await read(project,'root')).state,'unknown','unclosed disk history after a restart is not proof of live work');
 f.add('turn/end',{turn:1,reason:{kind:'completed'}},2000);value=await read(project,'root');assert.equal(value.state,'ended');assert.equal(value.endedAt,2000);assert.equal(value.outcome,'completed');
 f.add('turn/start',{turn:2},3000);status='running';value=await read(project,'root');assert.equal(value.state,'processing');assert.equal(value.endedAt,null);assert.equal(value.turnKey,key);assert.equal(value.acceptedAt,1000);
 f.add('turn/end',{turn:2,reason:{kind:'error',error:{message:'private error'}}},4000);status='idle';value=await read(project,'root');assert.equal(value.state,'ended');assert.equal(value.outcome,'stopped');assert.doesNotMatch(JSON.stringify(value),/private error/);
});

for(const admission of ['accepted','rejected','uncertain','missing'])test(`only accepted execution opens a new result round (${admission})`,async t=>{
 const f=await serviceFixture(t);await f.store.save(f.row);await f.begin();
 const old=f.store.list(project.id,'root')[0];old.delivery={passed:true,revision:'v1',checkedAt:new Date(8000).toISOString()};await f.store.save(old);
 f.setTurn({...f.turn,turn:2,startSeq:20,turnKey:'root:20',acceptedAt:10000});await f.begin(11000);
 const receipt=admission==='missing'?{}:{runId:'run',documentId:'document',admission,executionAccepted:admission==='accepted'?true:admission==='rejected'?false:null,status:'failed'};
 await f.service.recordToolTiming({project,sessionId:'child',documentId:'document',method:'run',receipt,tool:'briefer_run',startedAt:12000,elapsedMs:20});
 const row=f.store.list(project.id,'root')[0];assert.equal(row.delivery===null,admission==='accepted');assert.equal(row.analysisRound??1,admission==='accepted'?2:1);
});

test('execution acceptance from another document is not usable as a result-round receipt',async t=>{
 const f=await serviceFixture(t);await f.store.save({...f.row,delivery:{passed:true,revision:'v1'}});await f.begin();
 await f.service.recordToolTiming({project,sessionId:'child',documentId:'document',method:'run',receipt:{runId:'run',documentId:'foreign',admission:'accepted',executionAccepted:true},tool:'briefer_run',startedAt:2000,elapsedMs:20});
 assert.equal(f.store.list(project.id,'root')[0].delivery.passed,true);
});

test('current request is a read-only host observation, never a timer restart or result rewrite',async t=>{
 const f=await serviceFixture(t);await f.store.save({...f.row,analysisTiming:{...f.turn,processingStartedAt:1500},delivery:{passed:true,revision:'v1',checkedAt:new Date(8000).toISOString()}});
 f.setTurn({...f.turn,turn:2,startSeq:20,turnKey:'root:20',messageId:'q2',acceptedAt:10000,turnStartedAt:10500,state:'processing',endedAt:null,observedAt:11000});
 const before=JSON.stringify(f.store.list(project.id,'root'));const value=await f.service.currentRequestFor(project,'root');
 assert.equal(value.state,'processing');assert.equal(value.acceptedAt,10000);assert.equal(value.processingStartedAt,null);assert.equal(f.service.analysisTurns.size,0);
 await f.service.currentRequestFor(project,'root');assert.equal(JSON.stringify(f.store.list(project.id,'root')),before);
 f.setTurn({...f.turn,state:'ended',endedAt:13000,outcome:'completed',observedAt:14000});assert.equal((await f.service.currentRequestFor(project,'root')).endedAt,13000);
 assert.equal(JSON.stringify(f.store.list(project.id,'root')),before);
 f.setTurn({...f.turn,ownerSessionId:'foreign'});assert.equal((await f.service.currentRequestFor(project,'root')).state,'unknown');
 f.service.analysisTurn=async()=>{throw new Error('password private');};const failed=await f.service.currentRequestFor(project,'root');assert.equal(failed.state,'unknown');assert.doesNotMatch(JSON.stringify(failed),/password|private/);
});

test('explicit verification timing is distinct from both the old result round and the next question',async t=>{
 const f=await serviceFixture(t);await f.store.save({...f.row,analysisTiming:{...f.turn,processingStartedAt:1500},currentRequestTiming:{...f.turn,acceptedAt:30000},delivery:{passed:true,revision:'v1',checkedAt:new Date(20000).toISOString(),performance:{startedAt:11000,elapsedMs:9000,endToEnd:{acceptedAt:10000}}}});
 const value=f.service.workflowSummary(project.id,'root');assert.equal(value.analysisTiming.acceptedAt,10000);assert.equal(value.analysisTiming.processingStartedAt,11000);assert.equal(value.completedElapsedMs,9000);assert.equal(value.analysisRound,1);
});
