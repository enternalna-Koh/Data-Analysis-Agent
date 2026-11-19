import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionLifecycleGuard} from '../briefer-integration/dsh-adapter/session-lifecycle.mjs';
import {createNotebookSessionResolver} from '../briefer-integration/dsh-adapter/session-owner.mjs';
import {inject as deployedInject} from '../dsh-web/profiles/web/local-plugins/graphic-analysis/index.js';
const project={id:'p',workspace:'D:/example'},header=(id,extra={})=>({id,cwd:project.workspace,...extra});
function setup(rows,headers=[]){
  const entries=new Map(rows.map(([h,status])=>[h.id,{session:{header:h},status}]));
  const metadata=new Map([...headers,...rows.map(([h])=>h)].map(h=>[h.id,h]));
  const agents={list:()=>[...entries.values()],get:id=>entries.get(id)};
  const owner=createNotebookSessionResolver({sessions:{get:id=>entries.get(id)?.session},sessionController:{inspect:async id=>({meta:metadata.get(id)})}});
  return createSessionLifecycleGuard({agents},owner);
}
test('idle and cold sessions may be trashed, but a live running owner is rejected',async()=>{
  await setup([])(project,'cold');await setup([[header('s'),'idle']])(project,'s');
  await assert.rejects(setup([[header('s'),'running']])(project,'s'),{code:'SESSION_RUNNING'});
});
test('nested running delegates block their durable parent, including cold ancestors',async()=>{
  const parent=header('parent'),child=header('child',{origin:'subagent',parentSession:'parent'}),grandchild=header('grandchild',{origin:'subagent',parentSession:'child'});
  await assert.rejects(setup([[grandchild,'running']],[parent,child])(project,'parent'),{code:'SESSION_RUNNING'});
});
test('independent forks, other sessions and other workspaces do not block the target',async()=>{
  const guard=setup([[header('fork',{origin:'fork',parentSession:'parent'}),'running'],[header('other'),'running'],[header('foreign',{cwd:'D:/other'}),'running']],[header('parent')]);
  await guard(project,'parent');await assert.rejects(guard(project,'fork'),{code:'SESSION_RUNNING'});
});
test('unavailable registry, unknown status and unresolvable delegate ownership fail closed',async()=>{
  await assert.rejects(createSessionLifecycleGuard({},async()=> 's')(project,'s'),{code:'SESSION_STATUS_UNAVAILABLE'});
  await assert.rejects(setup([[header('s'),'unknown']])(project,'s'),{code:'SESSION_STATUS_UNAVAILABLE'});
  await assert.rejects(setup([[header('child',{origin:'subagent',parentSession:'missing'}),'running']])(project,'parent'),{code:'SESSION_STATUS_UNAVAILABLE'});
  const controller=new AbortController();controller.abort();await assert.rejects(setup([])(project,'s',{signal:controller.signal}),{name:'AbortError'});
});
test('installed host plugin declares the Agent registry before constructing its lifecycle guard',async()=>{
  // Cordis checks service access when the helper destructures ctx.agents, before
  // a user requests deletion. Exercise that boundary with the shipped metadata.
  const scopedContext=declared=>new Proxy({agents:{list:()=>[],get:()=>undefined}},{get(target,key){
    if(key in target&&!declared.includes(key))throw new Error(`cannot get property "${key}" without inject`);
    return target[key];
  }});
  assert.throws(()=>createSessionLifecycleGuard(scopedContext(deployedInject.filter(name=>name!=='agents')),async()=> 'cold'),/without inject/);
  const guard=createSessionLifecycleGuard(scopedContext(deployedInject),async()=> 'cold');
  await guard(project,'cold');
});
