import test from 'node:test';
import assert from 'node:assert/strict';
import {createTabNavigation,readConfirmedTabContext,readNotebookDestination,notebookUrl,notebookEventForTab,resolveNotebookDestination} from '../graphic-analysis/dsh-adapter/tab-navigation.mjs';
import {createDshNavigation} from '../graphic-analysis/dsh-adapter/navigation.mjs';
import {createAnalysisSessionView} from '../graphic-analysis/dsh-adapter/session-view.mjs';

function storage(seed=[]){const map=new Map(seed);return {getItem:key=>map.get(key)??null,setItem:(key,value)=>map.set(key,String(value)),removeItem:key=>map.delete(key)};}
const p={id:'project-a',workspace:'D:/a'},q={id:'project-b',workspace:'D:/b'};
const first={projectId:p.id,sessionId:'session-a1',documentId:'doc-a1'},second={projectId:q.id,sessionId:'session-b1',documentId:'doc-b1'};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function navigationFixture(tab,overrides={}){
  const ids=['session-a1','session-a2','session-b1'],list={ids,byId:Object.fromEntries(ids.map(id=>[id,{id,cwd:id==='session-b1'?q.workspace:p.workspace,projectionValues:{agentPreset:'data-analyst'}}])),projectionsBySession:{}};
  const native={list:{getSnapshot:()=>list,subscribe:()=>()=>{}},retain:sessionId=>({sessionId,ready:Promise.resolve(),release(){}}),refresh:async()=>{},create(){throw new Error('Opening existing Notebooks must not create sessions');}};
  const view=createAnalysisSessionView(native);
  const notebooks={list:async()=>[],bindings:async id=>ids.filter(s=>(s==='session-b1'?q.id:p.id)===id).map(sessionId=>({sessionId,documentId:sessionId.replace('session','doc')})),...overrides};
  const nav=createDshNavigation({sessions:view,workspaces:{list:{getSnapshot:()=>({items:[{workspaceId:'wa',path:p.workspace},{workspaceId:'wb',path:q.workspace}]})}},remote:{},layout:{selectPanel(){}}},{list:async()=>[]},notebooks,tab);
  return {nav,view,notebooks,close(){nav.dispose();view.dispose();}};
}

test('separate tabs restore their own projects, sessions and document bindings after shared recent selection changes',async()=>{
  const recent=storage(),a=storage(),b=storage();
  const tabA=createTabNavigation({storage:a,legacy:recent}),tabB=createTabNavigation({storage:b,legacy:recent});
  for(const [tab,target]of [[tabA,first],[tabB,second]]){tab.rememberProject(target.projectId);tab.rememberSession('analysis-conversation:'+target.projectId,target.sessionId);tab.rememberContext(target);}
  assert.equal(recent.getItem('analysis-current-project'),q.id);
  const restoredA=createTabNavigation({storage:a,legacy:recent}),restoredB=createTabNavigation({storage:b,legacy:recent});
  assert.equal(restoredA.project(),p.id);assert.equal(restoredB.project(),q.id);
  assert.deepEqual(readConfirmedTabContext(a),first);assert.deepEqual(restoredB.context(),second);
  const fa=navigationFixture(restoredA),fb=navigationFixture(restoredB);
  try{await Promise.all([fa.nav.connectProject(p),fb.nav.connectProject(q)]);assert.equal(fa.nav.current(),first.sessionId);assert.equal(fb.nav.current(),second.sessionId);}finally{fa.close();fb.close();}
});

test('two tabs in the same project keep different selected sessions across reloads',async()=>{
  const recent=storage(),a=storage(),b=storage(),tabA=createTabNavigation({storage:a,legacy:recent}),tabB=createTabNavigation({storage:b,legacy:recent});
  tabA.rememberSession('analysis-conversation:'+p.id,'session-a1');tabB.rememberSession('analysis-conversation:'+p.id,'session-a2');
  const fa=navigationFixture(createTabNavigation({storage:a,legacy:recent})),fb=navigationFixture(createTabNavigation({storage:b,legacy:recent}));
  try{await fa.nav.connectProject(p);await fb.nav.connectProject(p);assert.equal(fa.nav.current(),'session-a1');assert.equal(fb.nav.current(),'session-a2');await fb.nav.select('session-a1');assert.equal(fa.nav.current(),'session-a1');assert.equal(tabA.session('analysis-conversation:'+p.id),'session-a1');}finally{fa.close();fb.close();}
});

test('recent legacy preferences migrate once per tab and do not overwrite its confirmed scope',()=>{
  const recent=storage([['analysis-current-project',p.id]]),own=storage(),tab=createTabNavigation({storage:own,legacy:recent});
  assert.equal(tab.project(),p.id);recent.setItem('analysis-current-project',q.id);assert.equal(tab.project(),p.id);
  assert.equal(readConfirmedTabContext(own),null,'Preferences alone are not a confirmed Notebook binding');
  tab.rememberContext(first);tab.clearContext();assert.equal(readConfirmedTabContext(own),null);
});

test('Notebook URLs contain only navigation IDs and must match authenticated active catalogs',async()=>{
  const url=notebookUrl(first,'http://127.0.0.1:3091/?token=secret&other=discarded');
  assert.equal(new URL(url).pathname,'/');assert.equal(new URL(url).searchParams.has('token'),false);assert.deepEqual(readNotebookDestination(url),first);
  assert.equal(readNotebookDestination('http://localhost:3091/'),null);
  assert.throws(()=>readNotebookDestination('http://localhost:3091/?analysis=notebook&projectId=a'),/不完整/);
  const calls=[],read=async(method,args)=>{calls.push({method,args});return method==='documents'?[{documentId:first.documentId}]:method==='session.notebooks'?[first]:[];};
  assert.deepEqual((await resolveNotebookDestination(first,[p,q],read)).destination,first);
  assert.deepEqual(calls.map(c=>c.method),['documents','session.notebooks','trash.list']);assert.ok(calls.every(c=>c.args.projectId===p.id));
  calls.length=0;await assert.rejects(resolveNotebookDestination({...first,projectId:'unlisted'},[p,q],read),/无权/);assert.equal(calls.length,0);
  await assert.rejects(resolveNotebookDestination({...first,sessionId:second.sessionId},[p,q],read),/绑定不一致/);
  await assert.rejects(resolveNotebookDestination(first,[p],async(method,args)=>method==='trash.list'?[{sessionIds:[first.sessionId]}]:read(method,args)),/回收站/);
});

test('broadcast opens cannot navigate a different tab, project, session or Notebook',()=>{
  assert.equal(notebookEventForTab({...first,type:'open'},first),true);
  assert.equal(notebookEventForTab({projectId:first.projectId,documentId:first.documentId},first),true);
  for(const event of [second,{...first,sessionId:'another'},{...first,documentId:'another'},{...first,targetViewId:'another-view'}])assert.equal(notebookEventForTab(event,first),false);
  assert.equal(notebookEventForTab(first,null),false);
});

test('a delayed project connection cannot overwrite a newer project or return its workspace identity',async()=>{
  let release;
  const tab=createTabNavigation({storage:storage(),legacy:storage()}),f=navigationFixture(tab,{list:async id=>id===p.id?new Promise(resolve=>{release=resolve;}):[]});
  try{
    const pending=f.nav.connectProject(p);await tick();
    const latest=await f.nav.connectProject(q);assert.deepEqual(latest,{sessionId:'session-b1',projectId:q.id,workspaceId:'wb'});
    release([]);await assert.rejects(pending,{name:'AbortError'});assert.equal(f.nav.current(),'session-b1');assert.equal(f.nav.getSnapshot().projectId,q.id);
  }finally{f.close();}
});

test('explicit deep-link session selection fails closed instead of opening or creating a different Notebook',async()=>{
  const f=navigationFixture(createTabNavigation({storage:storage(),legacy:storage()}));
  try{
    assert.equal((await f.nav.connectProject(p,{sessionId:'session-a2'})).sessionId,'session-a2');
    await assert.rejects(f.nav.connectProject(p,{sessionId:'session-b1'}),/不属于/);assert.equal(f.view.reference,undefined);
    await assert.rejects(f.nav.connectProject(p,{sessionId:'missing'}),/不属于/);assert.equal(f.view.reference,undefined);
  }finally{f.close();}
});
