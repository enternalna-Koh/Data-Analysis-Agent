import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,rmdir,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {SessionTrash} from '../briefer-integration/service/session-trash.mjs';

async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),'session-trash-'));
  t.after(async()=>{assert.equal(dirname(resolve(directory)),resolve(tmpdir()));await rm(directory,{recursive:true,force:true});});
  const path=join(directory,'session-trash.json'),store=new SessionTrash(path);await store.initialize();
  const request=(sessionId,operationId,extra={})=>({projectId:'p1',sessionId,operationId,expectedRevision:store.state('p1',sessionId).revision,...extra});
  return {directory,path,store,request};
}

test('unknown state has a stable identity revision without creating a record; callers cannot mutate state',async t=>{
  const {store,path}=await fixture(t),first=store.state('p1','s1','原会话');
  assert.deepEqual(first,{kind:'session',documentId:null,sessionId:'s1',sessionIds:['s1'],title:'原会话',revision:first.revision,deletedAt:null});
  assert.match(first.revision,/^[a-f0-9]{64}$/);
  assert.equal(store.state('p1','s1','新名称').revision,first.revision);
  assert.notEqual(store.state('p1','s2').revision,first.revision);
  assert.notEqual(store.state('p2','s1').revision,first.revision);
  first.sessionIds.push('intruder');assert.deepEqual(store.state('p1','s1').sessionIds,['s1']);
  assert.deepEqual(store.list('p1'),[]);await assert.rejects(readFile(path),{code:'ENOENT'});
});

test('trash and restore preserve original identity and survive restart; each transition prevents ABA',async t=>{
  const {store,path,request}=await fixture(t),initial=store.state('p1','s1');
  const trashed=await store.change('session.trash',request('s1','delete',{title:'我的分析'}));
  assert.equal(trashed.duplicate,false);assert.ok(Number.isFinite(Date.parse(trashed.deletedAt)));
  assert.equal(trashed.sessionId,'s1');assert.equal(trashed.documentId,null);assert.notEqual(trashed.revision,initial.revision);
  const restarted=new SessionTrash(path);await restarted.initialize();
  assert.deepEqual(restarted.list('p1'),[store.state('p1','s1')]);
  const restored=await restarted.change('session.restore',{projectId:'p1',sessionId:'s1',operationId:'restore',expectedRevision:trashed.revision});
  assert.equal(restored.deletedAt,null);assert.equal(restored.title,'我的分析');assert.equal(restored.sessionId,'s1');
  assert.notEqual(restored.revision,initial.revision);assert.notEqual(restored.revision,trashed.revision);
  assert.deepEqual(restarted.list('p1'),[]);
  const again=new SessionTrash(path);await again.initialize();assert.equal(again.state('p1','s1').revision,restored.revision);
  await assert.rejects(again.change('session.trash',{projectId:'p1',sessionId:'s1',operationId:'stale-delete',expectedRevision:initial.revision}),{code:'VERSION_CONFLICT'});
  const deletedAgain=await again.change('session.trash',{projectId:'p1',sessionId:'s1',operationId:'delete-again',expectedRevision:restored.revision});
  assert.notEqual(deletedAgain.revision,trashed.revision);
});

test('duplicate receipts persist, replay the original response, and never undo a later restore',async t=>{
  const {store,path,request}=await fixture(t),args=request('s1','one',{title:'分析一'});
  const [first,second]=await Promise.all([store.change('session.trash',args),store.change('session.trash',args)]);
  assert.equal(first.duplicate,false);assert.deepEqual(second,{...first,duplicate:true});
  await store.change('session.restore',request('s1','restore'));
  const restarted=new SessionTrash(path);await restarted.initialize();
  const replay=await restarted.change('session.trash',args);
  assert.deepEqual(replay,{...first,duplicate:true});assert.equal(restarted.state('p1','s1').deletedAt,null);
  replay.sessionIds.push('changed');assert.deepEqual((await restarted.change('session.trash',args)).sessionIds,['s1']);
  for(const changed of [{title:'另一个名称'},{sessionId:'s2'},{expectedRevision:'f'.repeat(64)}]){
    await assert.rejects(restarted.change('session.trash',{...args,...changed}),{code:'OPERATION_ID_REUSED'});
  }
  await assert.rejects(restarted.change('session.restore',args),{code:'OPERATION_ID_REUSED'});
});

test('concurrent distinct changes serialize their revision checks, and one stale writer loses',async t=>{
  const {store,request}=await fixture(t),args=request('s1','a');
  const results=await Promise.allSettled([store.change('session.trash',args),store.change('session.trash',{...args,operationId:'b'})]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'VERSION_CONFLICT');
  assert.equal(store.list('p1').length,1);
  await store.change('session.trash',request('s2','c'));
  assert.deepEqual(store.list('p1').map(row=>row.sessionId),['s1','s2']);
});

test('project ownership and state preconditions are checked without modifying DSH or inventing restored records',async t=>{
  const {store,path,request}=await fixture(t);
  await assert.rejects(store.change('session.restore',request('s1','unknown-restore')),{code:'SESSION_NOT_TRASHED'});
  await assert.rejects(readFile(path),{code:'ENOENT'});
  await store.change('session.trash',request('s1','delete'));
  await assert.rejects(store.change('session.trash',request('s1','new-delete')),{code:'SESSION_TRASHED'});
  assert.deepEqual(store.list('p2'),[]);
  assert.throws(()=>store.state('p2','s1'),{code:'SESSION_PROJECT_MISMATCH'});
  await assert.rejects(store.change('session.restore',{projectId:'p2',sessionId:'s1',operationId:'wrong-project',expectedRevision:store.state('p1','s1').revision}),{code:'SESSION_PROJECT_MISMATCH'});
  await store.change('session.trash',{projectId:'p2',sessionId:'other',operationId:'delete',expectedRevision:store.state('p2','other').revision});
  assert.deepEqual(store.list('p1').map(row=>row.sessionId),['s1']);assert.deepEqual(store.list('p2').map(row=>row.sessionId),['other']);
});

test('failed atomic replacement does not publish state or receipts, and the same request can retry',async t=>{
  const {store,path,request}=await fixture(t),initial=store.state('p1','s1'),args=request('s1','retry');
  await mkdir(path);
  await assert.rejects(store.change('session.trash',args));
  assert.deepEqual(store.state('p1','s1'),initial);assert.deepEqual(store.list('p1'),[]);
  await rmdir(path);
  const saved=await store.change('session.trash',args);assert.equal(saved.duplicate,false);
  const restarted=new SessionTrash(path);await restarted.initialize();assert.equal(restarted.state('p1','s1').revision,saved.revision);
});

test('queued operations capture the request and independent response objects do not change durable state',async t=>{
  const {store,path,request}=await fixture(t),args=request('s1','capture',{title:'原始标题'});
  const saving=store.change('session.trash',args);args.sessionId='s2';args.title='已被外部修改';
  const value=await saving;assert.equal(value.sessionId,'s1');assert.equal(value.title,'原始标题');
  value.title='not durable';value.sessionIds.push('s2');const list=store.list('p1');list[0].title='not durable either';
  assert.equal(store.state('p1','s1').title,'原始标题');assert.deepEqual(store.state('p1','s1').sessionIds,['s1']);
  const data=JSON.parse(await readFile(path,'utf8'));assert.equal(data.rows[0].title,'原始标题');
});

test('invalid requests and duplicate persisted identities fail closed',async t=>{
  const {store,path,request}=await fixture(t);
  await assert.rejects(store.change('session.remove',request('s1','op')),{code:'UNKNOWN_METHOD'});
  await assert.rejects(store.change('session.trash',{...request('s1','op'),expectedRevision:'bad'}),{code:'REVISION_REQUIRED'});
  await assert.rejects(store.change('session.trash',{...request('s1','op'),operationId:''}),{code:'OPERATION_REQUIRED'});
  await store.change('session.trash',request('s1','op'));
  const data=JSON.parse(await readFile(path,'utf8'));data.rows.push({...data.rows[0],projectId:'p2'});await writeFile(path,JSON.stringify(data));
  const restarted=new SessionTrash(path);await assert.rejects(restarted.initialize(),{code:'INVALID_SESSION_TRASH'});
  assert.deepEqual(restarted.list('p1'),[]);
});
