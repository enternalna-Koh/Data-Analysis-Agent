import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDocumentation} from '../models/documentation.mjs';
import {validateModel} from '../models/definition.mjs';
import {modelYaml,readModelYaml} from '../models/yaml.mjs';
import {ModelRepository} from '../models/repository.mjs';
import {compileCandidate,digest} from '../semantic/definition.mjs';
import {snapshotPublicationDefinition} from '../semantic/snapshot-publication.mjs';
import {SemanticDataAdapter} from '../semantic/adapter.mjs';

const schema={workspaceId:'p_test',version:1,columns:[{name:'工站',type:'text'},{name:'报警次数',type:'number'}]};
const definition={workspaceId:'p_test',name:'EDS 工站',description:'分析 EDS 工站报警分布。',datasetId:'ds_test',datasetVersion:1,
  dimensions:['工站'],dimensionDescriptions:{'工站':'发生报警的生产工站。'},
  measures:[{name:'报警次数',aggregate:'sum',field:'报警次数',description:'EDS 工站发生的报警事件数量。',unit:'条'}],
  businessDefinitions:'报警次数按源事件计数，不去重；使用聚合快照时，对报警次数求和。空工站保留为未知。'};
const catalog={provider:'postgresql',database:'test',schemas:[{name:'public',tables:[{name:'events',columns:[{name:'id',type:'number'},{name:'station',type:'text'}]}]}]};
const candidate={name:definition.name,description:definition.description,base:{schema:'public',table:'events',alias:'e'},grain:['id'],joins:[],
  dimensions:[{name:'工站',field:{table:'e',column:'station'},description:definition.dimensionDescriptions['工站']}],
  measures:[{name:'报警次数',aggregate:'count',description:definition.measures[0].description,unit:'条'}],questions:[],businessDefinitions:definition.businessDefinitions};

test('concise business metadata survives model normalization and YAML without mixing reports into descriptions',()=>{
  validateDocumentation(definition);const normalized=validateModel(definition,schema);
  assert.equal(normalized.businessDefinitions,definition.businessDefinitions);
  assert.deepEqual(normalized.measures,definition.measures);
  assert.deepEqual(readModelYaml(modelYaml(normalized)),normalized);
  assert.equal(normalized.description,definition.description);
  assert.equal(normalized.dimensionDescriptions['工站'],definition.dimensionDescriptions['工站']);
});

test('write checks reject long model, field and measure descriptions without cutting original text',()=>{
  for(const [field,patch] of [
    ['description',{description:'长'.repeat(201)}],
    ['dimensionDescriptions',{dimensionDescriptions:{'工站':'长'.repeat(121)}}],
    ['measures',{measures:[{...definition.measures[0],description:'长'.repeat(121)}]}],
    ['businessDefinitions',{businessDefinitions:'长'.repeat(2001)}],
  ]){
    const input={...definition,...patch},before=structuredClone(input);
    assert.throws(()=>validateDocumentation(input),error=>error.code==='SEMANTIC_DOCUMENTATION_INVALID'&&error.message.includes(field)&&error.message.includes('未保存或截断'));
    assert.deepEqual(input,before);
  }
  assert.throws(()=>validateDocumentation({...candidate,dimensions:[{...candidate.dimensions[0],description:'长'.repeat(121)}]}),/dimensions\[0\]\.description/);
  validateDocumentation({...definition,description:'长'.repeat(200),dimensionDescriptions:{'工站':'维'.repeat(120)},measures:[{...definition.measures[0],description:'指'.repeat(120)}]});
});

test('only identical long paragraphs are rejected, without guessing or deleting business rules',()=>{
  const paragraph='当前字段表示生产工站发生的设备报警事件数量。';
  assert.throws(()=>validateDocumentation({...definition,description:paragraph,businessDefinitions:paragraph}),/完全重复的整段/);
  assert.throws(()=>validateDocumentation({...definition,businessDefinitions:`${paragraph}\n${paragraph}`}),/完全重复的整段/);
  const different='报警按原始事件计数；工站空值保留为未知，设备不去重。';
  validateDocumentation({...definition,description:paragraph,businessDefinitions:different});
  assert.equal(different,'报警按原始事件计数；工站空值保留为未知，设备不去重。');
});

test('legacy metadata remains readable and compilable with the same fingerprints',()=>{
  const old={...definition,description:'旧'.repeat(1500),dimensionDescriptions:{'工站':'旧'.repeat(500)},measures:[{...definition.measures[0],description:'旧'.repeat(1000)}]};
  const before=digest(old),normalized=validateModel(old,schema);
  assert.equal(normalized.description,old.description);assert.equal(normalized.measures[0].description,old.measures[0].description);
  assert.equal(readModelYaml(modelYaml(normalized)).description,old.description);assert.equal(digest(old),before);
  const oldCandidate={...candidate,description:'旧'.repeat(1500),dimensions:[{...candidate.dimensions[0],description:'旧'.repeat(500)}],measures:[{...candidate.measures[0],description:'旧'.repeat(1000)}]};
  const compiled=compileCandidate(oldCandidate,catalog).candidate;
  assert.equal(digest(compiled),digest(oldCandidate));
  assert.throws(()=>validateDocumentation(oldCandidate),{code:'SEMANTIC_DOCUMENTATION_INVALID'});
});

test('new publication preserves separate business metadata, while existing run publication hashes remain unchanged',()=>{
  const source=compileCandidate(candidate,catalog).candidate,context={runId:'sem_example',captureTime:'2026-10-22T01:00:00Z'};
  const published=snapshotPublicationDefinition(source,{...context,documentationVersion:1});
  assert.equal(published.description,source.description);assert.equal(published.businessDefinitions,source.businessDefinitions);
  assert.deepEqual(published.dimensionDescriptions,definition.dimensionDescriptions);assert.deepEqual(published.measures,definition.measures);
  assert.ok(!published.description.includes(context.runId));assert.ok(!published.description.includes(context.captureTime));
  const expectedLegacy={name:source.name,description:`${source.description}\n完整聚合快照；采集于 ${context.captureTime}；语义任务 ${context.runId}。指标按原始事实粒度计算后保存，订单/事件数须求和，不可统计快照行数。`.slice(0,2000),dimensions:source.dimensions.map(d=>d.name),measures:source.measures.map(m=>({name:m.name,aggregate:'sum',field:m.name}))};
  assert.equal(digest(snapshotPublicationDefinition(source,context)),digest(expectedLegacy));
});

test('HTTP-style legacy flags cannot bypass the repository write check or start a database write',async()=>{
  let reads=0;const models=new ModelRepository({pool:{},schema:async()=>{reads++;throw new Error('must not read');}});
  await assert.rejects(models.save({...definition,description:'长'.repeat(201),legacyDocumentation:true,documentationVersion:0}),{code:'SEMANTIC_DOCUMENTATION_INVALID'});
  assert.equal(reads,0);
});

test('fixed-source staging retains documentation, while overlong metadata is rejected before query execution',async()=>{
  let previews=0;
  const data={schema:async()=>({...schema,id:'ds_test',physicalSchema:'public',physicalTable:'events'})};
  const models={projects:{assertDataset:async()=>{}},source:async()=>{previews++;return {columns:schema.columns};}};
  const adapter=new SemanticDataAdapter({data,models});
  const run={kind:'model_create',workspaceId:'p_test',semanticProjectId:'smp_test',source:{datasetId:'ds_test',datasetVersion:1}};
  const {workspaceId,...input}=definition;
  const staged=await adapter.normalizeModelEdit(run,{definition:input});
  assert.equal(staged.definition.businessDefinitions,definition.businessDefinitions);assert.deepEqual(staged.definition.measures,definition.measures);
  assert.equal(previews,1);
  await assert.rejects(adapter.normalizeModelEdit(run,{definition:{...input,description:'长'.repeat(201)}}),{code:'SEMANTIC_DOCUMENTATION_INVALID'});
  assert.equal(previews,1);
});
