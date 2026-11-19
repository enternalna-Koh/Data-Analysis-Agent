import test from 'node:test';
import assert from 'node:assert/strict';
import {compileCandidate,validateCandidate,digest} from '../semantic/definition.mjs';
import {SemanticWorkflow} from '../semantic/service.mjs';
import {SemanticDataAdapter} from '../semantic/adapter.mjs';
import {publicationBinding,requireUserPublication} from '../semantic/publication.mjs';

// The builtin catalog's actual mapping: UI labels differ from SQL relations.
const catalog={database:'chinook',provider:'postgresql',schemas:[{name:'public',tables:[
  {name:'Chinook · invoice_line',physicalName:'invoice_line',columns:[
    {name:'invoice_line_id',type:'integer'},{name:'invoice_id',type:'integer'},
    {name:'unit_price',type:'numeric'},{name:'quantity',type:'integer'},
  ]},
  {name:'Chinook · invoice',physicalName:'invoice',columns:[
    {name:'invoice_id',type:'integer'},{name:'billing_country',type:'text'},
  ]},
]}]};
const physical={name:'国家销售',base:{schema:'public',table:'invoice_line',alias:'line'},grain:['invoice_line_id'],joins:[
  {relation:{schema:'public',table:'invoice',alias:'bill'},left:{table:'line',column:'invoice_id'},rightColumn:'invoice_id',cardinality:'many_to_one'},
],dimensions:[{name:'country',field:{table:'bill',column:'billing_country'}}],measures:[
  {name:'sales',aggregate:'sum',expression:{op:'*',left:{table:'line',column:'unit_price'},right:{table:'line',column:'quantity'}},description:'发票行单价乘数量',unit:'未指定'},
  {name:'units',aggregate:'sum',expression:{table:'line',column:'quantity'},description:'发票行数量合计',unit:'件'},
]};
const logical=()=>({...structuredClone(physical),base:{...physical.base,table:'Chinook · invoice_line'},joins:[{...physical.joins[0],relation:{...physical.joins[0].relation,table:'Chinook · invoice'}}]});

test('actual builtin display and physical table references compile to identical canonical candidates',()=>{
  const viaPhysical=compileCandidate(physical,catalog),viaLogical=compileCandidate(logical(),catalog);
  assert.deepEqual(viaPhysical,viaLogical);
  assert.equal(viaPhysical.candidate.base.table,'Chinook · invoice_line');
  assert.equal(viaPhysical.candidate.joins[0].relation.table,'Chinook · invoice');
  assert.match(viaPhysical.groupedSql,/FROM "public"\."invoice_line" AS "line" LEFT JOIN "public"\."invoice"/);
  assert.doesNotMatch(viaPhysical.groupedSql,/Chinook|"chinook"\./);
  assert.deepEqual(compileCandidate(viaPhysical.candidate,catalog),viaPhysical,'validation recompilation is stable');
  assert.equal(digest(viaPhysical.candidate),digest(viaLogical.candidate));
});

test('physical field aliases normalize grain, both join keys, dimensions and metric expressions',()=>{
  const mapped=structuredClone(catalog);
  for(const table of mapped.schemas[0].tables)for(const column of table.columns){column.physicalName=column.name;column.name=`显示 ${column.name}`;}
  const compiled=compileCandidate(physical,mapped),c=compiled.candidate;
  assert.deepEqual(c.grain,['显示 invoice_line_id']);
  assert.equal(c.joins[0].left.column,'显示 invoice_id');
  assert.equal(c.joins[0].rightColumn,'显示 invoice_id');
  assert.equal(c.dimensions[0].field.column,'显示 billing_country');
  assert.equal(c.measures[0].expression.right.column,'显示 quantity');
  assert.match(compiled.groupedSql,/"line"\."unit_price" \* "line"\."quantity"/);
  assert.match(compiled.groupedSql,/ON "line"\."invoice_id" = "bill"\."invoice_id"/);
  assert.doesNotMatch(compiled.groupedSql,/显示/);
  assert.deepEqual(compileCandidate(c,mapped),compiled);
});

test('aliases remain exact and cannot resolve outside the specified schema or declared relation',()=>{
  const changed=structuredClone(catalog);
  changed.schemas.push({name:'other',tables:[{...structuredClone(catalog.schemas[0].tables[0]),name:'Other lines'}]});
  assert.equal(validateCandidate(physical,changed).base.table,'Chinook · invoice_line','same storage name in another schema is not an ambiguity');
  for(const table of ['public.invoice_line','INVOICE_LINE','missing',undefined]){
    assert.throws(()=>compileCandidate({...physical,base:{...physical.base,table}},changed),{code:'SEMANTIC_TABLE_NOT_FOUND'});
  }
  assert.throws(()=>compileCandidate({...physical,base:{...physical.base,schema:'absent'}},changed),{code:'SEMANTIC_TABLE_NOT_FOUND'});
  for(const field of [{table:'unbound',column:'invoice_id'},{table:'line',column:'billing_country'},{table:'line'}]){
    assert.throws(()=>compileCandidate({...physical,dimensions:[{name:'bad',field}]},changed),{code:'SEMANTIC_FIELD_NOT_FOUND'});
  }
});

test('logical/physical name collisions reject instead of choosing the first catalog entry',()=>{
  for(const duplicate of [
    {...structuredClone(catalog.schemas[0].tables[0]),name:'Another line display'},
    {name:'invoice_line',physicalName:'other_storage',columns:[]},
    {name:'Other',physicalName:'Chinook · invoice_line',columns:[]},
  ]){
    const changed=structuredClone(catalog);changed.schemas[0].tables.push(duplicate);
    assert.throws(()=>compileCandidate(physical,changed),{code:'SEMANTIC_TABLE_AMBIGUOUS'});
  }
  const changed=structuredClone(catalog);
  changed.schemas[0].tables[0].columns.push({name:'Second quantity',physicalName:'quantity',type:'integer'});
  assert.throws(()=>compileCandidate(physical,changed),{code:'SEMANTIC_FIELD_AMBIGUOUS'});
});

test('proposal, full validation and snapshot publication keep canonical lineage and physical SQL',async()=>{
  let state={id:'run_alias',revision:1,workspaceId:'p_test',semanticProjectId:'smp_test',ownerSessionId:'root',kind:'remote',status:'draft',catalog,
    connectionId:'builtin-postgres',source:{database:'chinook',connectionRevision:1},publishTarget:{modelId:null,expectedVersion:null},evidence:[]};
  const store={
    mutate:async(_input,change)=>{state=await change(state);state.revision++;return {run:state,replayed:false};},
    checkpoint:async(_id,change)=>(state=await change(state)),
  };
  const workflow=new SemanticWorkflow({store,models:{projects:{get:async()=>({}),requireBound:async()=>{}}},adapter:{
    query:async(_run,sql,{onStarted})=>{
      const id=`query_${state.evidence.length}`;await onStarted({id});
      const rows=sql.includes('"violations"')?[{violations:0}]:sql.includes('"__source_rows"')?[{__source_rows:3,sales:'40.00',units:4}]:[
        {country:'CN',sales:'32.50',units:3},{country:'US',sales:'7.50',units:1},
      ];
      return {id,result:{rows,columns:[{name:'country',type:'text'},{name:'sales',type:'number'},{name:'units',type:'number'}],rowCount:rows.length,truncated:false,offset:0,executedAt:'2026-10-22T00:00:00Z'}};
    },
  }});
  await workflow.execute({action:'propose',workspaceId:'p_test',semanticProjectId:'smp_test',runId:state.id,candidate:physical},{actor:{role:'semantic-modeler',sessionId:'modeler',ownerSessionId:'root'}});
  const expected=compileCandidate(logical(),catalog);
  assert.deepEqual(state.candidate,expected.candidate);
  assert.equal(state.candidateHash,digest(expected.candidate));
  await workflow.perform(state,{action:'validate'});
  assert.equal(state.validation.passed,true,JSON.stringify(state.error??state.validation));
  assert.equal(state.validation.candidateHash,state.candidateHash);
  assert.ok(state.evidence.every(e=>!e.sql.includes('Chinook')));

  requireUserPublication(state,{confirmation:publicationBinding(state)},{source:'analysis-workflow',ownerSessionId:'root',requestId:`amr_${'1'.repeat(32)}`,
    selectedSource:{kind:'connection',connectionId:'builtin-postgres',database:'chinook',connectionRevision:1,schema:'public',table:'Chinook · invoice_line',physicalTable:'invoice_line'}});
  let snapshot;
  const publication=new SemanticDataAdapter({data:{ingestDataset:async input=>{snapshot=input;return {datasetId:'ds_snapshot',datasetVersion:1};}},models:{save:async input=>({...input,id:'model_alias',version:1})}});
  publication.assertCurrent=async()=>{};
  const model=await publication.publish(state,{});
  assert.equal(model.id,'model_alias');
  assert.deepEqual(snapshot.source.logicalCandidate,expected.candidate);
  assert.equal(snapshot.source.sql,expected.groupedSql);
  assert.equal(snapshot.source.validation.candidateHash,digest(snapshot.source.logicalCandidate));
});
