import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedDatasetPayload, registerAnalysisDataset } from '../integration/analysis-dataset.mjs';
import { createSharedFileBridge } from '../integration/file-bridge.mjs';

const dataset = {
  id:'ds_legacy', name:'停机明细', datasetVersion:1,
  fields:[{fid:'f1',name:'DT（s）',semanticType:'quantitative'}, {fid:'f2',name:'工作日',semanticType:'temporal'}, {fid:'f3',name:'Classifications',dataType:'text'}],
  rows:[{f1:77.87,f2:'2026-08-25',f3:null}],
};

test('legacy registration preserves values, inferred types, labels and source identity', () => {
  const payload = sharedDatasetPayload('p_test',dataset);
  assert.deepEqual(payload.rows, [{'DT（s）':77.87,'工作日':'2026-08-25',Classifications:null}]);
  assert.deepEqual(payload.columns.map(c=>c.type),['number','date','text']);
  assert.equal(payload.source.datasetId,dataset.id);
  assert.equal(sharedDatasetPayload('p_test',structuredClone(dataset)).operationId,payload.operationId);
  assert.notEqual(sharedDatasetPayload('p_test',{...dataset,rows:[]}).operationId,payload.operationId);
  assert.notEqual(sharedDatasetPayload('p_other',dataset).operationId,payload.operationId);
});

test('registration rejects duplicate labels and stale versions before writing', async () => {
  assert.throws(()=>sharedDatasetPayload('p_test',{...dataset,fields:[dataset.fields[0],dataset.fields[0]]}),{code:'INVALID_ANALYSIS_DATASET'});
  let writes=0;
  await assert.rejects(registerAnalysisDataset({analysis:{call:async()=>({dataset})},shared:{ingestDataset:async()=>writes++},projectId:'p_test',datasetId:dataset.id,datasetVersion:2}),{code:'DATASET_VERSION_CONFLICT'});
  assert.equal(writes,0);
});

test('retry after shared service failure repairs the local import instead of skipping duplicates', async () => {
  let localCalls=0, uploads=0, ingests=0, catalogCalls=0;
  const stored=[];
  const files={files:new Map(),dispose(){},upload(){},get:async()=>({filename:'source.xlsx',bytes:Buffer.from('PK'),digest:'file-hash'}),call:async()=>({datasetId:dataset.id,duplicate:++localCalls>1})};
  const shared={
    listDatasets:async()=>{if(++catalogCalls===1)throw Object.assign(new Error('offline'),{code:'ECONNREFUSED'});return stored;},
    uploadFile:async()=>{uploads++;return{fileId:'f_shared',version:1};},
    ingestDataset:async payload=>{ingests++;stored.push({id:'ds_shared',currentVersion:1,rowCount:1,status:'ready',source:payload.source});return{datasetId:'ds_shared',datasetVersion:1};},
  };
  const bridge=createSharedFileBridge({files,analysis:{call:async()=>({dataset})},shared});
  const args={projectId:'p_test',fileId:'upload',name:dataset.name};
  await assert.rejects(bridge.call('file.import',args),{code:'ECONNREFUSED'});
  assert.equal((await bridge.call('file.import',args)).shared.datasetId,'ds_shared');
  assert.equal((await bridge.call('file.import',args)).shared.idempotent,true);
  assert.equal(uploads,1);assert.equal(ingests,1);
});
