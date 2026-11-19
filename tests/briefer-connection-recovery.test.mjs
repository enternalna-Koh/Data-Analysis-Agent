import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import vm from 'node:vm';

const root=resolve(import.meta.dirname,'..');
const {build}=createRequire(resolve(root,'graphic-walker/package.json'))('esbuild');
const built=await build({entryPoints:[resolve(root,'briefer-integration/native-ui/runtime.ts')],bundle:true,write:false,format:'cjs',platform:'node',plugins:[{name:'runtime-boundaries',setup(b){
  b.onResolve({filter:/^(yjs|y-protocols\/awareness|dexie|@briefer\/editor|\/api\/)/},a=>({path:a.path,namespace:'stub'}));
  b.onLoad({filter:/.*/,namespace:'stub'},a=>({contents:a.path==='dexie'?'export default class Dexie {version(){return {stores(){}}}}':a.path==='yjs'?'export class Doc {}':a.path==='y-protocols/awareness'?'export class Awareness {}':a.path==='@briefer/editor'?'export const isDirty=()=>false,setDirty=()=>{};':'export const notebookEvents={subscribe(){return ()=>{}}};'}));
}}]});
function browserLocks(){
  const held=new Map();
  return {held,request(name,options,callback){
    assert.equal(options.ifAvailable,true);assert.equal(options.mode,'exclusive');
    return Promise.resolve().then(async()=>{
      if(held.has(name))return callback(null);
      const token=Symbol(name);held.set(name,token);
      try{return await callback({name});}finally{if(held.get(name)===token)held.delete(name);}
    });
  }};
}
function setup(options={},shared={}){
  const requests=shared.requests??[],leases=shared.leases??new Map(),storage=shared.storage??new Map(),views=shared.views??new Map(),server=shared.server??{seq:0},locks=Object.hasOwn(shared,'locks')?shared.locks:browserLocks();let reportError;
  const module={exports:{}};
  const fetch=async(_url,options)=>{const {method,args}=JSON.parse(options.body);requests.push({method,args});let value,error;
    if(method==='view.register'&&server.failRegistration)error={code:'REGISTRATION_UNAVAILABLE',message:'registration unavailable'};
    else if(method==='view.register'&&args.recoverOffline&&args.viewId&&views.get(args.viewId)?.legacyActive)error={code:'VIEW_LEGACY_ACTIVE',message:'旧页面仍有未保存草稿，请先保存或关闭后等待 30 秒恢复。',details:{dirty:views.get(args.viewId).dirty}};
    else if(method==='view.register'){const viewId=args.viewId&&leases.has(args.viewId)?args.viewId:`view-${++server.seq}`,viewToken=`token-${++server.seq}`;leases.set(viewId,viewToken);views.set(viewId,{documentId:args.documentId??null,dirty:views.get(viewId)?.dirty??false});value={viewId,viewToken};}
    else if(args.viewId&&leases.get(args.viewId)!==args.viewToken)error={code:'VIEW_NOT_FOUND',message:'笔记本面板连接已失效'};
    else if(method==='native.context'&&server.invalidateContext){server.invalidateContext--;leases.delete(args.viewId);error={code:'VIEW_NOT_FOUND',message:'笔记本面板连接已失效'};}
    else if(method.startsWith('view.')){if(reportError)error=typeof reportError==='function'?reportError(args):reportError;if(!error){if(method==='view.report')views.set(args.viewId,{documentId:args.documentId,dirty:args.dirty});if(method==='view.close'&&!views.get(args.viewId)?.dirty){leases.delete(args.viewId);views.delete(args.viewId);}value={reported:true};}}
    else value={workspaceId:'workspace',documents:[],dataSources:[],environment:{}};
    return {json:async()=>error?{ok:false,error}:{ok:true,value}};
  };
  vm.runInNewContext(built.outputFiles[0].text,{module,exports:module.exports,console,fetch,AbortSignal,setInterval,clearInterval,setTimeout,clearTimeout,navigator:{locks},sessionStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}});
  const runtime=new module.exports.Runtime({projectId:'project',sessionId:'session',...options});
  return {runtime,leases,requests,storage,views,locks,environment:{leases,requests,views,server,locks},setReportError:error=>{reportError=error}};
}

test('copied session storage allocates a new view before registration and never rotates the original tab token',async()=>{
  const first=setup({documentId:'document-a'});await first.runtime.start();clearInterval(first.runtime.timer);
  const original={...first.runtime.view};
  const second=setup({documentId:'document-b'},{...first.environment,storage:new Map(first.storage)});await second.runtime.start();clearInterval(second.runtime.timer);
  assert.notEqual(second.runtime.view.viewId,original.viewId);
  assert.equal(first.leases.get(original.viewId),original.viewToken,'the first tab must stay valid throughout the second start');
  assert.equal(first.requests.filter(q=>q.method==='view.register').at(-1).args.viewId,undefined);
  assert.equal(first.views.get(original.viewId).documentId,'document-a');
  assert.equal(first.views.get(second.runtime.view.viewId).documentId,'document-b');
  await first.runtime.rpc('view.report',{documentId:'document-a',dirty:true});
  const secondView={...second.runtime.view};second.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(first.leases.get(original.viewId),original.viewToken);
  assert.equal(first.views.get(original.viewId).dirty,true);
  assert.equal(first.leases.has(secondView.viewId),false);
  first.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(first.locks.held.size,0);
});

test('reload reacquires an abandoned dirty view and stale old-page close or report cannot change the new lease',async()=>{
  const first=setup({documentId:'document-a'});await first.runtime.start();clearInterval(first.runtime.timer);
  await first.runtime.rpc('view.report',{documentId:'document-a',dirty:true});
  const prior={...first.runtime.view};
  // Page termination releases its Web Locks; persisted storage and dirty state survive.
  await first.runtime.viewOwner.release();
  const reloaded=setup({documentId:'document-a'},{...first.environment,storage:first.storage});await reloaded.runtime.start();clearInterval(reloaded.runtime.timer);
  assert.equal(reloaded.runtime.view.viewId,prior.viewId);assert.notEqual(reloaded.runtime.view.viewToken,prior.viewToken);
  assert.equal(first.views.get(prior.viewId).dirty,true,'registering a restored view must not clear the unread draft');
  await assert.rejects(first.runtime.rpc('view.report',{documentId:'document-a',dirty:false}),{code:'VIEW_NOT_FOUND'});
  await assert.rejects(first.runtime.rpc('view.close'),{code:'VIEW_NOT_FOUND'});
  assert.equal(first.views.get(prior.viewId).dirty,true);
  assert.equal(first.leases.get(prior.viewId),reloaded.runtime.view.viewToken);
  reloaded.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(first.locks.held.size,0);
});

test('startup recovers one invalidated token before its heartbeat exists and retains the intended document',async()=>{
  const f=setup({documentId:'document-a'});f.environment.server.invalidateContext=1;
  await f.runtime.start();clearInterval(f.runtime.timer);
  const registrations=f.requests.filter(q=>q.method==='view.register');
  assert.equal(registrations.length,2);assert.equal(registrations[1].args.viewId,undefined);
  assert.equal(registrations[1].args.documentId,'document-a');
  assert.equal(f.locks.held.size,1,'the invalid lease must release its lock');
  assert.equal(f.requests.some(q=>['native.sync','write','run'].includes(q.method)),false);
  f.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.locks.held.size,0);
});

test('missing browser ownership support preserves the recovery pointer and never steals an existing view',async()=>{
  const f=setup({}, {locks:null});await f.runtime.start();clearInterval(f.runtime.timer);const prior={...f.runtime.view};
  const other=setup({}, {...f.environment,storage:new Map(f.storage)});
  const before=f.requests.length;
  await assert.rejects(other.runtime.start(),{code:'VIEW_OWNERSHIP_UNAVAILABLE'});
  assert.equal(f.requests.length,before);assert.equal(f.leases.get(prior.viewId),prior.viewToken);
  assert.equal(other.storage.get(other.runtime.viewKey),prior.viewId);
  f.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
});

test('simultaneous reload and copied-tab starts let only one page restore the shared recovery pointer',async()=>{
  const old=setup({documentId:'document-a'});await old.runtime.start();clearInterval(old.runtime.timer);const prior={...old.runtime.view};await old.runtime.viewOwner.release();
  const first=setup({documentId:'document-a'},{...old.environment,storage:new Map(old.storage)});
  const second=setup({documentId:'document-a'},{...old.environment,storage:new Map(old.storage)});
  const before=old.requests.length;
  await Promise.all([first.runtime.start(),second.runtime.start()]);clearInterval(first.runtime.timer);clearInterval(second.runtime.timer);
  const registrations=old.requests.slice(before).filter(q=>q.method==='view.register');
  assert.equal(registrations.filter(q=>q.args.viewId===prior.viewId).length,1);
  assert.equal(registrations.filter(q=>q.args.viewId===undefined).length,1);
  assert.notEqual(first.runtime.view.viewId,second.runtime.view.viewId);
  assert.equal(old.leases.get(first.runtime.view.viewId),first.runtime.view.viewToken);
  assert.equal(old.leases.get(second.runtime.view.viewId),second.runtime.view.viewToken);
  first.runtime.dispose();second.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(old.locks.held.size,0);
});

test('failed restoration releases ownership without discarding its pointer or clearing a dirty lease',async()=>{
  const old=setup({documentId:'document-a'});await old.runtime.start();clearInterval(old.runtime.timer);
  await old.runtime.rpc('view.report',{documentId:'document-a',dirty:true});const prior={...old.runtime.view};await old.runtime.viewOwner.release();
  const next=setup({documentId:'document-a'},{...old.environment,storage:old.storage});old.environment.server.failRegistration=true;
  await assert.rejects(next.runtime.start(),{code:'REGISTRATION_UNAVAILABLE'});
  assert.equal(old.locks.held.size,0);assert.equal(old.storage.get(old.runtime.viewKey),prior.viewId);
  assert.equal(old.leases.get(prior.viewId),prior.viewToken);assert.equal(old.views.get(prior.viewId).dirty,true);
  old.environment.server.failRegistration=false;await next.runtime.start();clearInterval(next.runtime.timer);
  assert.equal(next.runtime.view.viewId,prior.viewId);
  next.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
});

test('startup lease recovery is bounded and failed mounting releases its fresh browser lock',async()=>{
  const f=setup({documentId:'document-a'});f.environment.server.invalidateContext=2;
  await assert.rejects(f.runtime.start(),{code:'VIEW_NOT_FOUND'});
  assert.equal(f.requests.filter(q=>q.method==='view.register').length,2);
  // The mount boundary disposes a failed Runtime instead of silently retrying forever.
  f.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.locks.held.size,0);
});

test('an active pre-upgrade tab without a browser lock cannot be seized by a new page',async()=>{
  const f=setup({documentId:'document-a'}),legacyId='legacy-unlocked';
  f.storage.set(f.runtime.viewKey,legacyId);f.leases.set(legacyId,'legacy-token');f.views.set(legacyId,{documentId:'document-a',dirty:false,legacyActive:true});
  await f.runtime.start();clearInterval(f.runtime.timer);
  const registrations=f.requests.filter(q=>q.method==='view.register');
  assert.equal(registrations[0].args.recoverOffline,true);assert.equal(registrations[0].args.viewId,legacyId);
  assert.equal(registrations[1].args.viewId,undefined);
  assert.notEqual(f.runtime.view.viewId,legacyId);assert.equal(f.leases.get(legacyId),'legacy-token');
  assert.equal(f.storage.get(`${f.runtime.viewKey}:legacy-recovery`),legacyId);
  assert.equal(f.storage.get(f.runtime.viewOwnerKey),f.runtime.view.viewId);
  f.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
});

test('an active dirty legacy view keeps its pointer until the old page is offline, then reload restores its dirty lease',async()=>{
  const f=setup({documentId:'document-a'}),legacyId='legacy-dirty';
  f.storage.set(f.runtime.viewKey,legacyId);f.leases.set(legacyId,'legacy-token');f.views.set(legacyId,{documentId:'document-a',dirty:true,legacyActive:true});
  await assert.rejects(f.runtime.start(),{code:'VIEW_LEGACY_ACTIVE'});
  assert.equal(f.storage.get(f.runtime.viewKey),legacyId);assert.equal(f.storage.get(f.runtime.viewOwnerKey),undefined);
  assert.equal(f.leases.get(legacyId),'legacy-token');assert.equal(f.views.get(legacyId).dirty,true);assert.equal(f.locks.held.size,0);
  assert.equal(f.requests.filter(q=>q.method==='view.register').length,1,'do not create an additional dirty lease while legacy recovery is blocked');
  f.views.get(legacyId).legacyActive=false;
  await f.runtime.start();clearInterval(f.runtime.timer);
  assert.equal(f.runtime.view.viewId,legacyId);assert.notEqual(f.runtime.view.viewToken,'legacy-token');
  assert.equal(f.views.get(legacyId).dirty,true);assert.equal(f.storage.get(f.runtime.viewOwnerKey),legacyId);
  f.runtime.dispose();await new Promise(resolve=>setImmediate(resolve));
});
test('server restart reconnects the view while preserving dirty drafts and revisions',async()=>{
  const {runtime:r,leases,requests}=setup();await r.start();clearInterval(r.timer);
  r.activeId='document';r.route='/documents/document/notebook/edit';const draft={dirty:true,revision:'revision-7'};r.docs.set('document',draft);
  leases.clear();r.error='笔记本面板连接已失效';await Promise.all([r.report(),r.report()]);
  assert.equal(r.error,'');assert.equal(r.docs.get('document'),draft);assert.equal(draft.dirty,true);
  assert.equal(requests.filter(q=>q.method==='view.register').length,2);
  const last=requests.at(-1);assert.equal(last.method,'view.report');assert.equal(last.args.dirty,true);assert.equal(last.args.displayedRevision,'revision-7');
  assert.equal(requests.some(q=>['run','native.sync','write'].includes(q.method)),false);
});
test('duplicated tabs recover without invalidating the other tab lease',async()=>{
  const {runtime:r,leases,requests}=setup();await r.start();clearInterval(r.timer);const other={...r.view,viewToken:'other-tab-token'};leases.set(other.viewId,other.viewToken);
  await r.report();assert.notEqual(r.view.viewId,other.viewId);assert.equal(leases.get(other.viewId),other.viewToken);
  assert.equal(requests.filter(q=>q.method==='view.register').at(-1).args.viewId,undefined);
});
test('draft conflicts stay visible and never trigger lease recovery',async()=>{
  const {runtime:r,requests,setReportError}=setup();await r.start();clearInterval(r.timer);setReportError({code:'DRAFT_CONFLICT',message:'unsaved draft conflict'});
  await assert.rejects(r.report(),e=>e.code==='DRAFT_CONFLICT');assert.equal(requests.filter(q=>q.method==='view.register').length,1);
});
test('slow context refreshes are coalesced and disposed runtimes do not reconnect',async()=>{
  const {runtime:r,requests,leases}=setup();await r.start();clearInterval(r.timer);requests.length=0;
  await Promise.all([r.refresh(),r.refresh(),r.refresh()]);assert.equal(requests.filter(q=>q.method==='native.context').length,1);
  leases.clear();r.closed=true;await r.report();await r.reconnectView();assert.equal(requests.filter(q=>q.method==='view.register').length,0);
});

test('reload restores and flushes the local draft before its first view report',async()=>{
  const id='11223344-1122-3344-5566-112233445566';
  const {runtime:r,requests,setReportError}=setup({documentId:id});await r.start();clearInterval(r.timer);
  let serverDirty=true,loaded=false,saved=false,release;
  const ready=new Promise(resolve=>{release=resolve});
  setReportError(args=>{if(args.documentId!==id&&serverDirty)return {code:'DRAFT_CONFLICT',message:'先保存当前笔记本草稿再切换'};serverDirty=args.dirty;});
  const draft={ready,dirty:false,revision:'restored',error:null,published:false,async flush(){await ready;if(this.dirty){assert.ok(loaded);saved=true;this.dirty=false;await r.report();}}};
  r.getDocument=target=>{assert.equal(target,id);r.docs.set(id,draft);return draft};
  const opening=r.open(id);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.filter(q=>q.method==='view.report').length,0);
  assert.equal(serverDirty,true,'Startup must not mark an unread draft clean');
  loaded=true;draft.dirty=true;release();await opening;
  assert.equal(saved,true);assert.equal(r.activeId,id);assert.equal(serverDirty,false);
  const reports=requests.filter(q=>q.method==='view.report');
  assert.equal(reports.length,1);assert.equal(reports[0].args.documentId,id);assert.equal(reports[0].args.displayedRevision,'restored');
});

test('a failed draft restoration keeps the lease dirty and does not report an empty document',async()=>{
  const id='11223344-1122-3344-5566-112233445566';
  const {runtime:r,requests}=setup({documentId:id});await r.start();clearInterval(r.timer);
  const error=Object.assign(new Error('local draft conflicts with server revision'),{code:'DRAFT_VERSION_CONFLICT'});
  const draft={ready:Promise.resolve(),dirty:true,error,published:false,destroy(){throw Error('Dirty draft must be retained')}};
  r.getDocument=()=>{r.docs.set(id,draft);return draft};
  await assert.rejects(r.open(id),e=>e===error);await r.report();
  assert.equal(r.docs.get(id),draft);assert.equal(draft.dirty,true);
  assert.equal(requests.filter(q=>q.method==='view.report').length,0);
});

test('after restoration, an explicit return to the empty picker reports a real clean transition',async()=>{
  const id='11223344-1122-3344-5566-112233445566';
  const {runtime:r,requests}=setup({documentId:id});await r.start();clearInterval(r.timer);
  const draft={ready:Promise.resolve(),dirty:false,error:null,revision:'saved',published:false,async flush(){}};
  r.getDocument=()=>{r.docs.set(id,draft);return draft};
  await r.open(id);requests.length=0;await r.open('');
  assert.equal(r.activeId,'');assert.equal(requests.at(-1).method,'view.report');
  assert.equal(requests.at(-1).args.documentId,null);assert.equal(requests.at(-1).args.dirty,false);
});
