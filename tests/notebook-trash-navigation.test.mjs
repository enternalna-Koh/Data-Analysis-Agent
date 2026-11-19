import test from 'node:test';
import assert from 'node:assert/strict';
import {createDshNavigation,createNotebookTrashApi} from '../graphic-analysis/dsh-adapter/navigation.mjs';
import {createAnalysisSessionView} from '../graphic-analysis/dsh-adapter/session-view.mjs';
import {createTabNavigation} from '../graphic-analysis/dsh-adapter/tab-navigation.mjs';

const project={id:'p',workspace:'D:/work'},second={id:'q',workspace:'D:/other'};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t,{saved='first',trash=[],notebooks=['first','second']}={}){
  const storage=new Map(saved?[['analysis-conversation:p',saved]]:[]),previous=globalThis.localStorage;
  globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,String(value)),removeItem:key=>storage.delete(key)};
  t.after(()=>{globalThis.localStorage=previous;});
  const list={ids:['unbound','first','child','second','other'],byId:{},projectionsBySession:{}};
  for(const id of list.ids)list.byId[id]={id,cwd:id==='other'?second.workspace:project.workspace,projectionValues:{agentPreset:'data-analyst'},...(id==='child'?{origin:'subagent',parentId:'first'}:{})};
  const listeners=new Set(),calls=[];
  const native={list:{getSnapshot:()=>list,subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn);}},
    retain:id=>({sessionId:id,ready:Promise.resolve(),release(){}}),scope:id=>({id}),refresh:async()=>{},
    create:async()=>{calls.push('create');const id='explicit-new';list.ids.push(id);list.byId[id]={id,cwd:project.workspace,projectionValues:{agentPreset:'data-analyst'}};return id;}};
  const view=createAnalysisSessionView(native),state={trash,notebooks};
  const notebookApi={list:async id=>id==='p'?state.trash:[],bindings:async id=>(id==='p'?state.notebooks:['other']).map(sessionId=>({sessionId,documentId:'doc-'+sessionId}))};
  const modelBindings=[],api={list:async()=>modelBindings,create:async(workspaceId,semanticProjectId)=>{
    const sessionId='model';modelBindings.push({sessionId,semanticProjectId,workspaceId});list.ids.push(sessionId);list.byId[sessionId]={id:sessionId,cwd:project.workspace};return {sessionId,semanticProjectId,workspaceId};
  }};
  const ctx={sessions:view,workspaces:{list:{getSnapshot:()=>({items:[{workspaceId:'w',path:project.workspace},{workspaceId:'wq',path:second.workspace}]})}},remote:{agentPresets:{select:async()=>({ok:true})}},layout:{selectPanel(){}}};
  const tabStorage=new Map(),tab=createTabNavigation({storage:{getItem:key=>tabStorage.get(key)??null,setItem:(key,value)=>tabStorage.set(key,String(value)),removeItem:key=>tabStorage.delete(key)},legacy:globalThis.localStorage});
  const nav=createDshNavigation(ctx,api,notebookApi,tab);
  t.after(()=>{nav.dispose();view.dispose();});
  return {nav,view,native,state,storage,tabStorage,calls,notebookApi,list,ctx,api};
}

test('trash immediately hides owners and their subagents; deletion falls back only to a bound Notebook',async t=>{
  const f=fixture(t);await f.nav.connectProject(project);f.view.open('child');
  f.nav.setTrashedSessions(['first'],{projectId:'p',activeSessionIds:['second']});
  assert.deepEqual(f.view.list.getSnapshot().ids,['unbound','second']);
  assert.equal(f.nav.current(),'second');assert.deepEqual(f.calls,[]);
  assert.throws(()=>f.view.open('first'),/不属于/);assert.throws(()=>f.view.open('child'),/不属于/);
  f.state.trash=[{sessionIds:['first']}];
  await assert.rejects(f.nav.select('first'),/回收站/);await assert.rejects(f.nav.select('child'),/回收站/);
  assert.deepEqual(f.native.list.getSnapshot().ids,['unbound','first','child','second','other'],'Home still owns the original conversation records');
});

test('all deleted or no Notebook bindings remains empty across refresh; restoring permits explicit selection',async t=>{
  const f=fixture(t);await f.nav.connectProject(project);
  f.state.trash=[{sessionIds:['first','second']}];
  f.nav.setTrashedSessions(['first','second'],{activeSessionIds:[]});
  assert.equal(f.view.reference,undefined,'A visible but unbound chat must not become an implicit new Notebook');
  assert.deepEqual(f.view.list.getSnapshot().ids,['unbound']);
  await f.nav.retry();assert.equal(f.view.reference,undefined);assert.deepEqual(f.calls,[]);
  f.state.trash=[{sessionIds:['first','second']},{kind:'session',documentId:null,sessionId:'unbound'}];
  f.nav.setTrashedSessions(['first','second','unbound'],{activeSessionIds:[]});
  assert.equal(f.view.reference,undefined);assert.deepEqual(f.view.list.getSnapshot().ids,[]);
  await f.nav.retry();assert.equal(f.view.reference,undefined);assert.equal(f.nav.getSnapshot().ready,true);
  f.nav.home();await f.nav.connectProject(project);assert.equal(f.view.reference,undefined);assert.deepEqual(f.calls,[]);
  f.state.trash=[{sessionIds:['second','unbound']}];
  f.nav.setTrashedSessions(['second','unbound'],{activeSessionIds:['first']});
  await f.nav.select('first');assert.equal(f.nav.current(),'first');assert.deepEqual(f.calls,[]);
  f.state.notebooks=[];f.state.trash=[];f.nav.home();f.storage.clear();f.tabStorage.clear();
  await f.nav.connectProject(project);assert.equal(f.view.reference,undefined,'Never auto-pick an unbound historical chat');
  await f.nav.select('unbound');assert.equal(f.nav.current(),'unbound','An intentional user selection is still supported');
  assert.deepEqual(f.calls,[]);
});

test('fresh navigation loads tombstones before restoring saved selection and never creates implicitly',async t=>{
  const f=fixture(t,{trash:[{sessionIds:['first']}],notebooks:['first','second']});
  assert.equal((await f.nav.connectProject(project)).sessionId,'second');assert.deepEqual(f.calls,[]);
  f.nav.dispose();f.view.dispose();f.state.trash=[{sessionIds:['first','second','unbound']}];
  const view=createAnalysisSessionView(f.native),nav=createDshNavigation({...f.ctx,sessions:view},f.api,f.notebookApi);
  try{assert.equal((await nav.connectProject(project)).sessionId,undefined);assert.equal(view.reference,undefined);assert.deepEqual(f.calls,[]);}
  finally{nav.dispose();view.dispose();}
});

test('project-scoped updates and delayed trash reads cannot hide another project or undo a newer deletion',async t=>{
  const f=fixture(t);await f.nav.connectProject(project);
  let release;f.notebookApi.list=async()=>new Promise(resolve=>{release=resolve;});
  const pending=f.nav.select('first');await tick();
  f.nav.setTrashedSessions(['first'],{projectId:'p',activeSessionIds:['second']});release([]);
  await assert.rejects(pending,/回收站/);assert.equal(f.nav.current(),'second');
  f.notebookApi.list=async()=>[];await f.nav.connectProject(second);
  assert.equal(f.nav.setTrashedSessions(['other'],{projectId:'p',activeSessionIds:[]}),false);assert.equal(f.nav.current(),'other');
});

test('semantic-model conversations ignore Notebook trash and do not depend on its service',async t=>{
  const f=fixture(t);await f.nav.connectProject(project);
  f.notebookApi.list=async()=>{throw new Error('回收站离线');};
  await f.nav.setModelProject({id:'model-project'});assert.equal(f.nav.current(),'model');
  f.nav.setTrashedSessions(['model','first'],{activeSessionIds:[]});assert.equal(f.nav.current(),'model');
  assert.deepEqual(f.view.list.getSnapshot().ids,['model']);
});

test('trash failure leaves navigation closed; an explicit new action is the only session creation path',async t=>{
  const f=fixture(t,{saved:null,notebooks:[]});f.notebookApi.list=async()=>{throw new Error('回收站离线');};
  await assert.rejects(f.nav.connectProject(project),/回收站离线/);assert.equal(f.nav.getSnapshot().ready,false);assert.equal(f.view.reference,undefined);assert.deepEqual(f.calls,[]);
  f.notebookApi.list=async()=>[];await f.nav.retry();assert.equal(f.view.reference,undefined);
  await f.nav.newAnalysis();assert.equal(f.nav.current(),'explicit-new');assert.deepEqual(f.calls,['create']);
});

test('Notebook catalog adapter uses authenticated read-only RPC methods with current project scope',async()=>{
  const calls=[],api=createNotebookTrashApi(async(path,options)=>{calls.push({path,options,body:JSON.parse(options.body)});return {ok:true,json:async()=>({ok:true,value:[]})};});
  await api.list('p');await api.bindings('q');
  assert.deepEqual(calls.map(call=>call.body),[{method:'trash.list',args:{projectId:'p'}},{method:'session.notebooks',args:{projectId:'q'}}]);
  assert.ok(calls.every(call=>call.path==='/api/briefer/v1/rpc'&&call.options.credentials==='same-origin'));
});
