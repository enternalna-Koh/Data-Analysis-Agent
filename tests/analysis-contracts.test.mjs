import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import engine from '../graphic-analysis/dist/engine.cjs';
import {AnalysisService} from '../graphic-analysis/service/analysis-service.mjs';
import {repairProjectHistories} from '../graphic-analysis/service/history-maintenance.mjs';
import {createAnalysisTools} from '../dsh-web/profiles/web/local-plugins/graphic-analysis/tools.js';
import {payloadSchemas,validatePayload} from '../analysis-contracts/operations.mjs';
const fields=[{fid:'f1',name:'产线',semanticType:'nominal',analyticType:'dimension'},{fid:'f2',name:'产量',semanticType:'quantitative',analyticType:'measure'},{fid:'f3',name:'不良数',semanticType:'quantitative',analyticType:'measure'}];
const spec={name:'产量',mark:'bar',x:'fid:f1',y:{field:'fid:f2',aggregate:'sum'}};
const op=()=>randomUUID();
async function fixture(){const directory=await mkdtemp(resolve('.runtime/contract-test-'));const service=new AnalysisService({directory,engine,prepareTimeoutMs:10});const project=await service.initialize(directory);const dataset=await service.call('import',{projectId:project.id,name:'契约',rows:[{产线:'A',产量:10,不良数:1},{产线:'B',产量:20,不良数:2}],operationId:op()});return {directory,service,project,args:{projectId:project.id,datasetId:dataset.id}};}
const badCharts=[
  [{stack:true},'stack'],[{sort:{fid:'f2',order:'desc'}},'sort'],
  [{filters:[{fid:'f2',rule:{type:'range',value:[120,null]}}]},'filters'],
  [{filters:[{field:'fid:f2',range:[120]}]},'filters[0].range'],
  [{filters:[{field:'fid:f2',range:[300,120]}]},'filters[0].range'],
  [{y:{field:'fid:f2',sort:{order:'desc'}}},'y.sort'],
  [{stack:'center'},'stack'],[{sort:'desc'},'sort'],[{unexpected:true},'unexpected'],
  [{filters:[{field:'fid:f1',oneOf:['A'],notIn:['B']}]},'filters[0]']
];
test('create and update reject the same malformed shared parameters, with useful paths',()=>{
  const original=engine.createChart(spec,fields,'chart');
  for(const [bad,path] of badCharts){
    for(const mode of ['create','update']){
      assert.throws(()=>mode==='create'?engine.createChart({...spec,...bad},fields,'bad'):engine.updateChart(original.history,bad,fields),e=>{
        assert.equal(e.code,'INVALID_CHART');assert.ok(e.details.path.includes(path),`${e.details.path} should include ${path}`);assert.doesNotMatch(e.message,/startsWith|\.map is not/);return true;
      });
    }
  }
  assert.throws(()=>engine.createChart({...spec,config:{geoms:['bar']}},fields,'bad'),e=>e.details.path==='spec.config');
});
test('invalid requests never prepare drafts, save a revision or register an operation ID',async()=>{
  const f=await fixture();let prepares=0;f.service.subscribe(e=>{if(e.type==='prepare')prepares++;});
  await f.service.call('view.register',{projectId:f.project.id});
  const before=await readFile(f.service.repository.file(f.project.id),'utf8');
  for(const [bad] of badCharts) await assert.rejects(f.service.call('create',{...f.args,expectedRevision:1,operationId:op(),spec:{...spec,...bad}}),{code:'INVALID_CHART'});
  assert.equal(prepares,0);assert.equal(await readFile(f.service.repository.file(f.project.id),'utf8'),before);
});
test('top-level sort semantics agree across create/update and none clears only its target',()=>{
  const base=engine.createChart({...spec,x:{field:'fid:f1',sort:'ascending'}},fields,'chart');
  for(const sort of ['ascending','descending','none']){
    const created=engine.createChart({...spec,sort},fields,'chart');
    const updated=engine.updateChart(base.history,{sort},fields);
    assert.equal(created.chart.encodings.rows[0].sort,updated.chart.encodings.rows[0].sort);
    assert.equal(updated.chart.encodings.columns[0].sort,'ascending');
    assert.equal(updated.chart.encodings.rows[0].sort,sort==='none'?undefined:sort);
  }
  assert.throws(()=>engine.createChart({x:'fid:f1',sort:'descending'},fields,'chart'),e=>e.details.path==='spec.sort');
  assert.equal(engine.createChart({mark:'bar',stack:'normalize'},fields,'chart').chart.layout.stack,'normalize');
});
test('query validates sort arrays and directions; valid filter/aggregation/sort still computes',async()=>{
  const rows=[{f1:'A',f2:10},{f1:'B',f2:20}];
  for(const [step,path] of [[{type:'sort',by:'total',sort:'descending'},'by'],[{type:'sort',by:['total'],sort:'desc'},'sort'],[{type:'filter',filters:[{field:'f2',range:[0,10]}]},'filters[0].fid']]) {
    await assert.rejects(engine.query(rows,{workflow:[step]}),e=>{assert.equal(e.code,'INVALID_QUERY');assert.ok(e.details.path.endsWith(path));return true;});
  }
  const query={workflow:[{type:'filter',filters:[{fid:'f2',rule:{type:'range',value:[10,null]}}]},{type:'view',query:[{op:'aggregate',groupBy:['f1'],measures:[{field:'f2',agg:'sum',asFieldKey:'total'}]}]},{type:'sort',by:['total'],sort:'descending'}]};
  assert.deepEqual(await engine.query(rows,query),[{f1:'B',total:20},{f1:'A',total:10}]);
});
test('computed SQL errors identify the expression and supply a quoted example',()=>{
  assert.throws(()=>engine.createChart({...spec,computed:[{name:'不良率',expr:'sum(不良数) / sum(产量) * 100'}]},fields,'bad'),e=>e.code==='INVALID_CHART'&&e.details.path==='spec.computed[0].expr'&&e.details.example.includes('"产量"'));
  const chart=engine.createChart({...spec,y:'不良率',computed:[{name:'不良率',expr:'sum("不良数") / sum("产量") * 100',analyticType:'measure'}]},fields,'valid');
  assert.ok(chart.chart.encodings.rows[0].computed);
});
test('DSH exposes nested contracts and preserves structured failures without marking success',async()=>{
  let calls=0;const tools=createAnalysisTools({project:async()=>({id:'p'}),call:async()=>{calls++;}},'.');
  const tool=tools.find(t=>t.name==='analysis_create_chart');
  assert.deepEqual(tool.parameters.properties.spec.properties.sort.enum,['ascending','descending','none']);
  assert.equal(tool.parameters.properties.spec.additionalProperties,false);
  const args={datasetId:'d',expectedRevision:1,operationId:op(),spec:{...spec,sort:{order:'desc'}}};
  let error;try{await tool.execute(args,{});}catch(e){error=e;}
  assert.equal(error.code,'INVALID_ARGS');assert.equal(calls,0);
  const result={isError:true,error:{message:error.message,info:{code:error.code}},content:[]};
  const content=tool.finalizeContent({arguments:args},result);
  const parsed=JSON.parse(content[0].text);assert.equal(parsed.ok,false);assert.equal(parsed.error.details.path,'spec.sort');assert.equal(result.isError,true);
  for(const [method,{key,schema}] of Object.entries(payloadSchemas))for(const example of schema.examples??[])validatePayload(method,{[key]:example});
});
test('semantic errors survive the DSH error channel with code, path and example',async()=>{
  const f=await fixture();
  const tools=createAnalysisTools({project:cwd=>f.service.ensureProject(cwd),call:(m,a)=>f.service.call(m,a)},f.directory);
  const tool=tools.find(t=>t.name==='analysis_create_chart');
  const args={datasetId:f.args.datasetId,expectedRevision:1,operationId:op(),spec:{...spec,computed:[{name:'bad',expr:'sum(产量)'}]}};
  let error;try{await tool.execute(args,{});}catch(e){error=e;}
  assert.equal(error.code,'INVALID_CHART');
  const content=tool.finalizeContent({arguments:args},{isError:true,error:{message:error.message,info:{code:error.code}},content:[]});
  const value=JSON.parse(content[0].text);assert.equal(value.error.details.path,'spec.computed[0].expr');assert.ok(value.error.details.example);
  assert.equal((await f.service.call('document',f.args)).revision,1);
});
function legacyHistory(){
  const initial=engine.createChart(spec,fields,'legacy');
  const updated=engine.updateChart(initial.history,{sort:'descending'},fields);
  const raw=JSON.parse(updated.history);raw.base.encodings.rows[0].sort={fid:'f2',order:'desc'};
  return {raw,history:JSON.stringify(raw),current:engine.readHistory(updated.history)};
}
test('history validation catches bad bases even when current config is clean; repair retains undo',()=>{
  const {raw,history,current}=legacyHistory();
  assert.throws(()=>engine.validateHistory(history),e=>e.details.path==='history.base.encodings.rows[0].sort');
  const repaired=engine.repairLegacySortHistory(history);
  assert.deepEqual(repaired.chart,current);assert.deepEqual(JSON.parse(repaired.history).timeline,raw.timeline);
  assert.equal(JSON.parse(repaired.history).base.encodings.rows[0].sort,'descending');
  assert.equal(engine.repairLegacySortHistory(repaired.history).changes.length,0);
  raw.base.encodings.rows[0].sort={fid:'other',order:'desc'};
  assert.throws(()=>engine.repairLegacySortHistory(JSON.stringify(raw)),{code:'INVALID_HISTORY'});
});
test('manual commits reject corrupt history and offline repair preserves exact backup and increments revision',async()=>{
  const f=await fixture(),{history,current}=legacyHistory();
  const v=await f.service.call('view.register',{projectId:f.project.id});
  await assert.rejects(f.service.call('commit',{...f.args,viewId:v.id,viewToken:v.viewToken,expectedRevision:1,operationId:op(),histories:[history]}),{code:'INVALID_CHART'});
  await f.service.call('view.close',{viewId:v.id,viewToken:v.viewToken});
  await f.service.repository.transaction(f.project.id,state=>{state.datasets[f.args.datasetId].charts=[{chart:current,history}];return {document:state,value:null};});
  const before=await readFile(f.service.repository.file(f.project.id));
  const preview=await repairProjectHistories(f.service.repository,engine,f.project.id);assert.equal(preview.applied,false);assert.equal(preview.repairs.length,1);
  assert.deepEqual(await readFile(f.service.repository.file(f.project.id)),before);
  const repaired=await repairProjectHistories(f.service.repository,engine,f.project.id,{apply:true});assert.equal(repaired.applied,true);
  assert.deepEqual(await readFile(repaired.backup),before);
  const after=await f.service.read(f.project.id);assert.equal(after.datasets[f.args.datasetId].revision,2);assert.deepEqual(after.datasets[f.args.datasetId].charts[0].chart,JSON.parse(JSON.stringify(current)));
  assert.equal((await repairProjectHistories(f.service.repository,engine,f.project.id,{apply:true})).applied,false);
  assert.equal((await readdir(join(f.directory,'backups'))).length,2);
});
