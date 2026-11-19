import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {validate} from '../briefer-integration/contracts/index.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {createNotebookSessionResolver} from '../briefer-integration/dsh-adapter/session-owner.mjs';

async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),'session-notebooks-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const documents=new Map(),operations=new Map(),calls=[];
  const adapter={async call(method,args){
    calls.push({method,args});
    if(method==='create'){
      if(operations.has(args.operationId))return operations.get(args.operationId);
      const value={documentId:randomUUID(),revision:'a'.repeat(64),title:args.title,blocks:[],projectId:args.projectId};
      documents.set(value.documentId,value);operations.set(args.operationId,value);return value;
    }
    if(method==='documents')return [...documents.values()].filter(d=>d.projectId===args.projectId);
    if(method==='trash.list')return [];
    if(method==='read'||method==='native.read'){
      const doc=documents.get(args.documentId);
      if(!doc||doc.projectId!==args.projectId)throw Object.assign(new Error('Document not found'),{code:'NOT_FOUND'});
      return doc;
    }
    if(method==='native.context')return {documents:[...documents.values()].map(d=>({...d,id:d.documentId})),dataSources:[]};
    if(method==='rename'){const doc=documents.get(args.documentId);doc.title=args.title;return doc;}
    if(method==='state')return {documents:[...documents.values()]};
    return {documentId:args.documentId,revision:'b'.repeat(64)};
  }};
  const analysis={call:async()=>[{id:'p1',name:'项目一'},{id:'p2',name:'项目二'}]};
  const options={adapter,analysis,draftPath:join(directory,'drafts.json')};
  const service=new BrieferService(options);await service.initialize();t.after(()=>service.dispose());
  return {service,documents,calls,options,adapter};
}

test('concurrent creation creates one notebook per session, and multiple sessions per project',async t=>{
  const {service,documents}=await fixture(t);
  const rows=await Promise.all(Array.from({length:8},()=>service.call('session.notebook',{projectId:'p1',sessionId:'first'})));
  assert.equal(new Set(rows.map(row=>row.documentId)).size,1);assert.equal(documents.size,1);
  const other=await service.call('session.notebook',{projectId:'p1',sessionId:'second'});
  assert.notEqual(other.documentId,rows[0].documentId);assert.equal(documents.size,2);
});
test('bindings persist across process restart and reject a session moved to another project',async t=>{
  const {service,options}=await fixture(t);
  const prior=await service.call('session.notebook',{projectId:'p1',sessionId:'first'});
  const restored=new BrieferService(options);await restored.initialize();t.after(()=>restored.dispose());
  assert.deepEqual(await restored.call('session.notebook',{projectId:'p1',sessionId:'first'}),prior);
  await assert.rejects(restored.call('session.notebook',{projectId:'p2',sessionId:'first'}),{code:'SESSION_PROJECT_MISMATCH'});
});
test('legacy documents are adopted in place and cannot be shared or rebound',async t=>{
  const {service,documents}=await fixture(t);
  const legacy=await service.call('create',{projectId:'p1',title:'历史分析',operationId:'old'});
  const bound=await service.call('session.notebook',{projectId:'p1',sessionId:'first',documentId:legacy.documentId});
  assert.equal(bound.documentId,legacy.documentId);assert.equal(documents.size,1);
  await assert.rejects(service.call('session.notebook',{projectId:'p1',sessionId:'second',documentId:legacy.documentId}),{code:'NOTEBOOK_ALREADY_BOUND'});
  await assert.rejects(service.call('session.notebook',{projectId:'p1',sessionId:'first',documentId:randomUUID()}),{code:'SESSION_NOTEBOOK_CONFLICT'});
  await assert.rejects(service.call('session.notebook',{projectId:'p2',sessionId:'third',documentId:legacy.documentId}),{code:'NOT_FOUND'});
});
test('Agent create reuses its Notebook; list and native context contain only that document',async t=>{
  const {service,documents}=await fixture(t);
  const one=await service.call('session.notebook',{projectId:'p1',sessionId:'first'});
  await service.call('session.notebook',{projectId:'p1',sessionId:'second'});
  const result=await service.call('create',{projectId:'p1',sessionId:'first',title:'新请求',operationId:'new-request'});
  assert.equal(result.documentId,one.documentId);assert.equal(documents.size,2);
  assert.equal(result.title,'新请求');
  const reused=await service.call('create',{projectId:'p1',sessionId:'first',title:'不要覆盖已有名称',operationId:'another-request'});
  assert.equal(reused.title,'新请求');
  const list=await service.call('documents',{projectId:'p1',sessionId:'first'});assert.deepEqual(list.map(d=>d.documentId),[one.documentId]);
  const native=await service.call('native.context',{projectId:'p1',sessionId:'first'});assert.deepEqual(native.documents.map(d=>d.id),[one.documentId]);
});
test('wrong-session reads, writes and view reports fail before changing a document',async t=>{
  const {service,calls}=await fixture(t);
  const one=await service.call('session.notebook',{projectId:'p1',sessionId:'first'});
  const two=await service.call('session.notebook',{projectId:'p1',sessionId:'second'});
  const count=calls.length;
  await assert.rejects(service.call('read',{projectId:'p1',sessionId:'first',documentId:two.documentId}),{code:'SESSION_NOTEBOOK_CONFLICT'});
  await assert.rejects(service.call('write',{projectId:'p1',sessionId:'first',documentId:two.documentId,language:'markdown',source:'wrong',operationId:'wrong',expectedRevision:'a'.repeat(64)}),{code:'SESSION_NOTEBOOK_CONFLICT'});
  assert.equal(calls.length,count);
  const lease=await service.call('view.register',{projectId:'p1',sessionId:'first',documentId:one.documentId});
  await assert.rejects(service.call('view.report',{projectId:'p1',...lease,documentId:two.documentId,dirty:false}),{code:'SESSION_NOTEBOOK_CONFLICT'});
});
test('an old dirty view cannot lose its document identity during migration',async t=>{
  const {service}=await fixture(t);
  const old=await service.call('create',{projectId:'p1',title:'旧草稿',operationId:'old-draft'});
  const lease=await service.call('view.register',{projectId:'p1',documentId:old.documentId});
  await service.call('view.report',{projectId:'p1',...lease,documentId:old.documentId,dirty:true});
  await assert.rejects(service.call('view.register',{projectId:'p1',viewId:lease.viewId}),{code:'VIEW_DOCUMENT_MISMATCH'});
  assert.equal(service.publicViews('p1')[0].documentId,old.documentId);
  const bound=await service.call('session.notebook',{projectId:'p1',sessionId:'migration',documentId:old.documentId});
  const restored=await service.call('view.register',{...bound,viewId:lease.viewId});
  assert.equal(restored.viewId,lease.viewId);assert.equal(service.publicViews('p1')[0].dirty,true);
});

test('offline legacy recovery migrates a sessionless dirty view only to its real bound notebook owner',async t=>{
  const {service}=await fixture(t);
  const old=await service.call('create',{projectId:'p1',title:'旧草稿',operationId:'legacy-offline-draft'});
  const lease=await service.call('view.register',{projectId:'p1',documentId:old.documentId});
  await service.call('view.report',{projectId:'p1',...lease,documentId:old.documentId,dirty:true});
  const bound=await service.call('session.notebook',{projectId:'p1',sessionId:'migration-owner',documentId:old.documentId});
  await assert.rejects(service.call('view.register',{...bound,viewId:lease.viewId,recoverOffline:true}),{code:'VIEW_LEGACY_ACTIVE'});
  assert.equal(service.views.get(lease.viewId).token,lease.viewToken);
  await service.call('session.notebook',{projectId:'p1',sessionId:'different-owner'});
  await assert.rejects(service.call('view.register',{projectId:'p1',sessionId:'different-owner',documentId:old.documentId,viewId:lease.viewId,recoverOffline:true}),{code:'SESSION_NOTEBOOK_CONFLICT'});
  await service.call('view.close',{projectId:'p1',...lease});
  const restored=await service.call('view.register',{...bound,viewId:lease.viewId,recoverOffline:true});
  assert.equal(restored.viewId,lease.viewId);assert.notEqual(restored.viewToken,lease.viewToken);
  assert.equal(service.views.get(lease.viewId).sessionId,'migration-owner');assert.equal(service.views.get(lease.viewId).dirty,true);
  await assert.rejects(service.call('view.report',{projectId:'p1',...lease,documentId:old.documentId,dirty:false}),{code:'VIEW_NOT_FOUND'});
});
test('failed upstream creation leaves no binding and a retry keeps its deterministic operation id',async t=>{
  const {service,adapter,calls}=await fixture(t);
  const original=adapter.call;let failed=true;
  adapter.call=async(method,args)=>{const value=await original(method,args);if(method==='create'&&failed){failed=false;throw new Error('lost response');}return value;};
  await assert.rejects(service.call('session.notebook',{projectId:'p1',sessionId:'first'}),/lost response/);
  assert.deepEqual(await service.call('session.notebooks',{projectId:'p1'}),[]);
  await service.call('session.notebook',{projectId:'p1',sessionId:'first'});
  assert.equal(calls.filter(c=>c.method==='create')[0].args.operationId,calls.filter(c=>c.method==='create')[1].args.operationId);
});
test('host-resolved child session shares its parent Notebook',async t=>{
  const {service}=await fixture(t);service.sessionOwner=async(_project,id)=>id==='child'?'parent':id;
  const parent=await service.call('session.notebook',{projectId:'p1',sessionId:'parent'});
  const child=await service.call('create',{projectId:'p1',sessionId:'child',title:'委派任务',operationId:'child-op'});
  assert.equal(child.documentId,parent.documentId);
});
test('tool identity is injected from the real host session',async()=>{
  let received;
  const tools=createBrieferTools({defineTool:s=>s,project:async()=>({id:'p1'}),service:{call:async(_method,args)=>{received=args;return [];}}});
  await tools.find(tool=>tool.name==='briefer_list_documents').execute({sessionId:'spoofed'},{agent:{session:{header:{id:'real',cwd:'D:/workspace'}}}});
  assert.equal(received.sessionId,'real');
});
test('managed project names cannot escape their directory',()=>{
  for(const title of ['..','../outside','bad/name','bad\\name','CON','abc.'])assert.throws(()=>validate('project.create',{title,operationId:'op'}));
  validate('project.create',{title:'销售分析',operationId:'op'});
});

test('session ownership resolves cold meta and live headers, including nested delegates',async()=>{
  const workspace='D:/work',headers=new Map([
    ['root',{id:'root',cwd:workspace}],
    ['child',{id:'child',cwd:workspace,origin:'subagent',parentSession:'root'}],
    ['grandchild',{id:'grandchild',cwd:workspace,origin:'subagent',parentSession:'child'}],
    ['fork',{id:'fork',cwd:workspace,origin:'fork',parentSession:'root'}],
    ['foreign',{id:'foreign',cwd:'D:/elsewhere'}],
  ]);
  const resolver=createNotebookSessionResolver({sessions:{get:id=>id==='grandchild'?{header:headers.get(id)}:undefined},sessionController:{inspect:async id=>({meta:headers.get(id)})}});
  assert.equal(await resolver({workspace},'grandchild'),'root');
  assert.equal(await resolver({workspace},'root'),'root');
  assert.equal(await resolver({workspace},'fork'),'fork');
  await assert.rejects(resolver({workspace},'foreign'),{code:'SESSION_PROJECT_MISMATCH'});
  await assert.rejects(resolver({workspace},'missing'),{code:'SESSION_PROJECT_MISMATCH'});
});
