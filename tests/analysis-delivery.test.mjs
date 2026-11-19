import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {verifyAnalysis} from '../briefer-integration/service/analysis-delivery.mjs';
import {SemanticRequests} from '../briefer-integration/service/semantic-requests.mjs';
import {checkAnalysisPresentation} from '../briefer-integration/dsh-adapter/workflow-policy.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {sharedDatasetInputCode} from '../integrations/briefer-extensions/python-output-contract.js';
import {validate} from '../briefer-integration/contracts/index.mjs';

const documentId='11111111-1111-4111-a111-111111111111';
const ids={source:'22222222-2222-4222-a222-222222222222',model:'33333333-3333-4333-a333-333333333333',compute:'44444444-4444-4444-a444-444444444444',summary:'55555555-5555-4555-a555-555555555555',chart:'66666666-6666-4666-a666-666666666666',metric:'77777777-7777-4777-a777-777777777777',extra:'88888888-8888-4888-a888-888888888888'};
const modelId='mdl_'+'b'.repeat(32),requestId='amr_'+'a'.repeat(32),datasetId='ds_model_result';
const clone=value=>structuredClone(value);
const presentation=role=>({role,purpose:'核验各地区订单金额和汇总结果。',question:'各地区订单金额和总金额是多少？',evidenceOutputIds:[]});

async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'analysis-delivery-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new SemanticRequests(join(dir,'requests.json'));await store.initialize();
  const request={requestId,projectId:'project',ownerSessionId:'owner',documentId,semanticProjectId:'sales-modeling',sourceBlockId:ids.source,sourceOutputId:'out_source',sourceRunId:'run_source',source:{kind:'connection',connectionId:'sales',provider:'postgresql',database:'sales',schema:'public',table:'orders',physicalTable:'orders',connectionRevision:1},models:[{modelId,modelVersion:2}],status:'published',createdAt:new Date(Date.now()-1000).toISOString(),timings:{}};
  await store.save(request);
  const output=(name,producerBlockId,ownership='explicit-python')=>({outputId:`out_${name}`,runId:`run_${name}`,name:`${name}_data`,producerBlockId,documentId,workspaceId:'workspace',sourceRevision:'a'.repeat(64),executionId:`exec_${name}`,stale:false,completeness:'complete',truncated:false,rowCount:3,outputOwnershipHint:ownership});
  const outputs=[output('source',ids.source,'sql-result'),output('model',ids.model),output('compute',ids.compute)];
  const blocks=[
    {id:ids.source,language:'sql',source:'SELECT * FROM public.orders LIMIT 20',dataSourceId:'platform:project:sales',outputName:'source_data',presentation:presentation('preparation')},
    {id:ids.model,language:'python',source:sharedDatasetInputCode({datasetId,version:3,dataframeName:'model_data'}),outputName:'model_data',presentation:presentation('preparation')},
    {id:ids.compute,language:'python',source:"compute_data = model_data.groupby('region', as_index=False)['amount'].sum()\ndisplay(compute_data)",outputName:'compute_data',presentation:presentation('verification')},
    {id:ids.summary,language:'markdown',source:'华东订单金额最高，合计 420 万元。',presentation:{...presentation('result'),evidenceOutputIds:['out_compute']}},
    {id:ids.chart,language:'gw',source:'',presentation:presentation('result'),gw:{schemaVersion:1,input:{binding:'upstream',producerBlockId:ids.compute,outputName:'compute_data'},display:{kind:'chart'},spec:{histories:[],chartId:'sales-by-region'}}},
    {id:ids.metric,language:'gw',source:'',presentation:presentation('result'),gw:{schemaVersion:1,input:{binding:'upstream',producerBlockId:ids.compute,outputName:'compute_data'},display:{kind:'metric',metric:{field:'amount',aggregation:'sum'}},spec:{histories:[],chartId:'total-sales'}}}
  ];
  const document={documentId,revision:'a'.repeat(64),blocks,runs:outputs.map(o=>({runId:o.runId,status:'succeeded',sources:[{blockId:o.producerBlockId}]}))};
  const bindings=new Map(blocks.filter(b=>b.language==='gw').map(b=>[b.id,{gw:clone(b.gw),output:{kind:'gw',...clone(outputs[2]),executedAt:new Date().toISOString()},stale:false,revision:document.revision}]));
  const schema={id:datasetId,datasetId,version:3,workspaceId:'project',source:{kind:'model-result',modelId,modelVersion:2}};
  const calls=[],performance={toolCount:12,totalElapsedMs:900};
  let readCount=0;
  const service={semanticRequests:store,performanceFor:(project,session)=>{assert.equal(project,'project');assert.equal(session,'owner');return performance;},shared:{getSchema:async(id,version)=>{assert.equal(id,datasetId);assert.equal(version,3);return clone(schema);}},adapter:{call:async(method,args,options)=>{
    calls.push({method,args,options});
    assert.equal(args.projectId,'project');assert.equal(args.documentId,documentId);
    if(method==='read'){readCount++;return clone(document);}
    if(method==='outputs.list')return {outputs:clone(outputs)};
    if(method==='gw.binding'){assert.ok(bindings.has(args.blockId));return clone(bindings.get(args.blockId));}
    throw new Error(`Unexpected adapter method ${method}`);
  }}};
  const args={projectId:'project',sessionId:'owner',documentId},options={signal:new AbortController().signal};
  const verify=(patch={})=>verifyAnalysis(service,{...args,...patch},options);
  const saveRequest=async patch=>{Object.assign(request,patch);await store.save(request);};
  return {dir,store,service,args,options,verify,saveRequest,request,document,blocks,outputs,bindings,schema,calls,performance,readCount:()=>readCount};
}

async function rejectedDelivery(f,code){
  const result=await f.verify();
  assert.equal(result.passed,false,`Expected rejected delivery${code?` (${code})`:''}, got ${JSON.stringify(result)}`);
  assert.ok(result.issues.length,'A failed receipt must explain the corrective action');
  if(code)assert.ok(result.issues.some(issue=>issue.code===code),JSON.stringify(result.issues));
  assert.equal(f.store.get('project','owner',result.requestId).delivery.passed,false,'Never persist a successful receipt for rejected artifacts');
  return result;
}

test('source → fixed semantic model import → calculation → concise conclusion → executed GW chart and KPI passes and persists',async t=>{
  const f=await fixture(t),result=await f.verify({requestId});
  assert.equal(result.passed,true);assert.deepEqual(result.issues,[]);
  assert.deepEqual(result.modelInputs,[ids.model]);assert.deepEqual(result.summaryBlockIds,[ids.summary]);
  assert.deepEqual(result.chartBlockIds,[ids.chart]);assert.deepEqual(result.metricBlockIds,[ids.metric]);
  assert.equal(result.revision,f.document.revision);assert.equal(result.requestId,requestId);
  assert.ok(Number.isFinite(result.elapsedMs)&&result.elapsedMs>=0);assert.ok(!Number.isNaN(Date.parse(result.checkedAt)));
  assert.deepEqual(result.performance,f.performance);assert.equal(f.readCount(),2);
  assert.ok(f.calls.every(call=>call.options===f.options),'Cancellation and request context reach every adapter read');
  const reloaded=new SemanticRequests(join(f.dir,'requests.json'));await reloaded.initialize();
  const saved=reloaded.get('project','owner',requestId);
  assert.equal(saved.delivery.passed,true);assert.equal(saved.timings.deliveryElapsedMs,result.elapsedMs);
  assert.equal(saved.delivery.revision,f.document.revision);
});

test('verification cannot cross owner session, project, notebook or explicit request ID',async t=>{
  const f=await fixture(t);
  for(const patch of [{sessionId:'other-owner'},{projectId:'other-project'},{documentId:'99999999-9999-4999-a999-999999999999'},{requestId:'amr_'+'f'.repeat(32)}])await assert.rejects(f.verify(patch),{code:'SEMANTIC_REQUEST_NOT_FOUND'});
  await assert.rejects(f.verify({sessionId:undefined}),{code:'SEMANTIC_SESSION_REQUIRED'});
  await assert.rejects(verifyAnalysis({...f.service,semanticRequests:null},f.args),{code:'SEMANTIC_SESSION_REQUIRED'});
  assert.equal(f.calls.length,0,'Reject wrong scope before reading any notebook or data');
  assert.equal(f.store.get('project','owner',requestId).delivery,undefined);
});

test('an explicit request is checked independently instead of silently falling back to another completed request',async t=>{
  const f=await fixture(t),second='amr_'+'c'.repeat(32);
  await f.store.save({...f.request,requestId:second,models:[],status:'needs_model'});
  const latest=await rejectedDelivery(f,'MODEL_REQUIRED');assert.equal(latest.requestId,second);
  assert.equal((await f.verify({requestId})).passed,true);
  const explicit=await f.verify({requestId:second});assert.equal(explicit.passed,false);assert.equal(explicit.requestId,second);
});

test('missing semantic model, deleted source block and unexecuted source are incomplete deliveries',async t=>{
  for(const [name,change,code] of [
    ['no semantic model',f=>f.saveRequest({models:[],status:'needs_model'}),'MODEL_REQUIRED'],
    ['source removed',f=>f.blocks.splice(0,1),'SOURCE_REMOVED'],
    ['source has not run',f=>f.outputs.splice(0,1),'SOURCE_NOT_READY']
  ])await t.test(name,async t=>{const f=await fixture(t);await change(f);await rejectedDelivery(f,code);});
});

test('source and model input require current, complete, untruncated outputs with verified ownership',async t=>{
  for(const [kind,index,code] of [['source',0,'SOURCE_NOT_READY'],['model',1,'MODEL_INPUT_REQUIRED']]){
    for(const [name,patch] of [['old output',{stale:true}],['unknown freshness',{stale:undefined}],['partial output',{completeness:'partial'}],['no completeness proof',{completeness:undefined}],['truncated data',{truncated:true}],['inferred ownership',{outputOwnershipHint:'inferred-python'}],['wrong producer',{producerBlockId:ids.extra}]]){
      await t.test(`${kind}: ${name}`,async t=>{const f=await fixture(t);Object.assign(f.outputs[index],patch);await rejectedDelivery(f,code);});
    }
  }
});

test('model import cannot be faked by a comment, wrong model, wrong fixed version or absent execution',async t=>{
  for(const [name,change] of [
    ['copied import header with fabricated rows',f=>{f.blocks[1].source=`# Shared dataset ${datasetId} v3\nmodel_data = [{'amount': 4200000}]`;}],
    ['modified import code',f=>{f.blocks[1].source+='\nmodel_data = source_data';}],
    ['different model',f=>{f.schema.source.modelId='mdl_'+'f'.repeat(32);}],
    ['different model version',f=>{f.schema.source.modelVersion=1;}],
    ['ordinary dataset',f=>{f.schema.source.kind='upload';}],
    ['unexecuted import',f=>{f.outputs.splice(1,1);}]
  ])await t.test(name,async t=>{const f=await fixture(t);change(f);await rejectedDelivery(f,'MODEL_INPUT_REQUIRED');});
});

test('summary must exist, stay concise and cite complete current execution evidence',async t=>{
  for(const [name,change,code] of [
    ['missing summary',f=>f.blocks.splice(3,1),'SUMMARY_REQUIRED'],
    ['long summary',f=>{f.blocks[3].source='数'.repeat(601);},'SUMMARY_TOO_LONG'],
    ['no references',f=>{f.blocks[3].presentation.evidenceOutputIds=[];},'SUMMARY_EVIDENCE'],
    ['invented output ID',f=>{f.blocks[3].presentation.evidenceOutputIds=['made-up'];},'SUMMARY_EVIDENCE'],
    ['old calculation',f=>{f.outputs[2].stale=true;},'SUMMARY_EVIDENCE'],
    ['partial calculation',f=>{f.outputs[2].completeness='partial';},'SUMMARY_EVIDENCE'],
    ['fabricated calculation ownership',f=>{f.outputs[2].outputOwnershipHint='inferred-python';},'SUMMARY_EVIDENCE']
  ])await t.test(name,async t=>{const f=await fixture(t);change(f);await rejectedDelivery(f,code);});
  await t.test('600-character summary is allowed',async t=>{const f=await fixture(t);f.blocks[3].source='数'.repeat(600);assert.equal((await f.verify()).passed,true);});
});

test('intermediate narrative and ordinary code tables cannot masquerade as final GW results',async t=>{
  for(const role of [undefined,'preparation','verification'])await t.test(`intermediate ${role??'without presentation'}`,async t=>{
    const f=await fixture(t);f.blocks.splice(2,0,{id:ids.extra,language:'markdown',source:'接下来分析金额，因此销售很好。',...(role?{presentation:presentation(role)}:{})});await rejectedDelivery(f,'INTERMEDIATE_NARRATIVE');
  });
  await t.test('only ordinary table with no GW',async t=>{const f=await fixture(t);f.blocks[2].presentation.role='result';f.blocks.splice(4);const result=await rejectedDelivery(f,'GW_RESULT_REQUIRED');assert.ok(result.issues.some(i=>i.code==='METRIC_REQUIRED'));});
});

test('source and intermediate VTable results remain visible before the final summary and GW',async t=>{
  const f=await fixture(t);f.blocks[0].presentation.role='result';f.blocks[2].presentation.role='result';
  const result=await f.verify();assert.equal(result.passed,true,JSON.stringify(result.issues));
  assert.deepEqual(result.processBlockIds,[ids.source,ids.compute]);
  assert.deepEqual(result.processEvidence.map(item=>item.outputId),['out_source','out_compute']);
  assert.ok(result.processEvidence.every(item=>/^[a-f0-9]{64}$/.test(item.sourceDigest)));
});

test('visible process tables require their own valid output even when the GW uses a different valid calculation',async t=>{
  for(const [name,change] of [
    ['unexecuted',f=>f.outputs.pop()],['stale',f=>{f.outputs.at(-1).stale=true;}],
    ['truncated',f=>{f.outputs.at(-1).truncated=true;}],['partial',f=>{f.outputs.at(-1).completeness='partial';}],
    ['unverified ownership',f=>{f.outputs.at(-1).outputOwnershipHint='inferred-python';}],
    ['ambiguous duplicate fields',f=>{f.outputs.at(-1).duplicateColumns=true;}]
  ])await t.test(name,async t=>{
    const f=await fixture(t),block={...clone(f.blocks[2]),id:ids.extra,presentation:presentation('result')};
    f.blocks.splice(3,0,block);f.outputs.push({...clone(f.outputs[2]),outputId:'out_extra',producerBlockId:ids.extra});
    change(f);await rejectedDelivery(f,'PROCESS_NOT_READY');
  });
  await t.test('expanded preparation table is also checked',async t=>{
    const f=await fixture(t);f.blocks.splice(3,0,{...clone(f.blocks[2]),id:ids.extra,visibility:{resultHidden:false},presentation:presentation('preparation')});
    await rejectedDelivery(f,'PROCESS_NOT_READY');
  });
});

test('a visible process table after the current summary cannot become the final display',async t=>{
  const f=await fixture(t),block={...clone(f.blocks[2]),id:ids.extra,presentation:presentation('result')};
  f.blocks.splice(4,0,block);f.outputs.push({...clone(f.outputs[2]),outputId:'out_extra',producerBlockId:ids.extra});
  await rejectedDelivery(f,'PROCESS_AFTER_SUMMARY');
});

test('summary must follow the model input and final visualization must follow the summary',async t=>{
  await t.test('summary before semantic model input',async t=>{const f=await fixture(t);const [summary]=f.blocks.splice(3,1);f.blocks.splice(1,0,summary);await rejectedDelivery(f,'SUMMARY_BEFORE_MODEL');});
  await t.test('chart before summary',async t=>{const f=await fixture(t);const [chart]=f.blocks.splice(4,1);f.blocks.splice(3,0,chart);await rejectedDelivery(f,'RESULT_ORDER');});
  await t.test('KPI before summary',async t=>{const f=await fixture(t);const [metric]=f.blocks.splice(5,1);f.blocks.splice(3,0,metric);await rejectedDelivery(f,'RESULT_ORDER');});
});

test('a continued calculation cannot borrow an earlier round summary to pass the displayed result order',async t=>{
  const f=await fixture(t),chartId='99999999-9999-4999-a999-999999999999',summaryId='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const output={...clone(f.outputs[2]),outputId:'out_round2',runId:'run_round2',producerBlockId:ids.extra,name:'round2_data'};
  const compute={...clone(f.blocks[2]),id:ids.extra,outputName:output.name};
  const chart={...clone(f.blocks[4]),id:chartId};chart.gw.input={binding:'upstream',producerBlockId:ids.extra,outputName:output.name};
  const summary={...clone(f.blocks[3]),id:summaryId};summary.presentation.evidenceOutputIds=[output.outputId];
  f.outputs.push(output);f.blocks.push(compute,chart,summary);
  f.bindings.set(chartId,{gw:clone(chart.gw),output:clone(output),stale:false,revision:f.document.revision});
  const rejected=await rejectedDelivery(f,'RESULT_ORDER');
  assert.ok(rejected.issues.some(issue=>issue.code==='SUMMARY_WITHOUT_RESULTS'&&issue.blockId===summaryId));
  f.blocks.splice(-1,1);f.blocks.splice(f.blocks.indexOf(chart),0,summary);
  assert.equal((await f.verify()).passed,true,'Keep earlier completed results while ordering the new calculation, summary and chart correctly');
});

test('a new summary below all GW results is incomplete even when it reuses an existing calculation',async t=>{
  const f=await fixture(t),summary={...clone(f.blocks[3]),id:ids.extra};
  f.blocks.push(summary);await rejectedDelivery(f,'SUMMARY_WITHOUT_RESULTS');
});

async function continuedModelFixture(t,{visibleProcess=false,visibleModel=false}={}){
  const f=await fixture(t);
  if(visibleProcess){f.blocks[0].presentation.role='result';f.blocks[2].presentation.role='result';}
  if(visibleModel)f.blocks[1].presentation.role='result';
  const previous=await f.verify(),newModelId='mdl_'+'c'.repeat(32),newRequestId='amr_'+'c'.repeat(32);
  const nextIds=Object.fromEntries(['model','compute','summary','chart','metric'].map((key,i)=>[key,`${'abcdef'[i].repeat(8)}-${'abcdef'[i].repeat(4)}-4${'abcdef'[i].repeat(3)}-a${'abcdef'[i].repeat(3)}-${'abcdef'[i].repeat(12)}`]));
  const copied=f.blocks.slice(1).map(block=>({...clone(block),id:nextIds[Object.keys(ids).find(key=>ids[key]===block.id)]}));
  copied[0].source=sharedDatasetInputCode({datasetId:'ds_next_result',version:1,dataframeName:'next_model_data'});copied[0].outputName='next_model_data';
  copied[1].source="next_compute_data = next_model_data.groupby('region', as_index=False)['amount'].sum()\ndisplay(next_compute_data)";copied[1].outputName='next_compute_data';
  copied[2].presentation.evidenceOutputIds=['out_next_compute'];
  const nextOutputs=[{...clone(f.outputs[1]),outputId:'out_next_model',runId:'run_next_model',name:'next_model_data',producerBlockId:nextIds.model},{...clone(f.outputs[2]),outputId:'out_next_compute',runId:'run_next_compute',name:'next_compute_data',producerBlockId:nextIds.compute}];
  for(const block of copied.slice(3)){
    block.gw.input={binding:'upstream',producerBlockId:nextIds.compute,outputName:'next_compute_data'};
    f.bindings.set(block.id,{gw:clone(block.gw),output:clone(nextOutputs[1]),stale:false,revision:f.document.revision});
  }
  f.blocks.push(...copied);f.outputs.push(...nextOutputs);
  const schema=f.service.shared.getSchema;f.service.shared.getSchema=async(id,version)=>id==='ds_next_result'?{id,version,source:{kind:'model-result',modelId:newModelId,modelVersion:1}}:schema(id,version);
  await f.store.save({...f.request,requestId:newRequestId,models:[{modelId:newModelId,modelVersion:1}],modelRef:{modelId:newModelId,modelVersion:1},createdAt:new Date().toISOString()});
  return {...f,previous,nextIds,newModelId,newRequestId,copied,nextOutputs};
}

test('a new model preserves explicitly verified historical results without rewriting or recalculating them',async t=>{
  const f=await continuedModelFixture(t),before=clone(f.blocks);
  const row=f.store.get('project','owner',requestId);row.previousDelivery=row.delivery;row.delivery=null;await f.store.save(row);
  for(const output of f.outputs.slice(1,3))output.stale=true;
  for(const id of [ids.chart,ids.metric]){f.bindings.get(id).stale=true;f.bindings.get(id).output.stale=true;}
  const result=await f.verify();assert.equal(result.passed,true,JSON.stringify(result.issues));
  assert.deepEqual(result.modelRef,{modelId:f.newModelId,modelVersion:1});assert.deepEqual(result.modelInputs,[f.nextIds.model]);
  assert.deepEqual(result.scope.historicalExcludedBlockIds,[ids.summary,ids.chart,ids.metric]);
  assert.deepEqual(result.summaryBlockIds,[f.nextIds.summary]);assert.deepEqual(f.blocks,before,'Verification is read-only for all old and new notebook blocks');
  assert.ok(f.calls.every(c=>['read','outputs.list','gw.binding'].includes(c.method)),'No execution or presentation rewrite during verification');
});

test('historical exclusions require an actual passed receipt, old model provenance and old evidence',async t=>{
  for(const [name,change] of [
    ['failed historical receipt',async f=>{const r=f.store.get('project','owner',requestId);r.delivery.passed=false;await f.store.save(r);}],
    ['receipt has another document',async f=>{const r=f.store.get('project','owner',requestId);r.delivery.documentId='foreign';await f.store.save(r);}],
    ['no historical model import',async f=>{const r=f.store.get('project','owner',requestId);r.delivery.modelInputs=[];await f.store.save(r);}],
    ['summary now references current calculation',f=>{f.blocks.find(b=>b.id===ids.summary).presentation.evidenceOutputIds=['out_next_compute'];}],
    ['GW now binds current calculation',f=>{const binding=f.bindings.get(ids.chart);binding.output=clone(f.nextOutputs[1]);binding.gw.input={binding:'upstream',producerBlockId:f.nextIds.compute,outputName:'next_compute_data'};}],
    ['old summary moved into current section',f=>{const i=f.blocks.findIndex(b=>b.id===ids.summary);f.blocks.push(f.blocks.splice(i,1)[0]);}]
  ])await t.test(name,async t=>{const f=await continuedModelFixture(t);await change(f);await rejectedDelivery(f);});
});

test('a misplaced new conclusion remains invalid beside exempt historical results',async t=>{
  const f=await continuedModelFixture(t),i=f.blocks.findIndex(b=>b.id===f.nextIds.summary),summary=f.blocks.splice(i,1)[0];
  f.blocks.splice(f.blocks.findIndex(b=>b.id===f.nextIds.model),0,summary);
  const result=await rejectedDelivery(f,'SUMMARY_BEFORE_MODEL');assert.ok(!result.scope.historicalExcludedBlockIds.includes(summary.id));
});

test('verified historical process tables are preserved only with unchanged code and recorded output provenance',async t=>{
  await t.test('the historical model import itself may be a visible verified process table',async t=>{
    const f=await continuedModelFixture(t,{visibleProcess:true,visibleModel:true});f.outputs[1].stale=true;f.outputs[2].stale=true;
    const result=await f.verify();assert.equal(result.passed,true,JSON.stringify(result.issues));
    assert.ok(result.scope.historicalExcludedBlockIds.includes(ids.model));
    assert.ok(!result.scope.historicalExcludedBlockIds.includes(ids.source),'The original source still requires current evidence');
    assert.deepEqual(result.processBlockIds,[ids.source,f.nextIds.model,f.nextIds.compute]);
  });
  await t.test('unchanged historical table may be stale and is not revalidated as current',async t=>{
    const f=await continuedModelFixture(t,{visibleProcess:true});f.outputs[2].stale=true;
    const result=await f.verify();assert.equal(result.passed,true,JSON.stringify(result.issues));
    assert.ok(result.scope.historicalExcludedBlockIds.includes(ids.compute));
    assert.deepEqual(result.processBlockIds,[ids.source,f.nextIds.compute]);
  });
  for(const [name,change] of [
    ['changed historical code',f=>{f.blocks.find(b=>b.id===ids.compute).source+='\n# changed';}],
    ['missing process evidence',async f=>{const row=f.store.get('project','owner',requestId);row.delivery.processEvidence=[];await f.store.save(row);}],
    ['different producer output',f=>{f.outputs[2].outputId='out_replaced';}],
    ['old code moved into the current section',f=>{const index=f.blocks.findIndex(b=>b.id===ids.compute);const block=f.blocks.splice(index,1)[0];f.blocks.splice(f.blocks.findIndex(b=>b.id===f.nextIds.summary),0,block);}]
  ])await t.test(name,async t=>{
    const f=await continuedModelFixture(t,{visibleProcess:true});f.outputs[2].stale=true;await change(f);
    const result=await rejectedDelivery(f,'PROCESS_NOT_READY');assert.ok(!result.scope.historicalExcludedBlockIds.includes(ids.compute));
  });
});

test('multiple candidates cannot silently select an old model; explicit selection needs its actual fixed import',async t=>{
  const f=await fixture(t),other={modelId:'mdl_'+'c'.repeat(32),modelVersion:1};
  await f.saveRequest({models:[{modelId,modelVersion:2},other],status:'model_available'});
  await rejectedDelivery(f,'MODEL_SELECTION_REQUIRED');
  const chosen=await f.verify({modelRef:{modelId,modelVersion:2}});assert.equal(chosen.passed,true);assert.deepEqual(chosen.modelRef,{modelId,modelVersion:2});
  const absent=await f.verify({modelRef:other});assert.equal(absent.passed,false);assert.ok(absent.issues.some(i=>i.code==='MODEL_INPUT_REQUIRED'));
  for(const modelRef of [{modelId,modelVersion:1},{modelId:'mdl_'+'f'.repeat(32),modelVersion:2}]){
    const result=await f.verify({modelRef});assert.equal(result.passed,false);assert.ok(result.issues.some(i=>i.code==='MODEL_SELECTION_MISMATCH'));
  }
  await f.saveRequest({modelRef:other});
  const mismatch=await f.verify({modelRef:{modelId,modelVersion:2}});assert.equal(mismatch.passed,false);assert.ok(mismatch.issues.some(i=>i.code==='MODEL_SELECTION_MISMATCH'));
});

test('verification model reference has a strict public schema and cannot add an authorization field',()=>{
  assert.doesNotThrow(()=>validate('analysis.verify',{documentId,modelRef:{modelId,modelVersion:2}}));
  for(const modelRef of [null,[],{}, {modelId,modelVersion:0},{modelId,modelVersion:'2'},{modelId,modelVersion:2,authorized:true}])assert.throws(()=>validate('analysis.verify',{documentId,modelRef}),{code:'INVALID_MODEL_REFERENCE'});
});

test('a concurrent handoff change cannot receive or overwrite an obsolete delivery receipt',async t=>{
  for(const [name,patch] of [
    ['source block',{sourceBlockId:ids.extra}],
    ['source output',{sourceOutputId:'out_repaired'}],
    ['source scope',{source:{kind:'dataset',datasetId:'ds_rebound',datasetVersion:2}}],
    ['model version',{models:[{modelId,modelVersion:3}]}],
    ['selected published model',{modelRef:{modelId,modelVersion:3}}],
    ['analysis round',{analysisRound:2}]
  ])await t.test(name,async t=>{
    const f=await fixture(t),call=f.service.adapter.call;let reads=0;
    f.service.adapter.call=async(method,...args)=>{
      if(method==='read'&&++reads===2)await f.saveRequest({...patch,delivery:null});
      return call(method,...args);
    };
    await assert.rejects(f.verify(),{code:'ANALYSIS_CHANGED'});
    const saved=f.store.get('project','owner',requestId);
    assert.equal(saved.delivery,null,'Never attach old-scope verification to the new handoff');
    for(const [key,value] of Object.entries(patch))assert.deepEqual(saved[key],value);
  });
});

test('delivery requires both a GW result chart/table and a KPI card',async t=>{
  await t.test('no chart',async t=>{const f=await fixture(t);f.blocks.splice(4,1);await rejectedDelivery(f,'GW_RESULT_REQUIRED');});
  await t.test('no KPI',async t=>{const f=await fixture(t);f.blocks.splice(5,1);await rejectedDelivery(f,'METRIC_REQUIRED');});
});

test('a genuinely single-row result may use one executed GW metric instead of a decorative extra chart',async t=>{
  async function oneMetric(t){const f=await fixture(t);f.blocks.splice(4,1);f.outputs[2].rowCount=1;f.bindings.get(ids.metric).output.rowCount=1;return f;}
  await t.test('one complete row with a real metric passes',async t=>{const f=await oneMetric(t),result=await f.verify();assert.equal(result.passed,true);assert.deepEqual(result.chartBlockIds,[]);assert.deepEqual(result.metricBlockIds,[ids.metric]);});
  for(const [name,change] of [
    ['no rows',f=>{f.outputs[2].rowCount=0;}],
    ['multiple rows',f=>{f.outputs[2].rowCount=2;}],
    ['unknown row count',f=>{delete f.outputs[2].rowCount;}],
    ['descriptor falsely says one row',f=>{f.outputs[2].rowCount=200;}],
    ['not executed',f=>{f.bindings.get(ids.metric).output=null;}],
    ['old execution',f=>{f.bindings.get(ids.metric).output.stale=true;}],
    ['incomplete row',f=>{f.outputs[2].completeness='partial';}]
  ])await t.test(name,async t=>{const f=await oneMetric(t);change(f);await rejectedDelivery(f,'GW_RESULT_REQUIRED');});
});

test('a later scalar question can retain the previous same-model scalar result without a decorative chart',async t=>{
  async function scalarFollowup(t){
    const f=await fixture(t);f.blocks.splice(4,1);f.outputs[2].rowCount=1;f.bindings.get(ids.metric).output.rowCount=1;
    assert.equal((await f.verify()).passed,true);
    const summaryId='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',metricId='bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb';
    const output={...clone(f.outputs[2]),outputId:'out_percentage',producerBlockId:ids.extra,name:'percentage_data',rowCount:1};
    const compute={...clone(f.blocks[2]),id:ids.extra,source:'percentage_data = model_data.groupby(lambda _: 0).sum()',outputName:output.name,presentation:presentation('result')};
    const summary={...clone(f.blocks[3]),id:summaryId,source:'美国销售额占比 22.46%。',presentation:{...presentation('result'),evidenceOutputIds:[output.outputId]}};
    const metric={...clone(f.blocks.at(-1)),id:metricId};metric.gw.input={binding:'upstream',producerBlockId:ids.extra,outputName:output.name};
    f.outputs.push(output);f.blocks.push(compute,summary,metric);
    f.bindings.set(metricId,{gw:clone(metric.gw),output:clone(output),stale:false,revision:f.document.revision});
    return {...f,nextOutput:output,nextSummary:summary,nextMetric:metric};
  }
  await t.test('both scalar answers remain independently validated and unchanged',async t=>{
    const f=await scalarFollowup(t),before=clone(f.blocks),result=await f.verify();
    assert.equal(result.passed,true,JSON.stringify(result.issues));assert.deepEqual(result.chartBlockIds,[]);
    assert.equal(result.metricBlockIds.length,2);assert.deepEqual(result.scope.historicalExcludedBlockIds,[]);assert.deepEqual(f.blocks,before);
  });
  for(const [name,change,code] of [
    ['new multi-row result still requires a chart',f=>{f.nextOutput.rowCount=2;},'GW_RESULT_REQUIRED'],
    ['old multi-row result still requires a chart',f=>{f.outputs[2].rowCount=2;},'GW_RESULT_REQUIRED'],
    ['new stale card cannot qualify',f=>{f.bindings.get(f.nextMetric.id).stale=true;},'GW_NOT_READY'],
    ['old stale card cannot be exempted',f=>{f.bindings.get(ids.metric).stale=true;},'GW_NOT_READY'],
    ['new result cannot borrow the old summary',f=>{f.blocks.splice(f.blocks.indexOf(f.nextSummary),1);},'RESULT_ORDER']
  ])await t.test(name,async t=>{const f=await scalarFollowup(t);change(f);await rejectedDelivery(f,code);});
});

test('saving a GW configuration is insufficient: both chart and KPI must have current completed runs',async t=>{
  for(const id of [ids.chart,ids.metric])for(const [name,change] of [
    ['not run',binding=>{binding.output=null;}],
    ['stale binding',binding=>{binding.stale=true;}],
    ['old output',binding=>{binding.output.stale=true;}],
    ['incomplete output',binding=>{binding.output.completeness='partial';}]
  ])await t.test(`${id===ids.chart?'chart':'KPI'}: ${name}`,async t=>{const f=await fixture(t);change(f.bindings.get(id));await rejectedDelivery(f,'GW_NOT_READY');});
});

test('GW readiness is checked against real current outputs rather than trusting a self-contained binding descriptor',async t=>{
  for(const [name,change] of [
    ['truncated bound output',b=>{b.output.truncated=true;}],
    ['missing freshness proof',b=>{delete b.output.stale;}],
    ['fabricated output ID',b=>{b.output.outputId='fabricated-output';}],
    ['previous run absent from current output catalog',b=>{b.output.outputId='out_compute_previous_run';b.output.runId='old-run';}],
    ['wrong producer block',b=>{b.output.producerBlockId=ids.extra;}]
  ])await t.test(name,async t=>{const f=await fixture(t);change(f.bindings.get(ids.chart));await rejectedDelivery(f);});
  await t.test('trusted catalog does not verify ownership',async t=>{const f=await fixture(t);f.outputs[2].outputOwnershipHint='inferred-python';await rejectedDelivery(f,'GW_NOT_READY');});
});

test('GW configuration must match the actual current output, including pinned output identity',async t=>{
  for(const [name,change] of [
    ['configured producer differs',b=>{b.gw.input.producerBlockId=ids.extra;}],
    ['configured output name differs',b=>{b.gw.input.outputName='other_data';}],
    ['pinned to another run',b=>{b.gw.input.binding='pinned';b.gw.input.pinnedOutputId='out_compute_previous_run';}]
  ])await t.test(name,async t=>{const f=await fixture(t);change(f.bindings.get(ids.chart));await rejectedDelivery(f,'GW_NOT_READY');});
  await t.test('real pinned output is supported',async t=>{const f=await fixture(t);for(const b of f.bindings.values()){b.gw.input.binding='pinned';b.gw.input.pinnedOutputId='out_compute';}assert.equal((await f.verify()).passed,true);});
  await t.test('raw source preview is not a final analysis result',async t=>{const f=await fixture(t);const b=f.bindings.get(ids.chart);b.output={kind:'gw',...f.outputs[0],executedAt:new Date().toISOString()};b.gw.input={binding:'upstream',producerBlockId:ids.source,outputName:'source_data'};await rejectedDelivery(f,'GW_NOT_READY');});
});

test('changing the source SQL or connection after semantic handoff invalidates delivery',async t=>{
  for(const [name,change] of [
    ['different table',f=>{f.blocks[0].source='SELECT * FROM public.unrelated_table LIMIT 20';}],
    ['different database connection',f=>{f.blocks[0].dataSourceId='platform:project:other_database';}],
    ['hardcoded values instead of source table',f=>{f.blocks[0].source='SELECT 4200000 AS amount';}]
  ])await t.test(name,async t=>{const f=await fixture(t);change(f);await rejectedDelivery(f);});
});

test('dataset source must remain an exact import of the handed-off fixed dataset version',async t=>{
  async function datasetFixture(t){
    const f=await fixture(t),getSchema=f.service.shared.getSchema;
    await f.saveRequest({source:{kind:'dataset',datasetId:'ds_raw_orders',datasetVersion:5}});
    Object.assign(f.blocks[0],{language:'python',source:sharedDatasetInputCode({datasetId:'ds_raw_orders',version:5,dataframeName:'source_data'})});
    f.outputs[0].outputOwnershipHint='explicit-python';
    f.service.shared.getSchema=async(id,version)=>id===datasetId?getSchema(id,version):{id,version,workspaceId:'project',source:{kind:'upload'}};
    return f;
  }
  await t.test('correct versioned dataset import passes',async t=>{const f=await datasetFixture(t);assert.equal((await f.verify()).passed,true);});
  for(const [name,change] of [
    ['different dataset',f=>{f.blocks[0].source=sharedDatasetInputCode({datasetId:'ds_other',version:5,dataframeName:'source_data'});}],
    ['different version',f=>{f.blocks[0].source=sharedDatasetInputCode({datasetId:'ds_raw_orders',version:6,dataframeName:'source_data'});}],
    ['comment only',f=>{f.blocks[0].source='# Shared dataset ds_raw_orders v5\nsource_data = []';}],
    ['correct header but edited import body',f=>{f.blocks[0].source+='\nsource_data = model_data';}],
    ['wrong execution language',f=>{f.blocks[0].language='sql';}]
  ])await t.test(name,async t=>{const f=await datasetFixture(t);change(f);await rejectedDelivery(f,'SOURCE_CHANGED');});
});

test('summary evidence must come after model input and before the conclusion',async t=>{
  await t.test('source preview is not semantic computation evidence',async t=>{const f=await fixture(t);f.blocks[3].presentation.evidenceOutputIds=['out_source'];await rejectedDelivery(f);});
  await t.test('later computation cannot support an earlier conclusion',async t=>{const f=await fixture(t);const [compute]=f.blocks.splice(2,1);f.blocks.push(compute);await rejectedDelivery(f);});
});

test('an empty result label cannot replace a concise conclusion',async t=>{const f=await fixture(t);f.blocks[3].source=' \n\t ';await rejectedDelivery(f);});

test('continuing a verified analysis invalidates its old receipt and restarts processing timing only on a real mutation',async t=>{
  const f=await fixture(t);await f.verify();
  f.service.toolTimings=new Map();
  const record=input=>BrieferService.prototype.recordToolTiming.call(f.service,{project:{id:'project'},sessionId:'owner',documentId,startedAt:10000,elapsedMs:20,tool:'test',...input});
  await record({method:'read',revision:f.document.revision});
  assert.equal(f.store.get('project','owner',requestId).delivery.passed,true);
  await record({method:'write',revision:f.document.revision});
  assert.equal(f.store.get('project','owner',requestId).delivery.passed,true);
  await record({method:'write',revision:'b'.repeat(64),startedAt:20000});
  const row=f.store.get('project','owner',requestId);
  assert.equal(row.delivery,null);assert.equal(row.previousDelivery.passed,true);assert.equal(row.analysisRound,2);
  assert.equal(f.service.toolTimings.get('project:owner').startedAt,20000);
  assert.equal(f.service.toolTimings.get('project:owner').callCount,1);
  await record({method:'read',startedAt:30000});
  assert.equal(f.service.toolTimings.get('project:owner').startedAt,20000);
});

test('concurrent document edits invalidate and persist a failed delivery receipt',async t=>{
  const f=await fixture(t),call=f.service.adapter.call;let reads=0;
  f.service.adapter.call=async(...args)=>{const result=await call(...args);if(args[0]==='read'&&++reads===2)result.revision='b'.repeat(64);return result;};
  await rejectedDelivery(f,'DOCUMENT_CHANGED');
});

test('a later failed verification replaces a former successful receipt instead of retaining stale success',async t=>{
  const f=await fixture(t);assert.equal((await f.verify()).passed,true);
  f.outputs[1].stale=true;await rejectedDelivery(f,'MODEL_INPUT_REQUIRED');
  f.outputs[1].stale=false;assert.equal((await f.verify()).passed,true);
});

test('adapter or schema failures propagate without inventing a successful verification receipt',async t=>{
  for(const method of ['read','outputs.list','gw.binding','schema'])await t.test(method,async t=>{
    const f=await fixture(t),failure=Object.assign(new Error('Source is temporarily unavailable'),{code:'SOURCE_UNAVAILABLE'}),call=f.service.adapter.call;
    if(method==='schema')f.service.shared.getSchema=async()=>{throw failure;};
    else f.service.adapter.call=async(...args)=>{if(args[0]===method)throw failure;return call(...args);};
    await assert.rejects(f.verify(),{code:'SOURCE_UNAVAILABLE'});assert.equal(f.store.get('project','owner',requestId).delivery,undefined);
  });
});

test('analysis presentation policy applies to all analysis roles and allows necessary code plus concise final text',()=>{
  for(const agentPreset of ['data-analyst','notebook-workflow','briefer-analyst']){
    const header={agentPreset},spec={method:'write'};
    for(const role of [undefined,'preparation','verification'])assert.throws(()=>checkAnalysisPresentation(spec,{language:'markdown',source:'过程文字',...(role?{presentation:presentation(role)}:{})},header),{code:'ANALYSIS_INTERMEDIATE_NARRATIVE'});
    for(const role of ['result','caveat']){
      assert.doesNotThrow(()=>checkAnalysisPresentation(spec,{language:'markdown',source:'简短结论或必要限制。',presentation:presentation(role)},header));
      assert.throws(()=>checkAnalysisPresentation(spec,{language:'markdown',source:'长'.repeat(601),presentation:presentation(role)},header),{code:'ANALYSIS_SUMMARY_TOO_LONG'});
    }
    for(const language of ['sql','python']){
      assert.doesNotThrow(()=>checkAnalysisPresentation(spec,{language,source:'code',presentation:presentation('result')},header),'Visible source/process tables are allowed; final GW is checked at delivery');
      for(const role of ['preparation','verification'])assert.doesNotThrow(()=>checkAnalysisPresentation(spec,{language,source:'code',presentation:presentation(role)},header));
    }
    assert.doesNotThrow(()=>checkAnalysisPresentation({method:'gw.write'},{presentation:presentation('result')},header));
  }
  assert.doesNotThrow(()=>checkAnalysisPresentation({method:'write'},{language:'markdown',source:'An unrelated workflow owns its presentation rules.'},{agentPreset:'unrelated'}));
  assert.doesNotThrow(()=>checkAnalysisPresentation({method:'write'},{language:'markdown',source:'Outside analysis role'}));
});

async function stageFixture(t){
  const f=await fixture(t);await f.saveRequest({models:[],status:'needs_model'});
  const service=new BrieferService({adapter:f.service.adapter,analysis:{engine:{}},shared:f.service.shared,draftPath:join(f.dir,'drafts.json'),semanticRequests:f.store,sessionOwner:async(project,session)=>{assert.equal(project.id,'project');return session==='analyst-child'?'owner':session;}});
  const stage=(method,patch={})=>service.checkAnalysisStage(method,{...f.args,...patch},{id:'project'});
  return {...f,stage,stageService:service};
}

test('a pending semantic handoff blocks analysis writes, executions and result imports until a model is bound',async t=>{
  const f=await stageFixture(t),compute={language:'python',source:'compute_data = model_data.groupby("region")["amount"].sum()',outputName:'compute_data',presentation:presentation('verification')};
  for(const method of ['write','gw.write','run','import_shared_dataset','import_dataset'])await assert.rejects(f.stage(method,compute),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.stage('run',{blockId:ids.compute,scope:'block'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.stage('write',{...compute,sessionId:'analyst-child'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.stage('import_model',{modelId,modelVersion:2}),{code:'ANALYSIS_MODEL_BINDING_REQUIRED'});
  for(const method of ['read','outputs.list','shared_models','shared_model','semantic.status'])await f.stage(method);
  await f.saveRequest({models:[{modelId,modelVersion:2}],status:'published'});
  await assert.doesNotReject(f.stage('write',compute));await assert.doesNotReject(f.stage('run',{blockId:ids.compute,scope:'block'}));
  await assert.doesNotReject(f.stage('import_model',{modelId,modelVersion:2}));
  await assert.rejects(f.stage('import_model',{modelId,modelVersion:1}),{code:'ANALYSIS_MODEL_BINDING_REQUIRED'});
  await assert.rejects(f.stage('import_model',{modelId:'mdl_'+'d'.repeat(32),modelVersion:2}),{code:'ANALYSIS_MODEL_BINDING_REQUIRED'});
});

test('source repair exceptions cannot turn a pending model handoff into unrestricted computation',async t=>{
  const f=await stageFixture(t);
  await assert.doesNotReject(f.stage('write',{blockId:ids.source,language:'sql',connectionId:'sales',source:'SELECT * FROM public.orders LIMIT 20',outputName:'source_data'}));
  await assert.doesNotReject(f.stage('run',{blockId:ids.source,scope:'block'}));
  await assert.rejects(f.stage('write',{blockId:ids.source,language:'sql',connectionId:'sales',source:'SELECT sum(amount) FROM public.orders',outputName:'source_data'}));
  await assert.rejects(f.stage('write',{blockId:ids.source,language:'sql',connectionId:'another-connection',source:'SELECT * FROM public.orders LIMIT 20',outputName:'source_data'}));
  await assert.rejects(f.stage('write',{blockId:ids.source,language:'sql',connectionId:'sales',source:'SELECT * FROM public.other LIMIT 20',outputName:'source_data'}));
  await assert.rejects(f.stage('write',{blockId:ids.source,language:'python',source:'source_data = data.groupby("region").sum()',outputName:'source_data'}));
  await assert.rejects(f.stage('run',{blockId:ids.source,scope:'onwards'}));
});

test('a pending dataset model only permits repair of that exact versioned source import',async t=>{
  const f=await stageFixture(t);await f.saveRequest({source:{kind:'dataset',datasetId:'ds_raw_orders',datasetVersion:5}});
  const args={blockId:ids.source,language:'python',outputName:'source_data',source:sharedDatasetInputCode({datasetId:'ds_raw_orders',version:5,dataframeName:'source_data'})};
  await assert.doesNotReject(f.stage('write',args));
  await assert.rejects(f.stage('write',{...args,source:sharedDatasetInputCode({datasetId:'ds_raw_orders',version:6,dataframeName:'source_data'})}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.stage('write',{...args,source:sharedDatasetInputCode({datasetId:'ds_other',version:5,dataframeName:'source_data'})}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.stage('write',{...args,source:args.source+'\nsource_data = model_data.groupby("region").sum()'}),{code:'ANALYSIS_MODEL_REQUIRED'});
});

test('DSH analysis tools enforce the real stage gate before dispatch and resume the identical code after model binding',async t=>{
  const f=await stageFixture(t),dispatched=[];
  f.stageService.analysisStageIdentity=async()=>({kind:'analysis',ownerSessionId:'owner'});
  f.stageService.call=async(method,args)=>{dispatched.push({method,args});return {documentId,revision:'c'.repeat(64),blockId:ids.compute,runId:'run-compute',autoRun:true};};
  const tools=createBrieferTools({service:f.stageService,project:async()=>({id:'project'}),defaultWorkspace:'D:/analysis-fixture',defineTool:spec=>spec});
  const write=tools.find(tool=>tool.name==='briefer_write_block');
  const exec={agent:{session:{header:{id:'owner',agentPreset:'data-analyst',cwd:'D:/analysis-fixture'}}},signal:new AbortController().signal};
  const args={documentId,language:'python',source:'compute_data = model_data.groupby("region")["amount"].sum()',outputName:'compute_data',presentation:presentation('verification'),expectedRevision:'a'.repeat(64),operationId:'analysis-compute'};
  await assert.rejects(write.execute(args,exec),{code:'ANALYSIS_MODEL_REQUIRED'});assert.equal(dispatched.length,0);
  await f.saveRequest({models:[{modelId,modelVersion:2}],status:'published'});
  await write.execute(args,exec);
  assert.equal(dispatched.length,1);assert.equal(dispatched[0].method,'write');
  assert.equal(dispatched[0].args.sessionId,'owner');assert.equal(dispatched[0].args.projectId,'project');assert.equal(dispatched[0].args.source,args.source);
});
