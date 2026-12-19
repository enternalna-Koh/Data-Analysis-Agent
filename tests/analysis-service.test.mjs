import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AnalysisService } from '../graphic-analysis/service/analysis-service.mjs';
import { EditorSession } from '../graphic-analysis/gw-adapter/session.mjs';
import { createAnalysisTools } from '../dsh-web/profiles/web/local-plugins/graphic-analysis/tools.js';
import { analysisContext } from '../graphic-analysis/dsh-adapter/context.mjs';
import engine from '../graphic-analysis/dist/engine.cjs';

const root = resolve(import.meta.dirname, '..');
const op = () => randomUUID();
class Storage { data = new Map(); getItem(k) { return this.data.get(k) ?? null; } setItem(k,v) { this.data.set(k,v); } removeItem(k) { this.data.delete(k); } }
async function fixture() {
  await mkdir(join(root,'.runtime'),{recursive:true});
  const directory = await mkdtemp(join(root,'.runtime/service-test-'));
  const service = new AnalysisService({ directory, engine, prepareTimeoutMs:150 });
  const project = await service.initialize(directory);
  const imported = await service.call('import', { projectId:project.id, name:'产量', rows:[{产线:'A',产量:100},{产线:'B',产量:200},{产线:'A',产量:160},{产线:'B',产量:240}], operationId:op() });
  const args = { projectId:project.id, datasetId:imported.datasetId };
  return { service, directory, project, args, imported };
}
async function editor(f, options={}) {
  const client = { call:(m,a)=>f.service.call(m,a), subscribe:fn=>f.service.subscribe(fn) };
  const session = new EditorSession({ client, projectId:f.project.id, storage:new Storage(), sessionStorage:new Storage(), autosaveMs:60000, ...options });
  await session.start(); await session.choose(f.args.datasetId);
  return session;
}
function draft(f, session, name='手动草稿') {
  const entry = engine.updateChart(session.loaded.charts[0].history, {name}, session.loaded.fields);
  session.changed({ histories:[entry.history], chartId:entry.chart.visId });
  return entry;
}

async function restartService(f) {
  f.service = new AnalysisService({directory:f.directory,engine,prepareTimeoutMs:150});
  await f.service.initialize(f.directory);
}
test('server restart re-registers one view for concurrent reports and preserves draft ownership',async()=>{
  const f=await fixture(),session=await editor(f,{sessionId:'test-owner'});
  try {
    const owner=session.draftOwner,old=session.view.id;
    await restartService(f);
    await Promise.all([session.report(),session.report(),session.event({type:'connected',barriers:[]})]);
    assert.notEqual(session.view.id,old);assert.equal(session.draftOwner,owner);
    assert.equal(f.service.views.size,1);assert.equal(session.state.error,null);
    const view=[...f.service.views.values()][0];assert.equal(view.sessionId,'test-owner');assert.equal(view.datasetId,f.args.datasetId);
  } finally {await session.close();}
});
test('unsaved edits survive restart and save once with the same operation ID',async()=>{
  const f=await fixture(),session=await editor(f);
  try {
    draft(f,session,'重连前的草稿');await session.report();
    const owner=session.draftOwner;await restartService(f);await session.flush();
    assert.equal(session.draftOwner,owner);assert.equal(session.state.dirty,false);
    const saved=await f.service.call('document',f.args);
    assert.equal(saved.revision,2);assert.equal(saved.charts[0].chart.name,'重连前的草稿');
    assert.equal((await f.service.call('state',f.args)).commits.filter(c=>c.method==='commit').length,1);
  } finally {await session.close();}
});
test('heartbeat recovery also refreshes clean state changed while the server was unavailable',async()=>{
  const f=await fixture(),session=await editor(f);
  try {
    await restartService(f);
    await f.service.call('update',{...f.args,chartId:session.loaded.charts[0].chart.visId,expectedRevision:1,operationId:op(),changes:{name:'恢复后的最新版本'}});
    await session.report();
    assert.equal(session.state.revision,2);assert.equal(session.loaded.charts[0].chart.name,'恢复后的最新版本');
  } finally {await session.close();}
});
test('restart with a newer server revision preserves local draft and blocks overwrite',async()=>{
  const f=await fixture(),session=await editor(f);
  try {
    draft(f,session,'不能丢失的草稿');await session.report();const key=session.key();
    await restartService(f);
    const doc=await f.service.call('document',f.args);
    await f.service.call('update',{...f.args,chartId:doc.charts[0].chart.visId,expectedRevision:1,operationId:op(),changes:{name:'另一处修改'}});
    await session.event({type:'connected',barriers:[]});
    assert.equal(session.state.error.code,'DRAFT_CONFLICT');assert.equal(session.state.dirty,true);assert.ok(session.storage.getItem(key));
    await assert.rejects(session.flush(),{code:'DRAFT_CONFLICT'});
    assert.equal((await f.service.call('document',f.args)).charts[0].chart.name,'另一处修改');
  } finally {await session.close();}
});

test('reconnect releases an expired coordination lock and reloads missed changes', async () => {
  const f = await fixture(); const session = await editor(f);
  try {
    // The page received prepare, but disconnected before the matching release.
    session.unsubscribe();
    session.barrierId = 'finished-operation'; session.lock(true);
    const changed = engine.updateChart(session.loaded.charts[0].history, { name: '断线期间保存' }, session.loaded.fields);
    await f.service.call('commit', { ...session.args(), datasetId: f.args.datasetId, expectedRevision: 1, operationId: op(), histories: [changed.history] });
    await session.event({ type: 'connected', barriers: [] });
    assert.equal(session.state.locked, false);
    assert.equal(session.state.revision, 2);
    assert.equal(session.loaded.charts[0].chart.name, '断线期间保存');
  } finally { await session.close(); }
});

test('closing during registration disposes the late view and leaves no subscription', async () => {
  const f = await fixture();
  let release, registered;
  const gate = new Promise(resolve => { release = resolve; });
  const created = new Promise(resolve => { registered = resolve; });
  const client = {
    async call(method, args) {
      const result = await f.service.call(method, args);
      if (method === 'view.register') { registered(); await gate; }
      return result;
    },
    subscribe() { throw new Error('A cancelled mount must not subscribe'); }
  };
  const session = new EditorSession({ client, projectId: f.project.id, storage: new Storage(), sessionStorage: new Storage() });
  const start = session.start();
  await created; await session.close(); release(); await start;
  assert.equal(f.service.views.size, 0);
});
test('shared computation, stable IDs, inspect, chart patch preservation, idempotency and persisted state', async () => {
  const f=await fixture();
  const profile=await f.service.call('inspect',f.args);
  assert.deepEqual(profile.fields.map(x=>x.fid),['f1','f2']);
  const result=await f.service.call('query',{...f.args,query:{workflow:[{type:'view',query:[{op:'aggregate',groupBy:['f1'],measures:[{field:'f2',agg:'sum',asFieldKey:'total'}]}]}]}});
  assert.deepEqual(result.rows,[{f1:'A',total:260},{f1:'B',total:440}]);
  const params={...f.args,expectedRevision:1,operationId:op(),spec:{name:'按产线',mark:'bar',x:'fid:f1',y:{field:'fid:f2',aggregate:'sum'}}};
  const created=await f.service.call('create',params);
  assert.equal(created.revision,2);
  assert.equal((await f.service.call('create',params)).duplicate,true);
  await assert.rejects(f.service.call('create',{...params,spec:{...params.spec,name:'different'}}),{code:'OPERATION_ID_REUSED'});
  const before=(await f.service.call('document',f.args)).charts[1];
  await f.service.call('update',{...f.args,chartId:created.chartId,expectedRevision:2,operationId:op(),changes:{mark:'line'}});
  const after=(await f.service.call('document',f.args)).charts[1];
  assert.deepEqual(after.chart.encodings,before.chart.encodings);
  assert.deepEqual(after.chart.layout,before.chart.layout);
  assert.equal(after.chart.name,'按产线'); assert.equal(JSON.parse(after.history).timeline.length,1);
  const reopened=new AnalysisService({directory:f.directory,engine}); await reopened.initialize(f.directory);
  assert.deepEqual((await reopened.call('document',f.args)).charts, (await f.service.call('document',f.args)).charts);
  await assert.rejects(f.service.call('update',{...f.args,chartId:created.chartId,expectedRevision:2,operationId:op(),changes:{name:'old'}}),{code:'VERSION_CONFLICT'});
  assert.equal((await f.service.call('state',f.args)).datasets[0].charts[1].config.geoms[0],'line');
});
test('unsaved manual edits flush before AI; original revision then conflicts without overwriting draft',async()=>{
  const f=await fixture(); const session=await editor(f);
  try {
    const entry=draft(f,session);
    await assert.rejects(f.service.call('update',{...f.args,chartId:entry.chart.visId,expectedRevision:1,operationId:op(),changes:{name:'AI'}}),{code:'VERSION_CONFLICT'});
    const saved=await f.service.call('document',f.args);
    assert.equal(saved.revision,2); assert.equal(saved.charts[0].chart.name,'手动草稿'); assert.equal(session.state.dirty,false);
  } finally { await session.close(); }
});
test('failed draft save and disconnected draft both block AI',async()=>{
  const f=await fixture(); const session=await editor(f);
  const call=session.client.call;
  try {
    const entry=draft(f,session);
    session.client.call=(m,a)=> m==='commit' ? Promise.reject(new Error('模拟保存失败')) : call(m,a);
    const change={...f.args,chartId:entry.chart.visId,expectedRevision:1,operationId:op(),changes:{name:'AI'}};
    await assert.rejects(f.service.call('update',change),{code:'DRAFT_CONFLICT'});
    assert.equal(session.state.dirty,true); assert.ok(session.storage.getItem(session.key()));
    assert.equal((await f.service.call('document',f.args)).revision,1);
    await session.close();
    await assert.rejects(f.service.call('update',{...change,operationId:op()}),{code:'DRAFT_CONFLICT'});
  } finally { session.client.call=call; await session.close(); }
});
test('unresponsive online panel refuses AI rather than assuming clean',async()=>{
  const f=await fixture(); const v=await f.service.call('view.register',{projectId:f.project.id});
  await assert.rejects(f.service.call('create',{...f.args,expectedRevision:1,operationId:op(),spec:{x:'fid:f1'}}),{code:'DRAFT_CONFLICT'});
  await f.service.call('view.close',{viewId:v.id,viewToken:v.viewToken});
  assert.equal((await f.service.call('document',f.args)).revision,1);
});
test('simultaneous manual saves only accept one expected revision',async()=>{
  const f=await fixture(); const v=await f.service.call('view.register',{projectId:f.project.id});
  const d=await f.service.call('document',f.args);
  const params={...f.args,viewId:v.id,viewToken:v.viewToken,expectedRevision:1,histories:d.charts.map(c=>c.history)};
  const results=await Promise.allSettled([f.service.call('commit',{...params,operationId:op()}),f.service.call('commit',{...params,operationId:op()})]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'VERSION_CONFLICT');
});
test('tools expose the analysis contracts, use session workspace and reject files outside it',async()=>{
  const f=await fixture();
  const tools=createAnalysisTools({project:cwd=>f.service.ensureProject(cwd),call:(m,a)=>f.service.call(m,a)},f.directory);
  const expectedTools=[
    'analysis_capabilities','analysis_validate_chart','analysis_chart_data',
    'analysis_generate_alarm_report','analysis_list_alarm_reports','analysis_list_files',
    'analysis_semrush_profile','analysis_semrush_analyze','analysis_semrush_export',
    'analysis_quant_profile','analysis_quant_analyze','analysis_quant_export',
    'analysis_quant_sync_universe','analysis_quant_lake_status','analysis_quant_validate_dsl',
    'analysis_quant_job_status','analysis_quant_experiments','analysis_quant_paper',
    'analysis_preview_file','analysis_export','analysis_import','analysis_inspect',
    'analysis_query','analysis_create_chart','analysis_update_chart','analysis_get_state','analysis_open',
  ];
  assert.deepEqual(tools.map(tool=>tool.name).sort(),expectedTools.sort());
  const state=await tools.find(t=>t.name==='analysis_get_state').execute({}, {agent:{session:{header:{cwd:f.directory}}}});
  assert.equal(state.project.id,f.project.id);
  await writeFile(join(f.directory,'input.csv'),'code,value\n001,4\n002,6');
  const imported=await tools.find(t=>t.name==='analysis_import').execute({name:'CSV',path:'input.csv',operationId:op()},{});
  assert.equal(imported.fields[0].semanticType,'nominal');
  await assert.rejects(tools.find(t=>t.name==='analysis_import').execute({name:'bad',path:'../../package.json',operationId:op()},{}),{code:'FILE_OUTSIDE_WORKSPACE'});
});
test('DSH tools select their session view and do not guess between duplicate views',async()=>{
  const f=await fixture();
  const first=await editor(f,{sessionId:'session-one'});
  const second=await editor(f,{sessionId:'session-two'});
  let duplicate;
  const tools=createAnalysisTools({context:(cwd,id)=>analysisContext(f.service,cwd,id),call:(m,a)=>f.service.call(m,a)},f.directory);
  const exec={agent:{session:{header:{cwd:f.directory,id:'session-one'}}}};
  const state=tools.find(t=>t.name==='analysis_get_state');
  const open=tools.find(t=>t.name==='analysis_open');
  try {
    assert.deepEqual((await state.execute({},exec)).views.map(v=>v.id),[first.view.id]);
    assert.equal((await open.execute({},exec)).viewId,first.view.id);
    const child={agent:{session:{header:{cwd:f.directory,id:'child-session',origin:'subagent',parentSession:'session-one'}}}};
    assert.deepEqual((await state.execute({},child)).views.map(v=>v.id),[first.view.id]);
    assert.equal((await open.execute({},child)).viewId,first.view.id,'Native child resolves the direct parent panel');
    await second.bindSession('session-one');
    await assert.rejects(open.execute({},exec),{code:'VIEW_AMBIGUOUS'});
    assert.equal((await open.execute({viewId:second.view.id},exec)).viewId,second.view.id);
    await second.bindSession('session-two');
    duplicate=await editor(f,{sessionId:'session-one'});
    await assert.rejects(open.execute({},exec),{code:'VIEW_AMBIGUOUS'});
    await duplicate.close();
    assert.deepEqual((await state.execute({},exec)).views.map(v=>v.id),[first.view.id]);
  } finally {await first.close();await second.close();await duplicate?.close();}
});

test('separate panels retain separate drafts, and a failed draft recovers on reopen',async()=>{
  const f=await fixture(); const storage=new Storage(); const sessionStorage=new Storage();
  const first=await editor(f,{storage,sessionStorage}); const second=await editor(f,{storage});
  const original=first.client.call;
  try {
    draft(f,first,'第一面板草稿'); draft(f,second,'第二面板草稿');
    assert.notEqual(first.key(),second.key());
    assert.equal(engine.readHistory(JSON.parse(storage.getItem(first.key())).histories[0]).name,'第一面板草稿');
    first.client.call=(m,a)=>m==='commit'?Promise.reject(new Error('断线')):original(m,a);
    await first.close();
    await second.discardDraft(); await second.close();
    const reopened=await editor(f,{storage,sessionStorage});
    try {
      assert.equal(reopened.state.dirty,true);
      await reopened.flush();
      assert.equal((await f.service.call('document',f.args)).charts[0].chart.name,'第一面板草稿');
      assert.equal((await f.service.call('state',f.args)).views.find(v=>v.id===reopened.view.id).dirty,false);
    } finally { await reopened.close(); }
  } finally { await first.close(); await second.close(); }
});
test('reopened stale draft is preserved and cannot overwrite a newer revision',async()=>{
  const f=await fixture(); const storage=new Storage(); const sessionStorage=new Storage();
  const session=await editor(f,{storage,sessionStorage}); draft(f,session);
  const original=session.client.call;
  session.client.call=(m,a)=>m==='commit'?Promise.reject(new Error('断线')):original(m,a);
  await session.close();
  const restarted=new AnalysisService({directory:f.directory,engine}); await restarted.initialize(f.directory);
  const d=await restarted.call('document',f.args);
  await restarted.call('update',{...f.args,chartId:d.charts[0].chart.visId,expectedRevision:1,operationId:op(),changes:{name:'新版本'}});
  const resumed=await editor({...f,service:restarted},{storage,sessionStorage});
  try {
    assert.equal(resumed.state.error.code,'DRAFT_CONFLICT');
    await assert.rejects(resumed.flush(),{code:'DRAFT_CONFLICT'});
    assert.ok(storage.getItem(resumed.key()));
    assert.equal((await restarted.call('document',f.args)).charts[0].chart.name,'新版本');
  } finally { await resumed.close(); }
});
test('invalid chart intent and query steps fail without changing stored state',async()=>{
  const f=await fixture();
  for (const spec of [{x:'fid:missing'}, {x:'fid:f1',y:{field:'fid:f1',aggregate:'sum'}}, {x:'fid:f1',mark:'invalid'}]) {
    await assert.rejects(f.service.call('create',{...f.args,expectedRevision:1,operationId:op(),spec}),{code:'INVALID_CHART'});
  }
  await assert.rejects(f.service.call('query',{...f.args,query:{workflow:[{type:'unsupported'}]}}),{code:'INVALID_QUERY'});
  assert.equal((await f.service.call('document',f.args)).revision,1);
});
test('cancelling an AI operation during draft coordination never commits it',async()=>{
  const f=await fixture(); const controller=new AbortController();
  const session=await editor(f);
  const unsubscribe=f.service.subscribe(event=>{if(event.type==='prepare') controller.abort();});
  try {
    await assert.rejects(f.service.call('create',{...f.args,expectedRevision:1,operationId:op(),spec:{x:'fid:f1'}},{signal:controller.signal}),{name:'AbortError'});
    assert.equal((await f.service.call('document',f.args)).revision,1);
  } finally { unsubscribe(); await session.close(); }
});
