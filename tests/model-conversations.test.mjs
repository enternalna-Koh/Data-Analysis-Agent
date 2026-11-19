import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createAnalysisSessionView} from '../graphic-analysis/dsh-adapter/session-view.mjs';
import {createDshNavigation} from '../graphic-analysis/dsh-adapter/navigation.mjs';
import {sessionInScope,sessionModelProject} from '../graphic-analysis/dsh-adapter/conversation-scope.mjs';
import {createModelConversation} from '../graphic-analysis/dsh-adapter/model-conversations.mjs';
import {createSharedDataHttp} from '../data-platform/integration/http.mjs';

const project={id:'p',workspace:'D:/work'},A={id:'smp_a',name:'客户项目'},B={id:'smp_b',name:'收入项目'};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t){
  const previous=globalThis.localStorage,storage=new Map(),listeners=new Set(),bindings=new Map(),operations=new Map();
  globalThis.localStorage={getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,String(v)),removeItem:k=>storage.delete(k)};
  t.after(()=>{globalThis.localStorage=previous;});
  const list={ids:[],byId:{},projectionsBySession:{},phase:'ready'};
  const emit=()=>{for(const fn of listeners)fn();};
  const add=(id,extra={})=>{list.ids.push(id);list.byId[id]={id,cwd:project.workspace,displayTitle:id,projectionValues:{agentPreset:'data-analyst'},...extra};emit();};
  add('ordinary');storage.set('analysis-conversation:p','ordinary');
  const native={list:{getSnapshot:()=>list,subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn);}},
    retain:id=>({sessionId:id,ready:Promise.resolve(),release(){}}),scope:id=>({id}),refresh:async()=>emit(),
    create:async()=>{const id=`ordinary-${list.ids.length}`;add(id);return id;}};
  const api={list:async()=>[...bindings.values()],create:async(workspaceId,semanticProjectId,operationId)=>{
    let row=operations.get(operationId);
    if(!row){row={sessionId:`model-${operations.size+1}`,workspaceId,semanticProjectId};operations.set(operationId,row);bindings.set(row.sessionId,row);add(row.sessionId);}
    return row;
  }};
  const view=createAnalysisSessionView(native);
  const ctx={sessions:view,workspaces:{list:{getSnapshot:()=>({items:[{workspaceId:'native-workspace',path:project.workspace}]})}},remote:{agentPresets:{select:async()=>({ok:true})}},layout:{selectPanel(){}}};
  const notebookTrash={list:async()=>[],bindings:async()=>[]};
  const nav=createDshNavigation(ctx,api,notebookTrash);t.after(()=>{nav.dispose();view.dispose();});
  return {nav,view,native,api,notebookTrash,bindings,operations,list,storage,add,ctx};
}

test('model project conversations are isolated; the native Home catalog retains all sessions',async t=>{
  const f=fixture(t);await f.nav.connectProject(project);
  assert.equal(f.nav.current(),'ordinary');
  await f.nav.setModelProject(A);const a=f.nav.current();
  assert.deepEqual(f.view.list.getSnapshot().ids,[a]);
  await f.nav.setModelProject(B);const b=f.nav.current();
  assert.notEqual(a,b);assert.deepEqual(f.view.list.getSnapshot().ids,[b]);
  await assert.rejects(f.nav.select(a),/不属于/);assert.throws(()=>f.view.open(a),/不属于/);
  await f.nav.setModelProject(A);assert.equal(f.nav.current(),a);
  f.view.setNewConversationHandler(()=>f.nav.newAnalysis());await f.view.newConversation();const a2=f.nav.current();
  assert.notEqual(a,a2);assert.deepEqual(f.view.list.getSnapshot().ids,[a,a2]);
  await f.nav.setModelProject(null);assert.equal(f.nav.current(),'ordinary');
  assert.deepEqual(f.view.list.getSnapshot().ids,['ordinary']);
  assert.deepEqual(f.native.list.getSnapshot().ids,['ordinary',a,b,a2]);
  await assert.rejects(f.nav.select(b),/不属于/);
  f.nav.home();await f.nav.connectProject(project);assert.equal(f.nav.current(),'ordinary');
  await f.nav.setModelProject(A);assert.equal(f.nav.current(),a2,'each semantic project restores its own last selection');
});

test('a fresh view restores persisted membership and rejects a stale cross-project selection',async t=>{
  const f=fixture(t);await f.nav.connectProject(project);await f.nav.setModelProject(A);const a=f.nav.current();
  await f.nav.setModelProject(B);const b=f.nav.current();f.storage.set('model-conversation:p:smp_a',b);
  f.nav.dispose();f.view.dispose();
  const restored=createAnalysisSessionView(f.native),nav=createDshNavigation({...f.ctx,sessions:restored},f.api,f.notebookTrash);
  try{await nav.connectProject(project);await nav.setModelProject(A);assert.equal(nav.current(),a);assert.equal(f.operations.size,2);}
  finally{nav.dispose();restored.dispose();}
});

test('forks and subagents inherit project membership, and unknown or broken lineage stays hidden',()=>{
  const list={byId:{model:{id:'model',cwd:'D:/work'},fork:{id:'fork',cwd:'D:/work',parentId:'model'},child:{id:'child',origin:'subagent',parentId:'fork'},orphan:{id:'orphan',cwd:'D:/work',parentId:'missing'},ordinary:{id:'ordinary',cwd:'D:/work'}}};
  const scope={workspace:'d:\\work\\',semanticProjectId:A.id,bindings:new Map([['model',{semanticProjectId:A.id}]]),knownIds:new Set(Object.keys(list.byId))};
  for(const id of ['model','fork','child'])assert.equal(sessionInScope(list,id,scope),true);
  for(const id of ['ordinary','orphan','unknown'])assert.equal(sessionInScope(list,id,scope),false);
  assert.equal(sessionModelProject(list,'orphan',scope.bindings),undefined);
  assert.equal(sessionInScope(list,'fork',{...scope,semanticProjectId:null}),false);
});

test('late creation from project A cannot reopen its conversation after switching to B',async t=>{
  const f=fixture(t);await f.nav.connectProject(project);
  const create=f.api.create;let release;
  f.api.create=async(...args)=>{if(args[1]===A.id)await new Promise(resolve=>{release=resolve;});return create(...args);};
  const pending=f.nav.setModelProject(A);await tick();
  assert.equal(f.view.reference,undefined);assert.deepEqual(f.view.list.getSnapshot().ids,[]);
  await f.nav.setModelProject(B);const b=f.nav.current();release();await assert.rejects(pending,{name:'AbortError'});
  assert.equal(f.nav.current(),b);assert.deepEqual(f.view.list.getSnapshot().ids,[b]);
});

test('new native sessions are hidden until ownership resolves, and failures never show unrelated history',async t=>{
  const f=fixture(t);await f.nav.connectProject(project);
  let release;const read=f.api.list;f.api.list=()=>new Promise(resolve=>{release=()=>resolve([...f.bindings.values()]);});
  f.bindings.set('external-model',{sessionId:'external-model',workspaceId:'p',semanticProjectId:A.id});f.add('external-model');
  assert.deepEqual(f.view.list.getSnapshot().ids,['ordinary']);release();await tick();
  assert.deepEqual(f.view.list.getSnapshot().ids,['ordinary']);
  f.api.list=async()=>{throw new Error('服务暂不可用');};
  await assert.rejects(f.nav.setModelProject(A),/服务暂不可用/);
  assert.deepEqual(f.view.list.getSnapshot().ids,[]);assert.equal(f.view.reference,undefined);
  f.api.list=read;await f.nav.retry();assert.equal(f.nav.current(),'external-model');
});

test('creation reserves project ownership before DSH publication and adopts the same ID on retry',async()=>{
  const calls=[];let attempts=0;
  const create=createModelConversation({
    readWorkspace:async id=>{assert.equal(id,'p');return {workspace:'D:/work'};},
    adapter:{reserveModelSession:async input=>{calls.push('reserve');return {sessionId:'s',...input};}},
    resolveWorkspace:async path=>{assert.equal(path,'D:/work');return {workspaceId:'w'};},
    createSession:async input=>{calls.push('create');assert.deepEqual(input,{workspaceId:'w',sessionId:'s',agentPreset:'semantic-coordinator'});if(!attempts++)throw new Error('连接中断');return {sessionId:'s'};}
  });
  const input={workspaceId:'p',semanticProjectId:A.id,operationId:'op'};
  await assert.rejects(create(input),/连接中断/);assert.equal((await create(input)).sessionId,'s');
  assert.deepEqual(calls,['reserve','create','reserve','create']);
});

test('model conversation proxy enforces authentication and the URL workspace scope',async()=>{
  const input={semanticProjectId:A.id,operationId:'op',workspaceId:'other'};
  const request=()=>Object.assign(Readable.from([JSON.stringify(input)]),{url:'/api/analysis/v1/shared/model-sessions?workspaceId=p',method:'POST'});
  let code,body,called=0;const response={writeHead(status){code=status;},end(text){body=JSON.parse(text);}};
  const options={adapter:{},createModelSession:async value=>{called++;assert.equal(value.workspaceId,'p');return {sessionId:'s'};}};
  await createSharedDataHttp({...options,reject:()=>401})(request(),response);
  assert.equal(code,401);assert.equal(called,0);
  await createSharedDataHttp({...options,reject:()=>null})(request(),response);
  assert.equal(code,200);assert.equal(body.value.sessionId,'s');assert.equal(called,1);
});

test('preview host creates its own preset and ignores a request-level preset override',async()=>{
  let received;
  const create=createModelConversation({agentPreset:'semantic-modeling-agent',
    adapter:{reserveModelSession:async()=>({sessionId:'s'})},readWorkspace:async()=>({workspace:'D:/test'}),
    resolveWorkspace:async()=>({workspaceId:'w'}),createSession:async input=>{received=input;return {sessionId:'s'};}});
  await create({workspaceId:'p',semanticProjectId:A.id,operationId:'op',agentPreset:'semantic-coordinator'});
  assert.equal(received.agentPreset,'semantic-modeling-agent');
});
