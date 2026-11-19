import test from 'node:test';
import assert from 'node:assert/strict';
import {modelYaml} from '../data-platform/models/yaml.mjs';
import {isModelDraft,reconcileModelEntries,modelEditorContext} from '../data-platform/ui/model-workbench-state.mjs';
import {modelConversationReference,quoteModelInConversation} from '../graphic-analysis/dsh-adapter/model-assistant.mjs';
import {createModelContextBridge,editorContextEnvelope} from '../graphic-analysis/dsh-adapter/model-context-bridge.mjs';
import {semanticActors,semanticReviewLabel} from '../data-platform/ui/semantic-workflow-panel.mjs';

const semanticProject={id:'smp_a',name:'销售项目'};
const model={id:'model-a',workspaceId:'p',semanticProjectId:semanticProject.id,name:'订单',version:1,datasetId:'ds',datasetVersion:1,dimensions:['country'],measures:[{name:'订单数',aggregate:'count'}]};
const entry=value=>({key:value.id,model:value,text:modelYaml(value),clean:modelYaml(value),semanticProjectId:value.semanticProjectId});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('external model publication refreshes clean editors and adds only models from the current project',()=>{
  const entries={[model.id]:entry(model)},v2={...model,version:2,name:'新口径'};
  const updated=reconcileModelEntries(entries,[v2,{...model,id:'new-model'},{...v2,id:'other-project',semanticProjectId:'smp_b'}],semanticProject.id);
  assert.equal(updated[model.id].model.version,2);assert.match(updated[model.id].text,/新口径/);
  assert.equal(updated[model.id].text,updated[model.id].clean);assert.ok(updated['new-model']);assert.equal(updated['other-project'],undefined);
  assert.equal(entries[model.id].model.version,1,'reconciliation does not mutate the prior React state');
});

test('external publication preserves exact unsaved text, base version, creation forms and pending operation IDs',()=>{
  const draft={...entry(model),text:entry(model).text+'# 保留此草稿\n',pending:{operationId:'op'}},form={key:'draft',form:{name:'未完成表单'},model:null,text:'',clean:''};
  const entries={[model.id]:draft,draft:form},v2={...model,version:2};
  const updated=reconcileModelEntries(entries,[v2],semanticProject.id);
  assert.equal(updated[model.id].text,draft.text);assert.equal(updated[model.id].model.version,1);assert.equal(updated[model.id].remoteVersion,2);
  assert.equal(updated[model.id].pending,draft.pending);assert.equal(updated.draft,form);
  assert.equal(reconcileModelEntries(updated,[v2],semanticProject.id),updated,'unchanged polling results are a no-op');
});

test('stale polling responses cannot undo a later saved model version or delete a local draft',()=>{
  const latest=entry({...model,version:3}),entries={[model.id]:latest,draft:{key:'draft',model:null,text:'draft',clean:''}};
  assert.equal(reconcileModelEntries(entries,[model],semanticProject.id),entries);
  assert.equal(reconcileModelEntries(entries,[],semanticProject.id),entries);
});

test('editor context describes YAML and creation drafts with explicit project and version',()=>{
  const draft={...entry(model),text:'unsaved'},context=modelEditorContext({projectId:'p',semanticProject,entry:draft});
  assert.equal(context.expectedVersion,1);assert.equal(context.workspaceId,'p');assert.equal(context.semanticProjectId,'smp_a');assert.equal(context.dirty,true);assert.equal(context.text,'unsaved');
  const creation=modelEditorContext({projectId:'p',semanticProject,entry:{key:'draft',form:{name:'表单'},text:'',clean:''}});
  assert.equal(creation.editorMode,'create');assert.equal(creation.expectedVersion,null);assert.deepEqual(creation.creationDraft,{name:'表单'});
  assert.equal(isModelDraft(entry(model)),false);
});

test('quoted context stages exact scoped draft through public native input without sending',()=>{
  const context=modelEditorContext({projectId:'p',semanticProject,entry:{...entry(model),text:'name: "```"'}}),calls=[];
  const actx={bail(...args){calls.push(args);return true;}};
  const ctx={
    sessions:{scope:id=>{assert.equal(id,'session');return actx;}},
    conversation:{input:{for:()=>({state:{getSnapshot:()=>({phase:'plain',draft:'保留原输入',draftRev:7})}})}},
  };
  quoteModelInConversation(ctx,'session',context);
  assert.equal(calls.length,1);assert.equal(calls[0][1],'slash/input-insert-text');
  const inserted=calls[0][2];assert.equal(inserted.span.start,5);assert.equal(inserted.span.draftRev,7);
  assert.match(inserted.text,/"semanticProjectId": "smp_a"/);assert.match(inserted.text,/"expectedVersion": 1/);assert.match(inserted.text,/````yaml/);assert.match(inserted.text,/semantic_context/);
  assert.doesNotMatch(inserted.text,/当前仅支持|不要声称已修改编辑器/);
  assert.throws(()=>quoteModelInConversation({...ctx,sessions:{scope:()=>null}},'missing',context),/选择一个可用/);
});

test('context bridge serializes draft updates and scope clears after an in-flight request',async()=>{
  const writes=[],statuses=[];let release;
  const bridge=createModelContextBridge(payload=>{writes.push(payload);return writes.length===1?new Promise(resolve=>{release=resolve;}):Promise.resolve({contextToken:'t'});},{debounceMs:100000,heartbeatMs:100000,onStatus:value=>statuses.push(value)});
  const first=modelEditorContext({projectId:'p',semanticProject,entry:entry(model)});
  try{
    bridge.update('s1',first);await tick();assert.equal(writes.length,1);
    bridge.update('s1',{...first,dirty:true,text:'unsaved'});
    bridge.update('s2',{...first,semanticProjectId:'smp_b'});
    release({contextToken:'obsolete'});await bridge.flush();
    assert.equal(writes[1].sessionId,'s1');assert.equal(writes[1].context,null);
    assert.equal(writes[2].sessionId,'s2');assert.equal(writes[2].semanticProjectId,'smp_b');
    assert.ok(!writes.some(value=>value.context?.text==='unsaved'),'superseded update is skipped');
    assert.ok(!statuses.some(value=>value.value?.contextToken==='obsolete'),'old scope does not report ready');
  }finally{await bridge.dispose();}
  assert.equal(writes.at(-1).sessionId,'s2');assert.equal(writes.at(-1).context,null);
});

test('context bridge reports failure, retries, and sends unchanged heartbeat payload without inventing a new scope',async()=>{
  const context=modelEditorContext({projectId:'p',semanticProject,entry:entry(model)}),statuses=[],writes=[];let failed=false;
  const bridge=createModelContextBridge(async payload=>{writes.push(payload);if(!failed){failed=true;throw new Error('offline');}return {contextToken:'fresh'};},{heartbeatMs:100000,onStatus:value=>statuses.push(value)});
  try{
    bridge.update('s',context);await tick();assert.equal(statuses.at(-1).phase,'error');
    await bridge.flush();assert.equal(statuses.at(-1).phase,'ready');assert.deepEqual(writes[0],writes[1]);
    assert.deepEqual(editorContextEnvelope('s',context),writes[1]);
  }finally{await bridge.dispose();}
});

test('creation reference retains incomplete form data instead of representing it as an empty saved model',()=>{
  const text=modelConversationReference(modelEditorContext({projectId:'p',semanticProject,entry:{key:'draft',form:{name:'销售额'},text:'',clean:''}}));
  assert.match(text,/尚未完成的新建表单/);assert.match(text,/销售额/);assert.match(text,/"dirty": true/);
});

test('team artifacts expose native task lineage and distinguish pending/rejected review from historical runs',()=>{
  const run={reviewRequired:true,actors:{coordinator:{role:'coordinator',sessionId:'parent'},modeler:{role:'modeler',sessionId:'builder',ownerSessionId:'parent'}},analysisReport:{actor:{role:'analyst',sessionId:'analyst',ownerSessionId:'parent'}},review:{decision:'changes_requested',actor:{role:'reviewer',sessionId:'reviewer',ownerSessionId:'parent'}}};
  assert.deepEqual(semanticActors(run).map(actor=>[actor.role,actor.sessionId]),[['coordinator','parent'],['analyst','analyst'],['modeler','builder'],['reviewer','reviewer']]);
  assert.equal(semanticReviewLabel(run),'审核要求修订');
  assert.equal(semanticReviewLabel({...run,review:null}),'待独立审核');
  assert.equal(semanticReviewLabel({...run,review:{decision:'passed'}}),'审核通过');
  assert.equal(semanticReviewLabel({status:'published'}),'历史运行未要求独立审核');
  assert.equal(semanticActors({ownerSessionId:'main',actors:{analyst:{sessionId:'child',ownerSessionId:'main'}}})[0].sessionId,'main');
  assert.deepEqual(semanticActors({ownerSessionId:'standalone',actors:{analyst:{sessionId:'standalone',ownerSessionId:'standalone'}}}).map(actor=>actor.role),['analyst'],'Standalone experts do not become their own coordinator');
  assert.equal(semanticActors({...run,candidateActor:{sessionId:'candidate-author'}}).find(actor=>actor.role==='candidate-modeler').sessionId,'candidate-author','Candidate author stays traceable when another modeling session publishes');
});
