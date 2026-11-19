import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';

// Exercise the real admission and receipt branches, injecting only native
// dependencies and I/O boundaries (a full API import needs its deployed DB).
const source=await readFile(new URL('../integrations/briefer-extensions/local-analysis.js',import.meta.url),'utf8');
const select=(start,end)=>{const a=source.indexOf(start),b=source.indexOf(end,a+start.length);assert.ok(a>=0&&b>a);return source.slice(a,b);};
const receiptCode=select('async function serial(', 'async function runsFor(');
const guards=select('function version(', 'function cached(');
const runCode=select("    if (method === 'run')", "    check(false, 'UNKNOWN_METHOD'");
const trackCode=select('function track(', 'async function invoke(');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const hash=value=>createHash('sha256').update(value).digest('hex');
const block=(id='target',language='sql')=>({id,language,source:'select * from fact',getAttribute:key=>key==='renderer'&&language==='gw'?'gw':undefined});
function nativeBatch(){
  const observers=new Set();
  const batch={status:'queued',getCurrent(){return ['queued','running','aborting'].includes(this.status)?item:null;},abort(){this.transition('aborting');},transition(status){this.status=status;for(const fn of observers)fn(item.getStatus());},*[Symbol.iterator](){yield item;}};
  const item={item:{},getBlockId:()=> 'target',getStatus:()=>batch.status==='completed'?{_tag:'completed',status:'success'}:{_tag:batch.status==='queued'?'enqueued':batch.status},observeStatus:fn=>{observers.add(fn);return()=>observers.delete(fn);}};
  return batch;
}

async function fixture(options={}) {
  const state={revision:'r1',fileWrites:0,documentWrites:0,enqueues:0,tracks:0,environmentReads:0,failWrites:false,failDocument:false};
  const active=new Map(),pendingRunWrites=new Map(),locks=new Map(),files=options.files??new Map(),queue=[],blocks=new Map([['target',block()]]);
  const rawQueue={toArray:()=>[...queue],get:index=>queue[index],get length(){return queue.length;}};
  const doc={documentId:'doc',updating:0,blocks,layout:{},ydoc:{getArray:()=>rawQueue}};
  const check=(ok,code,message,details={})=>{if(!ok)throw Object.assign(new Error(message),{code,details});};
  const enqueue=()=>{state.enqueues++;if(options.beforeEnqueue)options.beforeEnqueue({state,queue});const batch=nativeBatch();queue.push(batch);if(options.afterEnqueue)options.afterEnqueue({state,queue,batch});return batch;};
  const deps={active,pendingRunWrites,locks,hash,randomUUID,join,bootId:options.bootId??'boot1',localUserId:'local',directory:()=>'/integration',
    now:()=>new Date().toISOString(),TERMINAL:new Set(['succeeded','failed','cancelled','interrupted']),visibleRunStatus:status=>status,
    clone:structuredClone,setTimeout:()=>0,clearTimeout:()=>{},registerLocalExecution:()=>()=>{},
    mkdir:async()=>{},
    writeFile:async(path,content)=>{if(state.failWrites||options.failWrite?.(JSON.parse(content)))throw Object.assign(new Error('disk unavailable'),{code:'EIO'});files.set(path,content);},
    rename:async(from,to)=>{files.set(to,files.get(from));files.delete(from);state.fileWrites++;await options.afterReceiptWrite?.({state,active,queue,blocks,record:JSON.parse(files.get(to))});},
    readFile:async(path)=>{if(!files.has(path))throw Object.assign(new Error('missing'),{code:'ENOENT'});return files.get(path);},
    doc,document:{title:'Notebook'},workspaceId:'workspace',check,uuid:hash,
    readDoc:()=>({revision:state.revision,blocks:[...blocks.values()].map(b=>({id:b.id,language:b.language,source:b.source}))}),
    prisma:()=>({environment:{findFirst:async()=>{state.environmentReads++;await options.afterEnvironment?.({state,active,queue,blocks});return {startedAt:new Date()};}}}),
    isPythonBlock:b=>b.language==='python',isSQLBlock:b=>b.language==='sql',
    ExecutionQueue:{fromYjs:()=>({enqueueBlock:enqueue,enqueueBlockOnwards:enqueue,enqueueRunAll:enqueue})},ExecutionQueueBatch:{fromYjs:raw=>{assert.ok(raw,'batch required');return raw;}},
    track:(_doc,_persistor,batch,run)=>{state.tracks++;active.set(run.runId,{batch,run});options.afterTrack?.({state,active,queue,run});},
    persistor:{persist:async()=>{state.documentWrites++;await options.onDocumentPersist?.({state,active,queue});if(state.failDocument)throw new Error('document unavailable');}},
  };
  const factory=new AsyncFunction(...Object.keys(deps),`${receiptCode}\n${guards}\n${options.realTrack?trackCode:''}\nreturn {invoke:args=>serial(args.documentId,async()=>{const method='run';${runCode}}),readRun,putRun,summary};`);
  const api=await factory(...Object.values(deps));
  const args={projectId:'project',documentId:'doc',blockId:'target',expectedRevision:'r1',operationId:'operation',scope:'single'};
  return {...api,args,state,active,pendingRunWrites,files,queue,blocks,doc,runId:hash('workspace:run:operation'),invoke:input=>api.invoke(input??args)};
}

for(const boundary of ['environment','intent']) {
  const hook=boundary==='environment'?'afterEnvironment':'afterReceiptWrite';
  test(`run: revision changed during ${boundary} await cannot enqueue`,async()=>{
    const f=await fixture({[hook]:async({state,record})=>{if(!record||record.admission==='preparing')state.revision='edited';}});
    await assert.rejects(f.invoke(),{code:'VERSION_CONFLICT'});assert.equal(f.state.enqueues,0);assert.equal(f.state.tracks,0);
    if(boundary==='intent'){const run=await f.readRun('workspace',f.runId);assert.equal(run.status,'failed');assert.equal(run.executionAccepted,false);assert.equal(run.errorCode,'VERSION_CONFLICT');}
    else assert.equal(f.state.fileWrites,0);
  });
  test(`run: another active run during ${boundary} await prevents enqueue`,async()=>{
    const f=await fixture({[hook]:async({active,record})=>{if(!record||record.admission==='preparing')active.set('other',{run:{documentId:'doc'}});}});
    await assert.rejects(f.invoke(),{code:'EXECUTION_BUSY'});assert.equal(f.state.enqueues,0);
  });
  test(`run: native queue without local active entry during ${boundary} await prevents enqueue`,async()=>{
    const f=await fixture({[hook]:async({queue,record})=>{if(!record||record.admission==='preparing')queue.push(nativeBatch());}});
    await assert.rejects(f.invoke(),{code:'EXECUTION_BUSY'});assert.equal(f.state.enqueues,0);assert.equal(f.state.tracks,0);
  });
}

test('run: completed native batches do not block admission; accepted receipt is durable',async()=>{
  const f=await fixture();f.queue.push({...nativeBatch(),status:'completed'});
  const result=await f.invoke();assert.equal(result.executionAccepted,true);assert.equal(result.admission,'accepted');assert.equal(f.state.enqueues,1);
  const stored=JSON.parse(f.files.get(join('/integration','workspace',`${f.runId}.json`)));assert.equal(stored.executionAccepted,true);
});

test('run: reads the replacement block after intent I/O, not a detached old object',async()=>{
  const f=await fixture({afterReceiptWrite:async({blocks,record})=>{if(record.admission==='preparing')blocks.set('target',block());}});
  const old=f.blocks.get('target');await f.invoke();assert.notEqual(f.blocks.get('target'),old);assert.equal(f.state.tracks,1);
});

test('run: intent durable + CAS rejected + failed-receipt write fails remains failed and never active or replayed',async()=>{
  const f=await fixture({afterReceiptWrite:async({state,record})=>{if(record.admission==='preparing'&&record.operationId==='operation'){state.revision='edited';state.failWrites=true;}}});
  await assert.rejects(f.invoke(),error=>error.code==='VERSION_CONFLICT'&&error.details.runId===f.runId&&error.details.executionAccepted===false);
  const disk=JSON.parse(f.files.get(join('/integration','workspace',`${f.runId}.json`)));assert.equal(disk.status,'queued');
  const recovered=await f.readRun('workspace',f.runId);assert.equal(recovered.status,'failed');assert.equal(recovered.executionAccepted,false);
  assert.equal(f.summary(recovered).receiptPersistencePending,true);assert.equal(f.active.size,0);
  const retry=await f.invoke();assert.equal(retry.duplicate,true);assert.equal(retry.status,'failed');assert.equal(f.state.enqueues,0);
  f.state.failWrites=false;await f.readRun('workspace',f.runId);assert.equal(f.pendingRunWrites.size,0);
  assert.equal(JSON.parse(f.files.get(join('/integration','workspace',`${f.runId}.json`))).status,'failed');
  f.state.revision='r1';await f.invoke({...f.args,operationId:'new-checked-request'});assert.equal(f.state.enqueues,1);
});

test('run: initial intent storage failure is a recoverable rejected operation, never enqueued',async()=>{
  const f=await fixture();f.state.failWrites=true;
  await assert.rejects(f.invoke(),{code:'EIO'});assert.equal(f.state.enqueues,0);assert.equal(f.active.size,0);
  const retry=await f.invoke();assert.equal(retry.duplicate,true);assert.equal(retry.executionAccepted,false);assert.equal(retry.status,'failed');
});

test('run: enqueue accepted then document/receipt persistence failure returns real active receipt without replay',async()=>{
  const f=await fixture({afterTrack:({state,run})=>{state.failWrites=true;state.failDocument=true;run.status='running';}});
  const result=await f.invoke();assert.equal(result.executionAccepted,true);assert.equal(result.status,'running');assert.equal(result.receiptPersistencePending,true);assert.equal(result.submissionWarning.code,'RUN_ACCEPTED_PERSISTENCE_PENDING');
  assert.equal((await f.readRun('workspace',f.runId)).status,'running');
  const retry=await f.invoke();assert.equal(retry.duplicate,true);assert.equal(retry.executionAccepted,true);assert.equal(f.state.enqueues,1);assert.equal(f.state.tracks,1);
  await assert.rejects(f.invoke({...f.args,scope:'onwards'}),{code:'OPERATION_ID_REUSED'});
});

test('run: an accepted receipt save failure alone does not report submission failure',async()=>{
  const f=await fixture({failWrite:run=>run.admission==='accepted'});const result=await f.invoke();
  assert.equal(result.executionAccepted,true);assert.equal(result.receiptPersistencePending,true);assert.equal(f.state.documentWrites,1);assert.equal(f.state.enqueues,1);
});

test('run: enqueue observer throwing after append returns interrupted accepted receipt and requests abort',async()=>{
  const f=await fixture({afterEnqueue:()=>{throw new Error('observer failed after push');}});const result=await f.invoke();
  assert.equal(result.executionAccepted,true);assert.equal(result.status,'interrupted');assert.equal(result.errorCode,'RUN_ADMISSION_INTERRUPTED');assert.equal(f.queue[0].status,'aborting');
  assert.equal(f.active.size,0);assert.equal((await f.invoke()).duplicate,true);assert.equal(f.state.enqueues,1);
});

test('run: uncertain enqueue exception never implies safe automatic resubmission',async()=>{
  const f=await fixture({beforeEnqueue:()=>{throw new Error('enqueue failure');}});const result=await f.invoke();
  assert.equal(result.executionAccepted,null);assert.equal(result.admission,'uncertain');assert.equal(result.status,'interrupted');
  assert.equal((await f.invoke()).duplicate,true);assert.equal(f.state.enqueues,1);assert.equal(f.active.size,0);
});

test('run: restart with durable preparing intent returns interrupted even when repair persistence fails',async()=>{
  const first=await fixture({afterReceiptWrite:async({state,record})=>{if(record.admission==='preparing'){state.revision='edited';state.failWrites=true;}}});
  await assert.rejects(first.invoke(),{code:'VERSION_CONFLICT'});
  const restarted=await fixture({files:first.files,bootId:'boot2'});restarted.state.failWrites=true;
  const result=await restarted.invoke();assert.equal(result.duplicate,true);assert.equal(result.status,'interrupted');assert.equal(result.executionAccepted,null);assert.equal(restarted.state.enqueues,0);assert.equal(restarted.active.size,0);
  assert.equal((await restarted.readRun('workspace',restarted.runId)).status,'interrupted');assert.equal(restarted.pendingRunWrites.size,1);
});

test('run: terminal progress whose final save failed remains readable after active is released',async()=>{
  const f=await fixture();await f.invoke();const run=f.active.get(f.runId).run;
  run.status='succeeded';run.finishedAt=new Date().toISOString();f.state.failWrites=true;await assert.rejects(f.putRun(run));f.active.delete(f.runId);
  assert.equal((await f.readRun('workspace',f.runId)).status,'succeeded');assert.equal((await f.invoke()).status,'succeeded');assert.equal(f.state.enqueues,1);
});

test('run: pending receipts do not cross workspaces',async()=>{
  const f=await fixture();f.state.failWrites=true;await assert.rejects(f.invoke());assert.equal(await f.readRun('other-workspace',f.runId),null);
});

test('run: concurrent identical operation requests enqueue once and return the same accepted run',async()=>{
  const f=await fixture();const [first,second]=await Promise.all([f.invoke(),f.invoke()]);
  assert.equal(first.executionAccepted,true);assert.equal(second.duplicate,true);assert.equal(first.runId,second.runId);assert.equal(f.state.enqueues,1);
});

test('real track: background and terminal receipt write failures keep true state and release active without unhandled rejection',async()=>{
  const f=await fixture({realTrack:true});const result=await f.invoke();assert.equal(result.executionAccepted,true);assert.equal(f.doc.updating,1);
  f.state.failWrites=true;f.queue[0].transition('running');await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await f.readRun('workspace',f.runId)).status,'running');assert.equal(f.active.size,1);
  f.queue[0].transition('completed');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.active.size,0);assert.equal(f.doc.updating,0);assert.equal((await f.readRun('workspace',f.runId)).status,'succeeded');
  assert.equal((await f.invoke()).status,'succeeded');assert.equal(f.state.enqueues,1);
});
