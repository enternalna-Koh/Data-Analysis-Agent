import test from 'node:test';
import assert from 'node:assert/strict';
import {semanticToolDisplay} from '../semantic-modeling/dsh-adapter/render.mjs';
import {createSemanticTools} from '../semantic-modeling/dsh-adapter/tools.mjs';
import {createEditorContexts} from '../semantic-modeling/dsh-adapter/context.mjs';
import {defineTool} from '../dsh-web/profiles/web/node_modules/@deepseek-ai/dsh-tools/lib/index.js';
import {WORKFLOW_DISPLAY_LIMIT,WORKFLOW_DETAIL_LIMIT} from '../semantic-modeling/dsh-adapter/read-projection.mjs';

function receipt(){
  const evidence={id:'countries',sql:'select country, sum(amount) from invoice group by country',queryJobId:'cq_real',status:'passed',
    columns:[{name:'sql',type:'text'}],rows:[{sql:'actual data, not a SQL property to remove'}],rowCount:237,truncated:false,
    preview:{returnedRowCount:1,truncated:true,cacheAvailable:true,fullQueryResultAvailable:true}};
  return {id:'sem_real',revision:8,status:'validated',kind:'model_edit',workspaceId:'p_test',semanticProjectId:'smp_project',ownerSessionId:'root',
    source:{provider:'dataset',datasetId:'ds_real',datasetVersion:3},originalRequest:'按国家比较销售额；币种未知应保留说明。',
    candidate:{id:'mdl_real',name:'国家销售额',description:'真实已保存定义的说明',datasetId:'ds_real',datasetVersion:3,
      source:{query:'select country, sum(amount) as sales from source group by country'},dimensions:['country'],measures:[{name:'sales',aggregate:'sum',field:'sales'}],questions:[]},
    candidateHash:'candidate-hash',validationDigest:'validation-hash',analysisHash:'analysis-hash',publishTarget:{modelId:'mdl_real',expectedVersion:2},baseModelRef:{id:'mdl_real',version:2},
    analysisReport:{analysisHash:'analysis-hash',report:{request:'原始需求',summary:'已检查关联及口径',questions:[],assumptions:['币种未知'],evidenceIds:['countries']}},
    validation:{passed:true,sourceRowCount:2240,snapshotRowCount:237,checksTotal:9,checksPassed:9},review:{decision:'passed',candidateHash:'candidate-hash',findings:[]},reviewRequired:true,
    evidence:[evidence],analysisEvidence:[structuredClone(evidence)],evidenceRead:{tool:'semantic_read_workflow',scope:'query-result'},
    sql:{groupedSql:'select lots of generated sql',catalog:{schemas:[{tables:['large repeated directory']}]}},catalog:{schemas:[]},yaml:'name: 国家销售额\n...',
    error:null,modelRef:null,note:'尚未发布',queryContext:{kind:'dataset',datasetId:'ds_real',datasetVersion:3}};
}

test('routine tool display preserves all substantive workflow data while omitting only duplicate representations',async t=>{
  for(const name of ['semantic_read_workflow','semantic_query_source','semantic_workflow','semantic_record_analysis','semantic_record_review','semantic_save_model'])await t.test(name,()=>{
    const value=receipt(),before=structuredClone(value),display=semanticToolDisplay(name,{runId:value.id},value);
    assert.deepEqual(value,before,'display cannot mutate service state or execute result');
    for(const key of ['id','revision','status','kind','workspaceId','semanticProjectId','ownerSessionId','source','originalRequest','candidate','candidateHash','validationDigest','analysisHash',
      'publishTarget','baseModelRef','analysisReport','validation','review','reviewRequired','evidenceRead','error','modelRef','note','queryContext'])assert.deepEqual(display[key],value[key],key);
    for(const key of ['sql','catalog','snapshot','yaml'])assert.equal(Object.hasOwn(display,key),false,key);
    const {sql,...rest}=value.evidence[0];assert.deepEqual(display.evidence[0],rest);
    assert.equal(display.evidence[0].rows[0].sql,'actual data, not a SQL property to remove');
    const {sql:analysisSql,rows,columns,...reference}=value.analysisEvidence[0];
    assert.deepEqual(display.analysisEvidence[0],{...reference,contentOmitted:['sql','rows','columns']});
    assert.deepEqual(display.analysisEvidence[0].preview,value.analysisEvidence[0].preview,'coverage is not removed with repeated rows');
    assert.equal(display.renderInfo.mode,'compact');assert.equal(display.renderInfo.evidence.count,1);
    assert.deepEqual(display.renderInfo.sections.yaml,{tool:'semantic_read_workflow',arguments:{runId:value.id,detailSection:'yaml',detailRevision:8,detailOffset:0,detailLimit:12000}});
    assert.ok(display.renderInfo.omitted.includes('evidence[].sql'));
  });
});

test('oversized complete read remains valid JSON and preserves complete review inputs without duplicate evidence/definitions',()=>{
  const value=receipt();
  value.candidate.description='真实模型定义'.repeat(500);
  value.sql.candidate=structuredClone(value.candidate);
  value.yaml='name: 模型\ndescription: '+value.candidate.description;
  const evidence=Array.from({length:14},(_,i)=>({...value.evidence[0],id:`query_${i}`,queryJobId:`cq_${i}`,sql:'select country, sum(amount) from source '.repeat(50),rows:[{country:'真实国家',amount:i,notes:'原始数据'.repeat(180)}]}));
  value.evidence=evidence;value.analysisEvidence=structuredClone(evidence);
  const before=structuredClone(value),display=semanticToolDisplay('semantic_read_workflow',{runId:value.id,includeDetails:true},value),serialized=JSON.stringify(display);
  assert.ok(JSON.stringify(value).length>50000,'reproduces native spill threshold');
  assert.ok(Buffer.byteLength(serialized)<=WORKFLOW_DISPLAY_LIMIT);
  assert.deepEqual(JSON.parse(serialized),display);
  for(const key of ['candidate','analysisReport','validation','review','candidateHash','analysisHash','validationDigest','source','originalRequest'])assert.deepEqual(display[key],value[key],key);
  assert.equal(display.analysisEvidence[0].rows,undefined);
  assert.equal(display.analysisEvidence[0].queryJobId,'cq_0');
  assert.ok(display.renderInfo.omitted.length);
  assert.deepEqual(value,before);
});

test('exceptionally large substantive sections are explicitly required and can be reconstructed exactly with bounded pages',()=>{
  const value=receipt();value.analysisReport.report.summary='字段值含换行\n与引号"及中文🙂'.repeat(9000);
  const display=semanticToolDisplay('semantic_read_workflow',{runId:value.id},value);
  assert.ok(Buffer.byteLength(JSON.stringify(display))<=WORKFLOW_DISPLAY_LIMIT);
  assert.ok(display.renderInfo.requiredSections.includes('analysisReport'));
  const ref=display.renderInfo.sections.analysisReport;
  let text='',offset=0,pages=0;
  do{
    const page=semanticToolDisplay('semantic_read_workflow',{...ref.arguments,detailOffset:offset},value);
    assert.equal(page.revision,value.revision);assert.equal(page.format,'json');assert.equal(page.content.length<=WORKFLOW_DETAIL_LIMIT,true);
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=WORKFLOW_DISPLAY_LIMIT);
    text+=page.content;offset=page.nextOffset;pages++;
  }while(offset!==null);
  assert.ok(pages>1);assert.deepEqual(JSON.parse(text),value.analysisReport);
});

test('detail byte budget accounts for CJK, emoji and escaped controls without splitting surrogate pairs',()=>{
  for(const text of ['数'.repeat(30000),'🙂'.repeat(18000),'\u0000'.repeat(30000),'a'.repeat(11999)+'🙂中文结束']){
    const value={...receipt(),yaml:text};let restored='',offset=0;
    do{
      const page=semanticToolDisplay('semantic_read_workflow',{runId:value.id,detailSection:'yaml',detailOffset:offset,detailRevision:value.revision},value);
      assert.ok(Buffer.byteLength(JSON.stringify(page),'utf8')<=WORKFLOW_DISPLAY_LIMIT);
      assert.ok(!/[\uD800-\uDBFF]$/.test(page.content));assert.ok(!/^[\uDC00-\uDFFF]/.test(page.content));
      restored+=page.content;assert.ok(page.nextOffset===null||page.nextOffset>offset);offset=page.nextOffset;
    }while(offset!==null);
    assert.equal(restored,text);
  }
  const emojiPage=semanticToolDisplay('semantic_read_workflow',{detailSection:'yaml',detailLimit:1},{...receipt(),yaml:'🙂x'});
  assert.equal(emojiPage.content,'🙂');assert.equal(emojiPage.nextOffset,2);
});

test('includeDetails restores the original exact workflow receipt and all SQL/YAML definitions',()=>{
  const value=receipt();assert.strictEqual(semanticToolDisplay('semantic_read_workflow',{runId:value.id,includeDetails:true},value),value);
  const compact=semanticToolDisplay('semantic_read_workflow',{runId:value.id,includeDetails:false},value);assert.equal(compact.sql,undefined);
  assert.equal(compact.candidate.source.query,value.candidate.source.query,'candidate source SQL is business definition, not compiled duplication');
});

test('requested evidence pages preserve every returned row, exact SQL, paging and completeness without a second cut',()=>{
  const value={runId:'sem_real',evidenceId:'countries',sql:'select * from invoice',rows:Array.from({length:1000},(_,i)=>({id:i})),columns:[{name:'id',type:'number'}],
    storage:'query-cache',hasMore:true,nextOffset:1000,availableRowCount:2370,fullQueryResultAvailable:true,queryResultTruncated:false};
  assert.strictEqual(semanticToolDisplay('semantic_read_workflow',{runId:'sem_real',evidenceId:'countries'},value),value);
  assert.equal(semanticToolDisplay('semantic_read_workflow',{evidenceId:'countries',includeDetails:false},value).rows.length,1000);
});

test('initial discovery, start, models, busy receipts, lists and errors are not accidentally reduced',()=>{
  const value=receipt();
  for(const name of ['semantic_context','semantic_discover','semantic_start_analysis','semantic_get_model','semantic_query_model'])assert.strictEqual(semanticToolDisplay(name,{},value),value);
  for(const value of [{runs:[{id:'sem_real',status:'validated'}]},{id:'sem_real',status:'validating',evidence:{count:3,last:[]},nextAction:'status'},
    {code:'SEMANTIC_EVIDENCE_SCOPE',message:'wrong database'},null])assert.strictEqual(semanticToolDisplay('semantic_read_workflow',{},value),value);
});

test('native render is a display-only projection; includeDetails never changes the execute result or goes to the API',async()=>{
  const value=receipt(),calls=[],scope={workspaceId:'p_test',semanticProjectId:'smp_project',sessionId:'root',ownerSessionId:'root'},header={id:'root'};
  value.source.provider='postgresql';
  const adapter={semanticWorkflow:async input=>{calls.push(input);return value;}};
  const options={adapter,scopeForHeader:async()=>scope,contexts:createEditorContexts(),roleForExecution:()=> 'semantic-coordinator'};
  const tools=createSemanticTools({...options,defineTool:spec=>spec}),tool=tools.find(t=>t.name==='semantic_read_workflow');
  assert.equal(createSemanticTools({...options,defineTool}).length,11);assert.equal(tool.parameters.includeDetails.type,'boolean');
  for(const includeDetails of [undefined,false,true]){
    const args={runId:value.id,...(includeDetails===undefined?{}:{includeDetails})};
    const output=await tool.execute(args,{agent:{session:{header}},signal:new AbortController().signal});
    assert.strictEqual(output,value,'execute object remains the original receipt');
    assert.equal(Object.hasOwn(calls.at(-1),'includeDetails'),false);
    const rendered=JSON.parse(tool.output.render(args,output)[0].text);
    if(includeDetails===true)assert.deepEqual(rendered,value);else{assert.equal(rendered.sql,undefined);assert.deepEqual(rendered.candidate,value.candidate);}
  }
  const args={runId:value.id,evidenceId:'countries',includeDetails:true,offset:5,limit:100};
  await tool.execute(args,{agent:{session:{header}},signal:new AbortController().signal});
  assert.equal(calls.at(-1).action,'read_evidence');assert.equal(Object.hasOwn(calls.at(-1),'includeDetails'),false);
});

test('detail pages use scoped status, never forward projection parameters, and reject mixed/stale/invalid pages',async()=>{
  const value=receipt(),calls=[],scope={workspaceId:'p_test',semanticProjectId:'smp_project',sessionId:'root',ownerSessionId:'root'};
  value.source.provider='postgresql';value.yaml='name: 国家销售额\n';
  const tool=createSemanticTools({defineTool:spec=>spec,adapter:{semanticWorkflow:async input=>{calls.push(input);return value;}},scopeForHeader:async()=>scope,contexts:createEditorContexts(),roleForExecution:()=> 'semantic-coordinator'}).find(t=>t.name==='semantic_read_workflow');
  const exec={agent:{session:{header:{id:'root'}}},signal:new AbortController().signal};
  const args={runId:value.id,detailSection:'yaml',detailRevision:value.revision,detailOffset:0,detailLimit:5};
  const output=await tool.execute(args,exec),page=JSON.parse(tool.output.render(args,output)[0].text);
  assert.equal(page.content,value.yaml.slice(0,5));assert.equal(page.nextOffset,5);assert.equal(page.format,'text');
  assert.deepEqual(calls.at(-1),{runId:value.id,workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,action:'status'});
  for(const bad of [{...args,detailRevision:7},{...args,detailOffset:1,detailRevision:undefined},{...args,detailLimit:12001},{...args,detailOffset:-1},{...args,evidenceId:'countries'},{...args,offset:0},{...args,detailSection:'__proto__'},{runId:value.id,detailOffset:0}]){
    await assert.rejects(()=>tool.execute(bad,exec),error=>['SEMANTIC_DETAIL_PAGE_RANGE','SEMANTIC_DETAIL_VERSION_CONFLICT'].includes(error.code));
  }
  value.yaml='🙂';
  for(const detailOffset of [1,3])await assert.rejects(()=>tool.execute({...args,detailOffset},exec),error=>error.code==='SEMANTIC_DETAIL_PAGE_RANGE');
});

test('SQL evidence mutations are exclusive; only actual reads are concurrency safe',()=>{
  const tools=createSemanticTools({defineTool:spec=>spec});
  assert.equal(tools.find(t=>t.name==='semantic_query_source').isConcurrencySafe({}),false);
  const workflow=tools.find(t=>t.name==='semantic_workflow');
  for(const action of ['query','validate','propose','publish'])assert.equal(workflow.isConcurrencySafe({action}),false);
  assert.equal(workflow.isConcurrencySafe({action:'status'}),true);
  assert.equal(tools.find(t=>t.name==='semantic_read_workflow').isConcurrencySafe({}),true);
});
