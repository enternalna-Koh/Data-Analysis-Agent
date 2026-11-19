import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCandidate,compileCandidate,tpchOrdersCandidate,digest } from '../semantic/definition.mjs';
import { exactSum,sameNumber,SemanticWorkflow } from '../semantic/service.mjs';
import { publicRun,summary } from '../semantic/repository.mjs';
import { ConnectionError } from '../connections/errors.mjs';
import {workflowYaml} from '../semantic/yaml.mjs';
import {ModelRepository} from '../models/repository.mjs';

const catalog={database:'DEMO',provider:'snowflake',schemas:[{name:'PUBLIC',tables:[
  {name:'orders',columns:[{name:'id',type:'NUMBER'},{name:'customer_id',type:'NUMBER'},{name:'amount',type:'DECIMAL'},{name:'status',type:'VARCHAR'}]},
  {name:'customers',columns:[{name:'id',type:'NUMBER'},{name:'country',type:'VARCHAR'}]}
]}]};
const candidate={name:'订单',base:{schema:'PUBLIC',table:'orders',alias:'o'},grain:['id'],joins:[{relation:{schema:'PUBLIC',table:'customers',alias:'c'},left:{table:'o',column:'customer_id'},rightColumn:'id',cardinality:'many_to_one'}],dimensions:[{name:'国家',field:{table:'c',column:'country'}}],measures:[{name:'金额',aggregate:'sum',expression:{table:'o',column:'amount'},description:'订单金额'},{name:'订单数',aggregate:'count',description:'每订单一条记录'}]};
test('draft lint checks actual scoped metadata without mutating candidates, executing SQL or publishing',async()=>{
  const run={kind:'remote',catalog,candidate,revision:7};let reads=0;
  const workflow=new SemanticWorkflow({models:{projects:{get:async()=>({})}},store:{get:async(workspace,project,id)=>{assert.deepEqual([workspace,project,id],['p_test','project','run']);reads++;return run;}},adapter:{}});
  const lint=yaml=>workflow.execute({workspaceId:'p_test',semanticProjectId:'project',runId:'run',action:'lint',yaml});
  const value=await lint(workflowYaml(run));assert.equal(value.valid,true);assert.match(value.sql,/LEFT JOIN/);assert.equal(run.revision,7);
  for(const [bad,expected] of [[workflowYaml(run).replace('column: amount','column: missing_amount'),/missing_amount.*amount/],[workflowYaml(run).replace('rightColumn: id','rightColumn: missing_key'),/missing_key.*id/],['type: semantic_candidate\nname: [',/flow sequence|FLOW_END|end with a/]]){
    const result=await lint(bad);assert.equal(result.valid,false);assert.match(result.message,expected);
  }
  assert.equal(reads,4);assert.equal(run.candidate,candidate);
});
test('generic candidate compiles independent reference totals and full grain/join checks',()=>{
  const compiled=compileCandidate(candidate,catalog);
  assert.equal(compiled.checks.length,3);assert.match(compiled.groupedSql,/LEFT JOIN "DEMO"\."PUBLIC"\."customers"/);
  assert.match(compiled.referenceSql,/COUNT\(\*\) AS "__source_rows"/);assert.doesNotMatch(compiled.referenceSql,/JOIN/);
  assert.match(compiled.checks[0].sql,/HAVING COUNT\(\*\) > 1 OR "o"\."id" IS NULL/);
  assert.match(compiled.checks[2].sql,/WHERE "c"\."id" IS NULL/);
  assert.deepEqual(validateCandidate(compiled.candidate,catalog),compiled.candidate);
});
test('candidate rejects unsupported aggregation, fanout claims, unknown fields and free SQL',()=>{
  for(const change of [
    {grain:[]},{grain:['status','status']},{base:{schema:'catalog',table:'credentials',alias:'o'}},
    {joins:[{...candidate.joins[0],cardinality:'one_to_many'}]},
    {measures:[{name:'avg',aggregate:'avg',expression:{table:'o',column:'amount'},description:'平均数'}]},
    {measures:[{name:'bad',aggregate:'sum',expression:{table:'c',column:'id'},description:'维表键不能累计'}]},
    {measures:[{name:'bad',aggregate:'sum',expression:'sum(amount)',description:'SQL 字符串'}]},
    {measures:[{name:'bad',aggregate:'count',expression:{table:'o',column:'id'},description:'误导 count'}]},
    {measures:[{name:'__source_rows',aggregate:'count',description:'保留名称'}]},
    {sourceSql:'SELECT * FROM anything'},
  ])assert.throws(()=>validateCandidate({...candidate,...change},catalog));
  assert.throws(()=>tpchOrdersCandidate(catalog),{code:'SEMANTIC_TEMPLATE_UNAVAILABLE'});
});
test('compiler safely quotes real identifiers and uses NULLIF for division',()=>{
  const changed=structuredClone(catalog);changed.schemas[0].tables[0].columns[2].name='odd"value';
  const measure={...candidate.measures[0],expression:{op:'/',left:{table:'o',column:'odd"value'},right:2}};
  const compiled=compileCandidate({...candidate,measures:[measure]},changed);
  assert.match(compiled.groupedSql,/"odd""value" \/ NULLIF\(2, 0\)/);
});

test('invalid candidate properties report bounded contract keys without reflecting values',()=>{
  assert.throws(()=>validateCandidate({...candidate,analysisHash:'private-workflow-value',legacy:false},catalog),error=>{
    assert.equal(error.code,'INVALID_SEMANTIC_WORKFLOW');
    assert.match(error.message,/未知属性："analysisHash"、"legacy"/);
    assert.match(error.message,/允许属性：name、description、base/);
    assert.doesNotMatch(error.message,/private-workflow-value/);return true;
  });
  assert.throws(()=>validateCandidate({...candidate,base:{...candidate.base,query:'private-sql-text'}},catalog),error=>{
    assert.match(error.message,/数据表.*未知属性："query".*允许属性：schema、table、alias/);
    assert.doesNotMatch(error.message,/private-sql-text/);return true;
  });
  assert.throws(()=>validateCandidate({...candidate,...Object.fromEntries(Array.from({length:100},(_,i)=>['x'.repeat(1000)+i,'hidden']))},catalog),error=>{
    assert.ok(error.message.length<1300);assert.doesNotMatch(error.message,/hidden/);return true;
  });
});
test('exact decimal reconciliation catches small differences without floating addition errors',()=>{
  assert.equal(exactSum([0.1,0.2]),exactSum([0.3]));
  assert.equal(exactSum(['100000000000.01', '0.02']),exactSum(['100000000000.03']));
  assert.notEqual(exactSum(['100000000000.01']),exactSum(['100000000000.02']));
  assert.equal(exactSum([1e-7,2e-7]),exactSum([3e-7]));assert.equal(sameNumber(null,null),true);assert.equal(sameNumber(null,0),false);
  assert.throws(()=>exactSum([Infinity]));
});
test('candidate and operation fingerprints survive PostgreSQL jsonb key reordering',()=>{
  assert.equal(digest({b:2,a:{z:0,c:1}}),digest({a:{c:1,z:0},b:2}));
  assert.notEqual(digest({a:[1,2]}),digest({a:[2,1]}));
});
test('public status excludes complete captured data; list returns bounded summary',()=>{
  const run={id:'run',revision:2,catalog:{secretLike:'metadata'},snapshot:{rows:[{amount:1}]},candidate:{name:'Sales'},source:{database:'DEMO'},sql:{groupedSql:'SELECT 1'},evidence:[],status:'validated'};
  assert.equal(publicRun(run).snapshot,undefined);assert.equal(publicRun(run).catalog,undefined);assert.equal(publicRun(run).sql.groupedSql,'SELECT 1');
  assert.equal(summary(run).candidateName,'Sales');assert.equal(summary(run).candidate,undefined);
});
test('failed evidence retains SQL and durable job identity before the engine returns',async()=>{
  let state={id:'run',evidence:[]};
  const store={checkpoint:async(_id,change)=>{state=await change(state);return state;}};
  const definition={id:'proof',label:'关联检查',sql:'SELECT missing FROM business'};
  const workflow=new SemanticWorkflow({store,adapter:{query:async(_run,sql,{onStarted})=>{
    await onStarted({id:'cq_known'});assert.equal(state.activeQuery.sql,sql);assert.equal(state.activeQuery.id,'cq_known');
    throw new ConnectionError('QUERY_NOT_ALLOWED','只读检查拒绝。');
  }}});
  await assert.rejects(workflow.evidence(state,definition),{code:'QUERY_NOT_ALLOWED'});
  assert.equal(state.evidence[0].sql,definition.sql);assert.equal(state.evidence[0].queryJobId,'cq_known');assert.equal(state.evidence[0].status,'failed');assert.equal(state.evidence[0].error.code,'QUERY_NOT_ALLOWED');
  assert.equal(state.evidence[0].executedAt,null);assert.deepEqual(state.evidence[0].rows,[]);
});
test('pre-query failures preserve attempted SQL without fabricating a query task',async()=>{
  let state={id:'run',evidence:[]};
  const workflow=new SemanticWorkflow({store:{checkpoint:async(_id,change)=>state=await change(state)},adapter:{query:async()=>{throw new ConnectionError('SEMANTIC_SCHEMA_CHANGED','结构已变化。');}}});
  await assert.rejects(workflow.evidence(state,{id:'proof',label:'查询',sql:'SELECT 1'}),{code:'SEMANTIC_SCHEMA_CHANGED'});
  assert.equal(state.evidence[0].sql,'SELECT 1');assert.equal(state.evidence[0].queryJobId,null);assert.equal(state.evidence[0].error.code,'SEMANTIC_SCHEMA_CHANGED');
});

test('fixed-source query failures remain evidence; a successful correction restores the valid state',async()=>{
  let state={id:'run',revision:10,status:'querying',previousStatus:'validated',source:{datasetId:'ds_test',datasetVersion:1},candidate:{name:'test'},validation:{passed:true},evidence:[]};
  const workflow=new SemanticWorkflow({store:{checkpoint:async(_id,change)=>state=await change(state)},models:{source:async input=>{
    if(input.sourceSql==='invalid')throw new ConnectionError('INVALID_MODEL_SQL','仅支持 SELECT FROM source。');
    return {columns:[{name:'total',type:'number'}],rows:[{total:42}],rowCount:1,hasMore:false};
  }},adapter:{}});
  await workflow.perform(state,{action:'query',sql:'invalid'});
  assert.equal(state.status,'failed');assert.equal(state.evidence[0].sql,'invalid');assert.equal(state.evidence[0].error.code,'INVALID_MODEL_SQL');
  state={...state,status:'querying',previousStatus:state.status,revision:12};
  await workflow.perform(state,{action:'query',sql:'SELECT sum(value) AS total FROM source'});
  assert.equal(state.status,'validated');assert.equal(state.error,null);assert.equal(state.validation.passed,true);assert.equal(state.evidence.length,2);assert.equal(state.evidence[0].status,'failed');assert.deepEqual(state.evidence[1].rows,[{total:42}]);
});

test('dataset model edits query their fixed snapshot even when provenance points to Snowflake',async()=>{
  const sql='SELECT SUM("订单数") AS orders_total, SUM("订单金额") AS amount_total FROM source';
  let state={id:'edit-run',workspaceId:'p_test',semanticProjectId:'project',kind:'model_edit',revision:5,status:'querying',previousStatus:'draft',connectionId:null,source:{provider:'dataset',datasetId:'ds_snapshot',datasetVersion:2,origin:{connectionId:'snowflake'}},evidence:[]};
  const workflow=new SemanticWorkflow({store:{checkpoint:async(_id,change)=>state=await change(state)},models:{source:async input=>{
    assert.deepEqual(input,{workspaceId:'p_test',semanticProjectId:'project',datasetId:'ds_snapshot',datasetVersion:2,sourceSql:sql,limit:100});
    return {columns:[{name:'orders_total',type:'number'},{name:'amount_total',type:'number'}],rows:[{orders_total:1500000,amount_total:226829306447.46}],rowCount:1,hasMore:false};
  }},adapter:{query:async()=>{assert.fail('fixed-source edits must never dispatch a remote connection query');}}});
  await workflow.perform(state,{action:'query',sql});
  assert.equal(state.status,'draft');assert.equal(state.evidence[0].sql,sql);assert.equal(state.evidence[0].rows[0].orders_total,1500000);assert.equal(state.evidence[0].queryJobId,null);
});

test('published snapshot model query retains SUM of the stored business count instead of COUNT snapshot rows',async()=>{
  const statements=[],model={id:'model',workspaceId:'p_test',version:3,name:'已发布订单',datasetId:'ds_snapshot',datasetVersion:2,dimensions:['状态'],measures:[{name:'订单总数',aggregate:'sum',field:'订单数'}]};
  const schema={id:'ds_snapshot',workspaceId:'p_test',version:2,physicalSchema:'workspace_data',physicalTable:'snapshot_v2',source:{connectionId:'snowflake'},columns:[{name:'状态',type:'text'},{name:'订单数',type:'number'}]};
  const client={query:async(sql,args)=>{statements.push(sql);if(sql.startsWith('select count(*) as total'))return {rows:[{total:1}]};if(args)return {rows:[{v0:'F',v1:1500000}]};return {rows:[]};},release(){}};
  const models=new ModelRepository({schema:async(id,version)=>{assert.equal(id,'ds_snapshot');assert.equal(version,2);return schema;},pool:{connect:async()=>client}});
  models.get=async(workspace,id,version)=>{assert.deepEqual([workspace,id,version],['p_test','model',3]);return model;};
  const result=await models.query({workspaceId:'p_test',modelId:'model',version:3,limit:20});
  const query=statements.find(sql=>sql.endsWith('limit $1 offset $2'));
  assert.match(query,/sum\("订单数"\)/);assert.match(query,/"workspace_data"\."snapshot_v2"/);assert.doesNotMatch(query,/count\(\*\)/i);
  assert.deepEqual(result.rows,[{'状态':'F','订单总数':1500000}]);assert.equal(result.datasetVersion,2);assert.equal(result.hasMore,false);
});
