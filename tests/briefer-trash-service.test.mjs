import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {validate} from '../briefer-integration/contracts/index.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
const fail=code=>Object.assign(new Error(code),{code});
async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),'notebook-trash-service-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const documents=new Map(),calls=[],receipts=new Map();let createGate;
  const adapter={async call(method,args){
    calls.push({method,args});
    if(method==='create'){
      if(createGate)await createGate();
      const value={projectId:args.projectId,documentId:randomUUID(),title:args.title,revision:hash(args.operationId),deletedAt:null,blocks:[{source:'analysis',outputs:['fixed-output']}],file:'immutable-source'};
      documents.set(value.documentId,value);return structuredClone(value);
    }
    if(method==='trash.list'||method==='documents')return [...documents.values()].filter(d=>d.projectId===args.projectId&&(method==='trash.list'?!!d.deletedAt:!d.deletedAt)).map(d=>({...structuredClone(d),kind:'notebook'}));
    const doc=documents.get(args.documentId);
    if(!doc||doc.projectId!==args.projectId)throw fail('DOCUMENT_NOT_FOUND');
    if(method==='read'||method==='native.read'){if(doc.deletedAt)throw fail('NOTEBOOK_TRASHED');return structuredClone(doc);}
    if(method==='trash.state')return {...structuredClone(doc),kind:'notebook'};
    if(method==='trash'||method==='restore'){
      const fingerprint=JSON.stringify({method,args}),prior=receipts.get(args.operationId);
      if(prior){if(prior!==fingerprint)throw fail('OPERATION_ID_REUSED');return {...structuredClone(doc),kind:'notebook',duplicate:true};}
      if(doc.revision!==args.expectedRevision)throw fail('VERSION_CONFLICT');
      doc.deletedAt=method==='trash'?new Date().toISOString():null;doc.revision=hash(args.operationId);receipts.set(args.operationId,fingerprint);
      return {...structuredClone(doc),kind:'notebook'};
    }
    return structuredClone(doc);
  }};
  const options={adapter,analysis:{call:async()=>[{id:'p1',name:'Current'},{id:'p2',name:'Foreign'}]},draftPath:join(directory,'drafts.json'),prepareTimeoutMs:20,
    sessionOwner:async(project,id)=>{if(id==='foreign'&&project.id!=='p2')throw fail('SESSION_PROJECT_MISMATCH');return id==='child'?'parent':id;}};
  const service=new BrieferService(options);await service.initialize();t.after(()=>service.dispose());
  return {service,options,documents,calls,setCreateGate:fn=>{createGate=fn;}};
}
test('unbound session trash never creates a Notebook; it survives restart and restores the same conversation',async t=>{
  const f=await fixture(t),state=await f.service.call('trash.state',{projectId:'p1',sessionId:'empty'});
  const deleted=await f.service.call('session.trash',{projectId:'p1',sessionId:'empty',title:'未命名会话',expectedRevision:state.revision,operationId:'empty-trash'});
  assert.equal(deleted.documentId,null);assert.deepEqual(deleted.sessionIds,['empty']);assert.equal(deleted.title,'未命名会话');assert.equal(f.documents.size,0);assert.equal(f.calls.length,0);
  for(const method of ['session.notebook','create'])await assert.rejects(f.service.call(method,{projectId:'p1',sessionId:'empty',title:'New',operationId:'must-not-create'}),{code:'NOTEBOOK_TRASHED'});
  const restarted=new BrieferService(f.options);await restarted.initialize();t.after(()=>restarted.dispose());
  await assert.rejects(restarted.call('session.notebook',{projectId:'p1',sessionId:'empty'}),{code:'NOTEBOOK_TRASHED'});
  const listed=await restarted.call('trash.list',{projectId:'p1'});assert.equal(listed.length,1);assert.equal(listed[0].sessionId,'empty');
  await restarted.call('session.restore',{projectId:'p1',sessionId:'empty',expectedRevision:deleted.revision,operationId:'empty-restore'});
  const created=await restarted.call('session.notebook',{projectId:'p1',sessionId:'empty'});assert.equal(created.sessionId,'empty');assert.equal(f.documents.size,1);
});
test('bound session trash preserves ownership/content and restore reuses the original Notebook',async t=>{
  const f=await fixture(t),binding=await f.service.call('session.notebook',{projectId:'p1',sessionId:'parent'});
  const original=structuredClone(f.documents.get(binding.documentId)),state=await f.service.call('trash.state',{projectId:'p1',sessionId:'parent'});
  const deleted=await f.service.call('session.trash',{projectId:'p1',sessionId:'parent',expectedRevision:state.revision,operationId:'bound-trash'});
  assert.equal(deleted.documentId,binding.documentId);assert.deepEqual(deleted.sessionIds,['parent']);
  assert.deepEqual(f.documents.get(binding.documentId).blocks,original.blocks);assert.equal(f.documents.get(binding.documentId).file,original.file);
  assert.deepEqual((await f.service.call('session.notebooks',{projectId:'p1'}))[0],{...binding,deletedAt:deleted.deletedAt});
  for(const sessionId of ['parent','child'])await assert.rejects(f.service.call('session.notebook',{projectId:'p1',sessionId}),{code:'NOTEBOOK_TRASHED'});
  await assert.rejects(f.service.call('create',{projectId:'p1',sessionId:'parent',title:'Replacement',operationId:'no-replacement'}),{code:'NOTEBOOK_TRASHED'});
  assert.equal(f.documents.size,1);
  await f.service.call('restore',{projectId:'p1',documentId:binding.documentId,expectedRevision:deleted.revision,operationId:'restore-original'});
  assert.deepEqual(await f.service.call('session.notebook',{projectId:'p1',sessionId:'parent'}),binding);
  assert.equal(f.documents.size,1);
});
test('own pending edits and offline other-panel drafts block trash and restore',async t=>{
  const f=await fixture(t),binding=await f.service.call('session.notebook',{projectId:'p1',sessionId:'parent'});
  const state=await f.service.call('trash.state',{projectId:'p1',documentId:binding.documentId});
  const view=await f.service.call('view.register',{...binding});
  await f.service.call('view.report',{...binding,...view,dirty:true});
  const args={...binding,...view,expectedRevision:state.revision,operationId:'dirty'};
  await assert.rejects(f.service.call('trash',args),{code:'DRAFT_CONFLICT'});
  await f.service.call('view.close',{projectId:'p1',...view});
  for(const method of ['trash','restore'])await assert.rejects(f.service.call(method,{projectId:'p1',documentId:binding.documentId,expectedRevision:state.revision,operationId:method}),{code:'DRAFT_CONFLICT'});
  assert.equal(f.calls.some(c=>['trash','restore'].includes(c.method)),false);assert.equal(f.service.publicViews('p1')[0].dirty,true);
});
test('foreign session and document scopes are rejected; read state does not adopt a document',async t=>{
  const f=await fixture(t),binding=await f.service.call('session.notebook',{projectId:'p1',sessionId:'parent'});
  await assert.rejects(f.service.call('trash.state',{projectId:'p1',sessionId:'foreign'}),{code:'SESSION_PROJECT_MISMATCH'});
  await assert.rejects(f.service.call('trash.state',{projectId:'p2',documentId:binding.documentId}),{code:'DOCUMENT_NOT_FOUND'});
  const other=await f.service.call('session.notebook',{projectId:'p1',sessionId:'other'});
  await assert.rejects(f.service.call('trash',{projectId:'p1',sessionId:'parent',documentId:other.documentId,expectedRevision:hash('unused'),operationId:'wrong-session'}),{code:'SESSION_NOTEBOOK_CONFLICT'});
  await f.service.call('trash.state',{projectId:'p1',sessionId:'unbound'});assert.equal(f.service.notebooks.get('p1','unbound'),null);
});
test('session deletion wins a creation race without leaving a replacement Notebook',async t=>{
  const f=await fixture(t),state=await f.service.call('trash.state',{projectId:'p1',sessionId:'racing'});
  const results=await Promise.allSettled([
    f.service.call('session.trash',{projectId:'p1',sessionId:'racing',expectedRevision:state.revision,operationId:'race-trash'}),
    f.service.call('session.notebook',{projectId:'p1',sessionId:'racing'}),
  ]);
  assert.equal(results[0].status,'fulfilled');assert.equal(results[1].reason.code,'NOTEBOOK_TRASHED');assert.equal(f.documents.size,0);
});
test('a Notebook created before queued session deletion requires a fresh revision',async t=>{
  const f=await fixture(t),state=await f.service.call('trash.state',{projectId:'p1',sessionId:'racing'});
  let release,entered;const started=new Promise(resolve=>{entered=resolve;});const blocked=new Promise(resolve=>{release=resolve;});
  f.setCreateGate(async()=>{entered();await blocked;});
  const creating=f.service.call('session.notebook',{projectId:'p1',sessionId:'racing'});await started;
  const deleting=f.service.call('session.trash',{projectId:'p1',sessionId:'racing',expectedRevision:state.revision,operationId:'queued-trash'});
  const rejection=assert.rejects(deleting,{code:'VERSION_CONFLICT'});release();const binding=await creating;await rejection;
  assert.equal(f.documents.get(binding.documentId).deletedAt,null);assert.equal(f.service.sessionTrash.list('p1').length,0);
});
test('lifecycle contracts require an exact target, revision and operation; permanent deletion is unavailable',()=>{
  assert.throws(()=>validate('trash',{documentId:randomUUID(),operationId:'op'}),{code:'REVISION_REQUIRED'});
  assert.throws(()=>validate('session.trash',{sessionId:'s',documentId:randomUUID(),expectedRevision:hash('v'),operationId:'op'}),{code:'SESSION_REQUIRED'});
  assert.throws(()=>validate('trash.state',{sessionId:'s',documentId:randomUUID()}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>validate('trash',{documentId:randomUUID(),expectedRevision:hash('v'),operationId:'op',isPermanent:true}),{code:'PERMANENT_DELETE_UNAVAILABLE'});
});
test('host running-session guard applies to empty sessions and document-targeted lifecycle requests',async t=>{
  const f=await fixture(t),binding=await f.service.call('session.notebook',{projectId:'p1',sessionId:'parent'});
  const checked=[];f.service.sessionLifecycleGuard=async(project,sessionId)=>{checked.push([project.id,sessionId]);throw fail('SESSION_BUSY');};
  const empty=await f.service.call('trash.state',{projectId:'p1',sessionId:'empty'});
  await assert.rejects(f.service.call('session.trash',{projectId:'p1',sessionId:'empty',expectedRevision:empty.revision,operationId:'running-empty'}),{code:'SESSION_BUSY'});
  const state=await f.service.call('trash.state',{projectId:'p1',documentId:binding.documentId});
  await assert.rejects(f.service.call('trash',{projectId:'p1',documentId:binding.documentId,expectedRevision:state.revision,operationId:'running-doc'}),{code:'SESSION_BUSY'});
  assert.deepEqual(checked,[['p1','empty'],['p1','parent']]);assert.equal(f.service.sessionTrash.list('p1').length,0);assert.equal(f.documents.get(binding.documentId).deletedAt,null);
});
