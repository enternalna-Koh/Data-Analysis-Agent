import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {listRunSummaries,topLevelString} from '../integrations/briefer-extensions/local-run-list.js'
import {visibleRunStatus} from '../integrations/briefer-extensions/local-execution.js'
import {projectDeliveryStatus} from '../briefer-integration/service/delivery-status.mjs'

const source=await readFile(new URL('../integrations/briefer-extensions/local-analysis.js',import.meta.url),'utf8')
const summarySource=source.slice(source.indexOf('function summary(run)'),source.indexOf('async function runsFor'))
const summarize=Function('visibleRunStatus','active','pendingRunWrites','hash',`return ${summarySource}`)(visibleRunStatus,new Map(),new Map(),text=>createHash('sha256').update(text).digest('hex'))
const temporary=await mkdtemp(join(tmpdir(),'notebook-run-list-'))
test.after(()=>rm(temporary,{recursive:true,force:true}))

test('scope peek reads only the real top-level documentId and safely signals incomplete headers',()=>{
  assert.equal(topLevelString(JSON.stringify({nested:{documentId:'other'},sources:[{source:'"documentId":"fake"'}],documentId:'wanted'}),'documentId'),'wanted')
  assert.equal(topLevelString('{"documentId":"incomplete','documentId'),undefined)
  assert.equal(topLevelString('{"text":"documentId","documentId":null}','documentId'),undefined)
})

test('history listing skips other notebooks before parsing and keeps only summaries of the newest runs',async()=>{
  const ids=[],runs=new Map()
  for(let i=0;i<8;i++) {
    const runId=randomUUID(),documentId=i%2?'wanted':'other',run={runId,documentId,createdAt:`2026-10-${String(i+1).padStart(2,'0')}T00:00:00Z`,status:'succeeded',frames:[{name:'data',rows:[{huge:'x'.repeat(100000)}],rowCount:1}],outputs:[{blockId:'source',result:{huge:'x'.repeat(100000)}}],sources:[{blockId:'source',language:'python',source:'data = original'}]}
    ids.push(runId);runs.set(runId,run);await writeFile(join(temporary,`${runId}.json`),JSON.stringify(run))
  }
  let active=0,peak=0;const visited=[]
  const result=await listRunSummaries({directory:temporary,documentId:'wanted',limit:2,summarize,readRun:async id=>{visited.push(id);peak=Math.max(peak,++active);await Promise.resolve();active--;return runs.get(id)}})
  assert.equal(peak,1);assert.equal(visited.length,4);assert.ok(visited.every(id=>runs.get(id).documentId==='wanted'))
  assert.deepEqual(result.map(r=>r.runId),[ids[7],ids[5]])
  assert.equal(result[0].frames,undefined);assert.equal(result[0].outputs,undefined)
  assert.deepEqual(result[0].dataframes,[{name:'data',rowCount:1}]);assert.equal(result[0].outputCount,1)
  assert.equal(result[0].sources[0].sourceHash,createHash('sha256').update('data = original').digest('hex'))
  assert.equal(result[0].documentId,'wanted');assert.equal(result[0].status,'succeeded')
})

test('legacy records with scope beyond the bounded header still use the canonical run reader',async()=>{
  const directory=await mkdtemp(join(temporary,'legacy-')),runId=randomUUID()
  const run={runId,padding:'x'.repeat(70000),documentId:'wanted',createdAt:'2026-10-14T00:00:00Z',status:'succeeded',sources:[],frames:[],outputs:[]}
  await writeFile(join(directory,`${runId}.json`),JSON.stringify(run))
  let called=0;const result=await listRunSummaries({directory,documentId:'wanted',summarize,readRun:async id=>{called++;return JSON.parse(await readFile(join(directory,`${id}.json`),'utf8'))}})
  assert.equal(called,1);assert.equal(result[0].runId,runId)
})

test('explicit run reads retain full data and existing interrupted-run recovery behavior',async()=>{
  const directory=await mkdtemp(join(temporary,'explicit-')),workspaceId='workspace',runId=randomUUID()
  const {mkdir}=await import('node:fs/promises');await mkdir(join(directory,workspaceId))
  const original={runId,documentId:'wanted',workspaceId,bootId:'current',status:'succeeded',frames:[{name:'data',rows:[{value:123.456}]}],outputs:[{result:'original output'}]}
  await writeFile(join(directory,workspaceId,`${runId}.json`),JSON.stringify(original))
  const body=source.slice(source.indexOf('async function readRun('),source.indexOf('function summary(run)'))
  const updates=[];const readRun=Function('readFile','join','directory','TERMINAL','bootId','putRun','now','active','pendingRunWrites',`return ${body}`)(readFile,join,()=>directory,new Set(['succeeded','failed','cancelled','interrupted']),'current',async run=>updates.push(structuredClone(run)),()=> 'now',new Map(),new Map())
  assert.deepEqual(await readRun(workspaceId,runId),original)
  await writeFile(join(directory,workspaceId,`${runId}.json`),JSON.stringify({...original,status:'running',bootId:'old'}))
  const interrupted=await readRun(workspaceId,runId)
  assert.equal(interrupted.status,'interrupted');assert.deepEqual(interrupted.frames,original.frames);assert.equal(updates.length,1)
})

async function volatileFixture(){
  const directory=await mkdtemp(join(temporary,'volatile-')),workspaceId='workspace',documentId='wanted',active=new Map(),pendingRunWrites=new Map();
  await (await import('node:fs/promises')).mkdir(join(directory,workspaceId));
  const summary=Function('visibleRunStatus','active','pendingRunWrites','hash',`return ${summarySource}`)(visibleRunStatus,active,pendingRunWrites,text=>createHash('sha256').update(text).digest('hex'));
  const body=source.slice(source.indexOf('async function runsFor('),source.indexOf('async function project('));
  const read=async(workspace,id)=>active.get(id)?.run??pendingRunWrites.get(id)??JSON.parse(await readFile(join(directory,workspace,`${id}.json`),'utf8'));
  const runsFor=Function('active','pendingRunWrites','listRunSummaries','join','directory','readRun','summary',`${body};return runsFor;`)(active,pendingRunWrites,listRunSummaries,join,()=>directory,read,summary);
  const run=patch=>({runId:randomUUID(),workspaceId,documentId,status:'succeeded',createdAt:'2026-10-21T10:00:00Z',finishedAt:'2026-10-21T10:01:00Z',...patch});
  const save=async value=>writeFile(join(directory,workspaceId,`${value.runId}.json`),JSON.stringify(value));
  const project=runs=>projectDeliveryStatus({delivery:{passed:true,revision:'a'.repeat(64),checkedAt:'2026-10-21T10:02:00Z'}},{availability:'available',currentRevision:'a'.repeat(64),runs});
  return {active,pendingRunWrites,run,save,project,list:()=>runsFor(workspaceId,documentId)};
}

test('state includes native execution whose first receipt write failed and cannot claim old verification is current',async()=>{
  const f=await volatileFixture();await f.save(f.run());
  const current=f.run({status:'running',createdAt:'2026-10-21T10:03:00Z',startedAt:'2026-10-21T10:03:01Z',finishedAt:undefined});
  f.active.set(current.runId,{run:current});f.pendingRunWrites.set(current.runId,current);
  const runs=await f.list();assert.equal(runs.length,2);assert.equal(runs.filter(r=>r.runId===current.runId).length,1);
  assert.equal(f.project(runs).verificationState,'running');assert.equal(f.project(runs).deliveryPassed,false);
});

test('bounded state keeps an old active capture ahead of twenty newer durable history records',async()=>{
  const f=await volatileFixture();for(let i=0;i<25;i++)await f.save(f.run());
  const current=f.run({status:'succeeded',createdAt:'2026-10-21T09:00:00Z',finishedAt:'2026-10-21T10:03:00Z'});f.active.set(current.runId,{run:current});
  const runs=await f.list();assert.equal(runs.length,20);assert.equal(runs[0].runId,current.runId);assert.equal(runs[0].status,'capturing');assert.equal(f.project(runs).verificationState,'running');
});

test('recent failed-save completion cannot hide behind its old creation time or cross document/workspace scope',async()=>{
  const f=await volatileFixture();for(let i=0;i<25;i++)await f.save(f.run());
  const completed=f.run({createdAt:'2026-10-21T09:00:00Z',finishedAt:'2026-10-21T10:03:00Z'});f.pendingRunWrites.set(completed.runId,completed);
  const foreign=f.run({status:'running',documentId:'foreign'}),another=f.run({status:'running',workspaceId:'another'});f.active.set(foreign.runId,{run:foreign});f.pendingRunWrites.set(another.runId,another);
  const runs=await f.list();assert.equal(runs.length,20);assert.equal(runs[0].runId,completed.runId);assert.ok(runs.every(r=>r.documentId==='wanted'&&r.workspaceId==='workspace'));
  assert.equal(f.project(runs).verificationState,'changed');assert.equal(f.project(runs).verification.reason,'NEW_EXECUTION');
});
