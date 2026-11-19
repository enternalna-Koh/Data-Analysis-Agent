import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

// Execute the shipped plugin; replace only the browser's ESM transport boundary.
const source=(await readFile(new URL('../integrations/dsh-plugins/graphic-analysis/client.js',import.meta.url),'utf8')).replaceAll('import(', '__import(');
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}};
function fixture({href='http://localhost/',moduleLoader=()=>new Promise(()=>{}),navigation}={}){
  const cells=[],effects=[],pending=[],timers=new Map(),imports=[],selected=[],dispatched=[],registeredEffects=new Map();
  let cursor=0,serial=0,plugin,Panel,eventListener;
  const React={
    createElement:(type,props,...children)=>({type,props:props??{},children:children.flat().filter(value=>value!==false&&value!=null)}),
    useState(initial){const id=cursor++;if(!(id in cells))cells[id]=typeof initial==='function'?initial():initial;return [cells[id],value=>{cells[id]=typeof value==='function'?value(cells[id]):value}]},
    useRef(initial){const id=cursor++;return cells[id]??=( {current:initial})},
    useEffect(effect,deps){const id=cursor++,old=effects[id];if(!old||deps.some((value,i)=>value!==old.deps[i]))pending.push(()=>{old?.cleanup?.();effects[id]={deps,cleanup:effect()}})},
    useSyncExternalStore:()=>{}
  };
  const window={location:{href},__ModuleLoader__:{load:definition=>{plugin=definition.factory(()=>React)}},dispatchEvent:event=>dispatched.push(event)};
  vm.runInNewContext(source,{window,URL,console,Promise,Date,CustomEvent,AbortController,
    document:{body:{}},HTMLElement:class{},
    setTimeout:(fn,ms)=>{const id=++serial;timers.set(id,{fn,ms});return id},clearTimeout:id=>timers.delete(id),
    __import:async url=>{imports.push(url);if(url==='/api/briefer/v1/assets/events.js')return {notebookEvents:{subscribe:fn=>{eventListener=fn;return ()=>{eventListener=null}}}};
      if(url.endsWith('/tab-navigation.js'))return navigation;return moduleLoader(url)}
  });
  const ctx={sessions:{},workspaces:{},remote:{},conversation:{},layout:{selectPanel:id=>selected.push(id)},
    effect:(fn,label)=>{registeredEffects.set(label,fn)},
    slots:{inject:(_name,fn)=>{const result=fn();if(result?.next)for(const _ of result){}},register:(entry,component)=>{if(entry.name==='main')Panel=component;return ()=>{}}}
  };
  plugin.apply(ctx);
  return {imports,selected,dispatched,registeredEffects,
    render(){cursor=0;const tree=Panel({});while(pending.length)pending.shift()();return tree},
    timeout(){for(const [id,timer] of [...timers])if(timer.ms===25000){timers.delete(id);timer.fn()}},
    unmount(){for(const effect of effects)effect?.cleanup?.()},
    event:async value=>eventListener(value)};
}
function find(node,predicate){if(node&&typeof node==='object'){if(predicate(node))return node;for(const child of node.children??[]){const match=find(child,predicate);if(match)return match}}}
function workspaceModule(){let created=0;const view={clear(){},list:{},reference:{sessionId:'owner'}};return {get created(){return created},createAnalysisSessionView(){created++;return view},createWorkspace(){return function Workspace(){}}}}

test('a stalled workbench import becomes a retryable error; late imports cannot install a second session view',async()=>{
  const first=deferred(),second=deferred(),firstModule=workspaceModule(),secondModule=workspaceModule();let attempts=0;
  const app=fixture({moduleLoader:()=>++attempts===1?first.promise:second.promise});
  assert.ok(find(app.render(),node=>node.props.role==='status'));
  app.timeout();await turn();let tree=app.render();
  assert.ok(find(tree,node=>node.props.role==='alert'));
  const retry=find(tree,node=>node.type==='button');assert.equal(retry.children[0],'重新加载工作台');
  retry.props.onClick();app.render();await turn();
  assert.equal(attempts,2);assert.match(app.imports[1],/workspace\.js\?retry=/);
  first.resolve(firstModule);await turn();assert.equal(firstModule.created,0);
  second.resolve(secondModule);await turn();tree=app.render();
  assert.equal(secondModule.created,1);assert.ok(find(tree,node=>node.props.Workspace));assert.equal(find(tree,node=>node.props.role==='alert'),undefined);
  app.unmount();
});

test('failed imports can retry and a completed import cancels the timeout',async()=>{
  let attempts=0;const module=workspaceModule();
  const app=fixture({moduleLoader:()=>++attempts===1?Promise.reject(new Error('offline')):Promise.resolve(module)});
  app.render();await turn();const tree=app.render();assert.ok(find(tree,node=>node.props.role==='alert'));
  find(tree,node=>node.type==='button').props.onClick();app.render();await turn();app.timeout();await turn();
  assert.ok(find(app.render(),node=>node.props.Workspace));assert.equal(module.created,1);app.unmount();
});

test('a notebook deep link opens only the panel; document authorization stays in Workspace',()=>{
  const app=fixture({href:'http://localhost/?analysis=notebook&projectId=untrusted&documentId=untrusted'});
  app.registeredEffects.get('graphic-analysis: notebook link')();
  assert.deepEqual(app.selected,['graphic-analysis']);assert.deepEqual(app.dispatched,[]);
});

test('a broadcast is filtered before panel navigation and does not directly open a document',async()=>{
  let allowed=false,read=0;
  const app=fixture({moduleLoader:()=>workspaceModule(),navigation:{readConfirmedTabContext:()=>{read++;return {projectId:'current',sessionId:'owner'}},notebookEventForTab:()=>allowed}});
  app.render();await turn();
  const dispose=app.registeredEffects.get('Briefer notebook navigation')();await turn();
  await app.event({type:'open',projectId:'other',documentId:'other'});assert.equal(read,1);assert.deepEqual(app.selected,[]);assert.deepEqual(app.dispatched,[]);
  allowed=true;await app.event({type:'open',projectId:'current',documentId:'bound'});
  assert.deepEqual(app.selected,['graphic-analysis']);assert.equal(app.dispatched.length,1);assert.equal(app.dispatched[0].type,'briefer-open');
  app.unmount();await app.event({type:'open',projectId:'current',documentId:'bound'});
  assert.equal(app.selected.length,1,'a remembered binding cannot pull an unmounted page back into analysis');dispose();
});

test('a stale async navigation import cannot reopen a disposed plugin',async()=>{
  const load=deferred();const app=fixture({navigation:load.promise});
  const dispose=app.registeredEffects.get('Briefer notebook navigation')();await turn();
  const handling=app.event({type:'open'});dispose();load.resolve({readConfirmedTabContext:()=>({}),notebookEventForTab:()=>true});await handling;
  assert.deepEqual(app.selected,[]);assert.deepEqual(app.dispatched,[]);
});
