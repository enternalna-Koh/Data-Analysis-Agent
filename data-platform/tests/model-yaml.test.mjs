import test from 'node:test';
import assert from 'node:assert/strict';
import {parse,stringify} from 'yaml';
import {modelYaml,readModelYaml,validateModelYaml,formatModelYaml,modelDraftStore} from '../models/yaml.mjs';
import {quoteModelInConversation} from '../../graphic-analysis/dsh-adapter/model-assistant.mjs';
const model={id:'mdl_test',workspaceId:'test',version:2,name:'销售模型',description:'保留口径',datasetId:'ds_test',datasetVersion:1,dimensions:['region'],measures:[{name:'总金额',aggregate:'sum',field:'amount'}]};
const schema={workspaceId:'test',version:1,columns:[{name:'region',type:'text'},{name:'amount',type:'number'}]};
test('YAML round trips fixed dataset versions and validates schema without changing source',()=>{
  const text=modelYaml(model),before=structuredClone(model);
  assert.deepEqual(readModelYaml(text,model),{name:model.name,description:model.description,datasetId:model.datasetId,datasetVersion:1,dimensions:model.dimensions,measures:model.measures});
  assert.equal(validateModelYaml(text,model,schema,'test').name,model.name);
  assert.deepEqual(model,before);assert.match(formatModelYaml('# business rule\n'+text,model),/# business rule/);
});
test('unsupported definitions, duplicate keys, aliases, identity changes and incompatible fields fail clearly',()=>{
  const text=modelYaml(model);
  for(const altered of [text+'joins: []\n',text+'name: duplicate\n',text.replace('id: mdl_test','id: changed'),text.replace('field: amount','field: region'),text.replace('region','missing'),text.replace('aggregate: sum','aggregate: custom_sql')])assert.throws(()=>validateModelYaml(altered,model,schema,'test'));
  assert.throws(()=>readModelYaml('name: &n test\ndescription: *n\nsource: {}\nmeasures: []\n'));
  assert.throws(()=>validateModelYaml(text,model,{...schema,workspaceId:'private'},'test'),{code:'MODEL_SCOPE_MISMATCH'});
});

test('dimension descriptions round trip through validated definitions while legacy dimensions stay compatible',()=>{
  const described={...model,dimensionDescriptions:{region:'销售区域\n按客户归属地统计'}};
  const text=modelYaml(described),saved=validateModelYaml(text,described,schema,'test');
  assert.deepEqual(saved.dimensions,['region']);assert.deepEqual(saved.dimensionDescriptions,described.dimensionDescriptions);
  assert.deepEqual(readModelYaml(modelYaml({...saved,id:model.id}),model).dimensionDescriptions,described.dimensionDescriptions);
  assert.equal(readModelYaml(modelYaml(model),model).dimensionDescriptions,undefined);
  for(const dimension of [{name:'region',unsupported:'说明'},{name:'missing',description:'说明'},{name:'region',description:[]}]){
    const changed=parse(text);changed.dimensions=[dimension];
    assert.throws(()=>validateModelYaml(stringify(changed),model,schema,'test'));
  }
});
test('drafts are scoped by workspace and retain their base version and retry operation',()=>{
  const data=new Map(),storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
  const store=modelDraftStore('test',storage),clean=modelYaml(model),draft={key:model.id,model,text:clean+'# pending\n',clean,pending:{text:clean+'# pending\n',operationId:'retry'}};
  store.write({[model.id]:draft});assert.deepEqual(store.read(),[draft]);assert.deepEqual(modelDraftStore('other',storage).read(),[]);
  store.write({[model.id]:{...draft,text:clean}});assert.deepEqual(store.read(),[]);
});
test('model references use guarded scoped insertion without sending or replacing existing composer references',()=>{
  let request,calls=0;const actx={bail:(scope,event,input)=>{calls++;assert.equal(scope,actx);assert.equal(event,'slash/input-insert-text');request=input;return true;}};
  const ctx={sessions:{scope:()=>actx},conversation:{input:{for:()=>({state:{getSnapshot:()=>({draft:'已有要求 @文件',draftRev:4,phase:'plain'})}})}}};
  const draft=modelYaml(model)+'# 尚未保存的业务说明\n';
  quoteModelInConversation(ctx,'session',{projectId:'test',semanticProjectId:'smp_test',modelId:model.id,version:2,dirty:true,text:draft});
  assert.equal(calls,1,'the only native operation stages input; no message is sent');
  assert.equal(request.span.start,'已有要求 @文件'.length);assert.equal(request.span.end,'已有要求 @文件'.length);assert.equal(request.span.draftRev,4);
  assert.match(request.text,/"modelId": "mdl_test"/);assert.match(request.text,/"expectedVersion": 2/);assert.match(request.text,/"semanticProjectId": "smp_test"/);assert.match(request.text,/"dirty": true/);
  assert.ok(request.text.includes(draft),'the exact unsaved YAML remains in the staged reference');
  assert.throws(()=>quoteModelInConversation({...ctx,sessions:{scope:()=>undefined}},'missing',{}));
});
