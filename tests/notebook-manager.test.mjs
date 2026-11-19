import test from 'node:test';
import assert from 'node:assert/strict';
import {notebookManagementEntries} from '../graphic-analysis/dsh-adapter/notebook-manager.mjs';

test('same-title notebooks keep separate document and conversation identities',()=>{
  const input={
    sessions:[{id:'session-a',title:'会话 A'},{id:'session-b',title:'会话 B'}],
    bindings:[{sessionId:'session-a',documentId:'doc-a'},{sessionId:'session-b',documentId:'doc-b'}],
    documents:[{documentId:'doc-a',title:'未命名分析',updatedAt:'2026-10-14T01:00:00Z'},{documentId:'doc-b',title:'未命名分析',updatedAt:'2026-10-14T02:00:00Z'}],
  };
  const unchanged=structuredClone(input),entries=notebookManagementEntries(input);
  assert.deepEqual(entries.active.map(row=>({kind:row.kind,documentId:row.documentId,sessionId:row.sessionId,title:row.title})),[
    {kind:'notebook',documentId:'doc-a',sessionId:'session-a',title:'会话 A'},
    {kind:'notebook',documentId:'doc-b',sessionId:'session-b',title:'会话 B'},
  ]);
  const deleted=notebookManagementEntries({...input,trash:[{documentId:'doc-a',sessionIds:['session-a'],title:'未命名分析',deletedAt:'2026-10-14T03:00:00Z'}]});
  assert.deepEqual(deleted.active.map(row=>row.documentId),['doc-b']);
  assert.equal(deleted.trash[0].documentId,'doc-a');assert.deepEqual(input,unchanged);
});

test('unbound sessions are manageable without inventing a Notebook; session tombstones remove only the exact owner',()=>{
  const sessions=[{id:'empty-a',title:'未命名会话'},{id:'empty-b',title:'未命名会话'}];
  const entries=notebookManagementEntries({sessions});
  assert.deepEqual(entries.active.map(row=>({kind:row.kind,sessionId:row.sessionId,documentId:row.documentId})),[
    {kind:'session',sessionId:'empty-a',documentId:null},{kind:'session',sessionId:'empty-b',documentId:null},
  ]);
  const trash={kind:'session',sessionId:'empty-a',documentId:null,title:'',revision:'r',deletedAt:'2026-10-14T03:00:00Z'};
  const deleted=notebookManagementEntries({sessions,trash:[trash]});
  assert.deepEqual(deleted.active.map(row=>row.sessionId),['empty-b']);
  assert.deepEqual(deleted.trash,[{...trash,title:'未命名会话'}]);
});

test('deleted document, binding and session evidence independently exclude stale active entries',()=>{
  const sessions=['document','binding','session','trash-doc','kept'].map(id=>({id}));
  const bindings=sessions.map(({id})=>({sessionId:id,documentId:'doc-'+id,...(id==='binding'?{deletedAt:'2026-10-14T03:00:00Z'}:{})}));
  const documents=sessions.map(({id})=>({documentId:'doc-'+id,title:id,...(id==='document'?{deletedAt:'2026-10-14T03:00:00Z'}:{})}));
  const entries=notebookManagementEntries({sessions,bindings,documents,trash:[
    {documentId:null,sessionIds:['session'],deletedAt:'2026-10-14T03:00:00Z'},
    {documentId:'doc-trash-doc',sessionIds:[],deletedAt:'2026-10-14T03:00:00Z'},
  ]});
  assert.deepEqual(entries.active.map(row=>row.sessionId),['kept']);
});

test('legacy unbound documents remain distinct; subagents and documents owned outside the current session scope stay out',()=>{
  const entries=notebookManagementEntries({
    sessions:[{id:'owner',title:'分析'},{id:'child',origin:'subagent',parentId:'owner'},{id:'fork',parentId:'owner',title:'独立分支'}],
    bindings:[{sessionId:'owner',documentId:'own-doc'},{sessionId:'model-session',documentId:'model-doc'},{sessionId:'child',documentId:'child-doc'}],
    documents:[{documentId:'own-doc',title:'业务笔记本'},{documentId:'legacy-doc',title:'旧版未绑定笔记本'},{documentId:'model-doc',title:'模型项目笔记本'},{documentId:'child-doc',title:'子 Agent 笔记本'}],
  });
  assert.deepEqual(entries.active.map(row=>[row.documentId,row.sessionId]),[['own-doc','owner'],[null,'fork'],['legacy-doc',null]]);
  assert.equal(entries.active[2].kind,'notebook');assert.equal(entries.active[0].title,'业务笔记本');
});

test('empty catalog and a trash-only catalog remain empty without synthesizing active entries',()=>{
  assert.deepEqual(notebookManagementEntries({}),{active:[],trash:[]});
  const row={kind:'notebook',documentId:'doc',sessionIds:['s'],title:'已有报告',deletedAt:'2026-10-14T03:00:00Z'};
  assert.deepEqual(notebookManagementEntries({trash:[row]}),{active:[],trash:[row]});
});
