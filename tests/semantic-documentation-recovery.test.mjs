import test from 'node:test';
import assert from 'node:assert/strict';
import {compileCandidate,digest} from '../data-platform/semantic/definition.mjs';
import {snapshotPublicationDefinition} from '../data-platform/semantic/snapshot-publication.mjs';
import {validateModel} from '../data-platform/models/definition.mjs';
import {SemanticDataAdapter} from '../data-platform/semantic/adapter.mjs';

const catalog={provider:'postgresql',database:'demo',refreshedAt:'fixed',schemas:[{name:'public',tables:[{name:'events',columns:[{name:'id',type:'number'},{name:'station',type:'text'}]}]}]};
const candidate=compileCandidate({name:' EDS alarms ',description:'  EDS station alarm activity.\n',base:{schema:'public',table:'events',alias:'e'},grain:['id'],joins:[],
  dimensions:[{name:'Station',field:{table:'e',column:'station'},description:'  The station where an alarm occurred.  '}],
  measures:[{name:'Alarms',aggregate:'count',description:' Number of station alarm events. ',unit:' events '}],questions:[],
  businessDefinitions:'  Count source events; sum the counts when using grouped snapshots.  '},catalog).candidate;
const context={runId:'sem_'+'a'.repeat(32),captureTime:'2026-10-22T01:00:00Z',documentationVersion:1};
const schema={workspaceId:'p_test',version:1,columns:[{name:'Station',type:'text'},{name:'Alarms',type:'number'}]};
const publication=()=>snapshotPublicationDefinition(candidate,context);
const persisted=()=>({id:'mdl_'+'b'.repeat(32),version:8,workspaceId:'p_test',semanticProjectId:'smp_test',
  ...validateModel({...publication(),workspaceId:'p_test',datasetId:'ds_snapshot',datasetVersion:1},schema)});

test('new publication hashes match all persisted metadata after actual model normalization',()=>{
  const expected=publication(),saved=persisted();
  const savedDefinition=Object.fromEntries(Object.keys(expected).map(key=>[key,saved[key]]));
  assert.deepEqual(savedDefinition,expected);
  assert.equal(digest(savedDefinition),digest(expected));
  assert.equal(expected.description,'EDS station alarm activity.');
  assert.equal(expected.businessDefinitions,candidate.businessDefinitions);
  assert.equal(expected.dimensionDescriptions.Station,candidate.dimensions[0].description);
  assert.equal(expected.measures[0].description,candidate.measures[0].description);
  assert.equal(expected.measures[0].unit,candidate.measures[0].unit);
  assert.equal(expected.measures[0].aggregate,'sum');
});

test('a lost publication receipt recovers the exact normalized metadata without another snapshot or model write',async()=>{
  let saved=persisted(),writes=0;
  const source={semanticRunId:context.runId,queryJobId:'job_snapshot'};
  const data={schema:async()=>({...schema,source}),ingestDataset:async()=>{writes++;throw new Error('must not repeat snapshot');}};
  const models={projects:{assertConnection:async(w,p,c)=>assert.deepEqual([w,p,c],['p_test','smp_test','con_test'])},get:async()=>saved,
    save:async()=>{writes++;throw new Error('must not repeat model commit');}};
  const connections={list:async()=>[{id:'con_test',provider:'postgresql',revision:1}],schema:async()=>catalog};
  const adapter=new SemanticDataAdapter({data,models,connections});
  const run={id:context.runId,workspaceId:'p_test',semanticProjectId:'smp_test',documentationVersion:1,
    connectionId:'con_test',source:{connectionRevision:1,catalogCapturedAt:'fixed'},candidate,candidateHash:digest(candidate),
    snapshot:{rows:[{Station:'A',Alarms:2}],truncated:false,offset:0},snapshotQueryJobId:'job_snapshot',captureTime:context.captureTime,
    validation:{snapshotConsumption:{candidateHash:digest(candidate),publicationDefinitionHash:digest(publication())}}};
  const target={modelId:saved.id,expectedVersion:7};
  const result=await adapter.publish(run,target);
  assert.equal(result.id,saved.id);assert.equal(result.version,8);assert.equal(writes,0);
  for(const patch of [
    {businessDefinitions:saved.businessDefinitions+' Changed rule.'},
    {dimensionDescriptions:{Station:'Different station meaning.'}},
    {measures:[{...saved.measures[0],description:'Different metric meaning.'}]},
    {measures:[{...saved.measures[0],unit:'different unit'}]}
  ]){
    saved={...persisted(),...patch};
    await assert.rejects(adapter.publish(run,target),{code:'MODEL_VERSION_CONFLICT'});
    assert.equal(writes,0,'changed metadata cannot be treated as the lost original commit');
  }
});
