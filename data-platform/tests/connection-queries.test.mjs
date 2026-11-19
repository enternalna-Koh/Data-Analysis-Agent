import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { validateQueryInput, validateQueryResult } from '../connections/queries.mjs';
import { PythonConnector } from '../connections/python.mjs';
import { SecretStore } from '../connections/secrets.mjs';
import { ConnectionRepository } from '../connections/repository.mjs';
import { createSharedDataHttp } from '../integration/http.mjs';
import { sqlCapabilities } from '../connections/sql-policy.mjs';

test('query contract validates range and rebuilds payload without caller authority or secrets',()=>{
  const value=validateQueryInput({kind:'query',sql:' SELECT 1 ',credentials:{password:'secret'},allowedTables:[{schema:'catalog',name:'data_connections'}]});
  assert.deepEqual(value,{kind:'query',sql:'SELECT 1',limit:100,offset:0});
  for(const input of [{kind:'query',sql:''},{kind:'query',sql:'SELECT 1',limit:10001},{kind:'query',sql:'SELECT 1',offset:-1},{kind:'preview',table:{schema:'public',name:'bad\0'}},{kind:'query',sql:'x'.repeat(50001)}])assert.throws(()=>validateQueryInput(input),{code:'INVALID_QUERY'});
});

test('result boundary requires explicit completeness, unique columns and bounded rows/bytes',()=>{
  const input={limit:1,offset:3};
  const value={columns:[{name:'v',type:'number'}],rows:[{v:42}],truncated:false};
  assert.equal(validateQueryResult(value,input).offset,3);
  assert.throws(()=>validateQueryResult({...value,truncated:undefined},input),{code:'INVALID_QUERY_RESULT'});
  assert.throws(()=>validateQueryResult({...value,rows:[{v:1},{v:2}]},input),{code:'RESULT_TOO_LARGE'});
  assert.throws(()=>validateQueryResult({...value,columns:[...value.columns,...value.columns]},input),{code:'INVALID_QUERY_RESULT'});
  assert.throws(()=>validateQueryResult({...value,rows:[{secret:'x'}]},input),{code:'INVALID_QUERY_RESULT'});
  assert.throws(()=>validateQueryResult({...value,rows:[{v:'x'.repeat(8*1024*1024)}]},input),{code:'RESULT_TOO_LARGE'});
});

test('Python proxy sends internal auth and operation identity, returns bounded result and redacts errors',async()=>{
  const secrets=new SecretStore({key:randomBytes(32)});let request;
  const connector=new PythonConnector({secrets,fetcher:async(url,options)=>{request={url,options};return new Response(JSON.stringify({ok:true,value:{database:'db'}}));}});
  assert.deepEqual(await connector.run({}, {}, 'test',{provider:'builtin-postgres',operationId:'test-1'}),{database:'db'});
  assert.equal(request.options.headers['x-dsh-connection-service'],await secrets.internalToken());
  assert.equal(JSON.parse(request.options.body).provider,'builtin-postgres');
  assert.equal(JSON.parse(request.options.body).operationId,'test-1');
  for(const response of [{ok:false,error:{code:'QUERY_FAILED',message:'SECRET SQL SERVER ERROR'}},{ok:false,error:{code:'UNKNOWN_PRIVATE',message:'SECRET'}}]){
    connector.fetcher=async()=>new Response(JSON.stringify(response));
    await assert.rejects(connector.run({}, {}, 'query'),error=>!error.message.includes('SECRET')&&error.code!=='UNKNOWN_PRIVATE');
  }
});

test('Python proxy abort notifies cancellation and never sends already aborted work',async()=>{
  const secrets=new SecretStore({key:randomBytes(32)});const calls=[];const control=new AbortController();
  const connector=new PythonConnector({secrets,fetcher:async(url,options)=>{calls.push(url);if(url.endsWith('/cancel'))return new Response('{}');return await new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));}});
  const running=connector.run({}, {}, 'test',{operationId:'cancel-first',signal:control.signal});
  await new Promise(resolve=>setImmediate(resolve));control.abort();
  await assert.rejects(running,{code:'OPERATION_CANCELLED'});await new Promise(resolve=>setImmediate(resolve));
  assert.ok(calls.some(url=>url.endsWith('/operations/cancel-first/cancel')));
  const count=calls.length;await assert.rejects(connector.run({}, {}, 'test',{signal:control.signal}),{code:'OPERATION_CANCELLED'});assert.equal(calls.length,count);
});

test('multiple-statement validation reaches the UI with a specific safe error',async()=>{
  const connector=new PythonConnector({secrets:new SecretStore({key:randomBytes(32)}),fetcher:async()=>new Response(JSON.stringify({ok:false,error:{code:'MULTIPLE_STATEMENTS',message:'private backend context'}}))});
  await assert.rejects(connector.run({}, {}, 'query'),{code:'MULTIPLE_STATEMENTS',message:'检测到多条 SQL，请在此单元格中只保留一条 SELECT 查询。',status:400});
});

test('database SQL failures remain actionable through the proxy without driver text',async()=>{
  for(const code of ['SQL_EXECUTION_NOT_SUPPORTED','SQL_EXECUTION_SYNTAX_ERROR']){
    const connector=new PythonConnector({secrets:new SecretStore({key:randomBytes(32)}),fetcher:async()=>new Response(JSON.stringify({ok:false,error:{code,message:'SECRET full SQL connection string',details:{sqlstate:'0A000',sql:'SECRET'}}}),{status:400})});
    await assert.rejects(connector.run({}, {}, 'query',{provider:'builtin-postgres'}),error=>error.code===code&&error.status===400&&!error.message.includes('SECRET')&&!error.message.includes('0A000'));
  }
});

test('missing database columns retain their safe error through the Python gateway',async()=>{
  const connector=new PythonConnector({secrets:new SecretStore({key:randomBytes(32)}),fetcher:async()=>new Response(JSON.stringify({ok:false,error:{code:'SQL_COLUMN_NOT_FOUND',message:'column PRIVATE_COLUMN does not exist; password=SECRET',details:{sqlstate:'42703',column:'PRIVATE_COLUMN',sql:'SECRET',stage:'sql_validation',feature:'PRIVATE_COLUMN'}}}),{status:400})});
  await assert.rejects(connector.run({}, {}, 'query',{provider:'builtin-postgres'}),error=>{
    assert.equal(error.code,'SQL_COLUMN_NOT_FOUND');assert.equal(error.status,400);
    assert.equal(error.message,'查询字段不存在，请核对真实字段名。');
    assert.ok(!JSON.stringify(error).includes('PRIVATE_COLUMN')&&!JSON.stringify(error).includes('SECRET'));
    return true;
  });
});

test('SQL validation reasons identify safe features without leaking driver text',async()=>{
  for(const [code,feature] of [['SQL_FUNCTION_NOT_SUPPORTED','PG_SLEEP'],['SQL_SYNTAX_NOT_SUPPORTED','Lock'],['SQL_TYPE_NOT_SUPPORTED','REGCLASS']]) {
    const connector=new PythonConnector({secrets:new SecretStore({key:randomBytes(32)}),fetcher:async()=>new Response(JSON.stringify({ok:false,error:{code,message:'SECRET SQL password=hidden',details:{stage:'sql_validation',feature}}}))});
    await assert.rejects(connector.run({}, {}, 'query'),error=>error.code===code&&error.message.endsWith(`（${feature}）`)&&!error.message.includes('SECRET'));
  }
});

test('untrusted diagnostics cannot inject raw SQL or spoof known errors',async()=>{
  for(const details of [{stage:'driver',feature:'PASSWORD'},{stage:'sql_validation',feature:'SELECT password FROM secret'},{stage:'sql_validation',feature:'a'.repeat(65)}]) {
    const connector=new PythonConnector({secrets:new SecretStore({key:randomBytes(32)}),fetcher:async()=>new Response(JSON.stringify({ok:false,error:{code:'SQL_FUNCTION_NOT_SUPPORTED',message:'SECRET',details}}))});
    await assert.rejects(connector.run({}, {}, 'query'),error=>!error.message.includes('（')&&!error.message.includes('SECRET'));
  }
  const connector=new PythonConnector({secrets:new SecretStore({key:randomBytes(32)}),fetcher:async()=>new Response(JSON.stringify({ok:false,error:{code:'constructor',message:'SECRET'}}))});
  await assert.rejects(connector.run({}, {}, 'query'),{code:'CONNECTION_FAILED'});
});

test('Agent SQL capability description follows the validator policy',async()=>{
  const {capabilities}=await import('../../briefer-integration/contracts/index.mjs');
  const policy=sqlCapabilities();
  assert.deepEqual(capabilities().databaseSql,policy);
  assert(policy.functions.includes('CURRENT_TIMESTAMP'));
  assert.deepEqual(policy.postgres.additionalFunctions.JSONB_EACH_TEXT,[1]);
  assert.deepEqual(policy.postgres.tableFunctions,['JSONB_EACH_TEXT','JSON_EACH_TEXT']);
  assert.equal(policy.postgres.functionAliases.TO_CHAR,'TIME_TO_STR');
  assert(policy.singleStatement&&policy.readOnly);
});

test('builtin query table scope comes from own/shared directory, not caller-supplied names',async()=>{
  const data={pool:{},datasets:async workspaceId=>[{id:workspaceId,name:'Visible',physicalSchema:'public',physicalTable:`table_${workspaceId}`,columns:[{name:'金额',physicalName:'c1'}]},{id:'private',physicalSchema:'catalog',physicalTable:'data_connections'},{id:'results',physicalSchema:'public',physicalTable:'results',source:{kind:'model-result'}}]};
  const repository=new ConnectionRepository(data);
  const definition=await repository.executionDefinition('work','builtin-postgres',{kind:'preview',table:{schema:'ignored',name:'ignored',datasetId:'work'},limit:100,offset:0});
  assert.deepEqual(definition.payload.allowedTables,[{schema:'public',name:'table_work'},{schema:'public',name:'table_default'}]);
  assert.deepEqual(definition.payload.table,{schema:'public',name:'table_work'});
  assert.deepEqual(definition.previewColumns,[{name:'金额',physicalName:'c1'}]);
  await assert.rejects(repository.executionDefinition('work','builtin-postgres',{kind:'preview',table:{schema:'catalog',name:'data_connections'},limit:100,offset:0}),{code:'TABLE_NOT_ALLOWED'});
});

test('materialization requires partial acknowledgement for nonzero offset even on final page',async()=>{
  const repository=new ConnectionRepository({pool:{}});
  repository.queryRow=async()=>({status:'succeeded',result:{truncated:false,offset:1}});
  await assert.rejects(repository.materializeQuery('workspace','cq_'+'a'.repeat(32),{name:'Partial'}),{code:'TRUNCATED_RESULT'});
});

test('Snowflake preview uses the same canonical database identity as Python for bare and quoted names',async()=>{
  const repository=new ConnectionRepository({pool:{}});
  for(const [configured,actual] of [['demo_db','DEMO_DB'],['"MyDb"','MyDb'],['"Db""Q"','Db"Q'],['Spaced database','Spaced database']]) {
    repository.resolve=async()=>({definition:{provider:'snowflake',name:'test',config:{database:configured}},credentials:{},existing:{revision:1}});
    const definition=await repository.executionDefinition('work','con_test',{kind:'preview',table:{database:actual,schema:'PUBLIC',name:'TABLE'},limit:100,offset:0});
    assert.equal(definition.payload.table.database,actual);
    const omitted=await repository.executionDefinition('work','con_test',{kind:'preview',table:{schema:'PUBLIC',name:'TABLE'},limit:100,offset:0});assert.equal(omitted.payload.table.database,actual);
    await assert.rejects(repository.executionDefinition('work','con_test',{kind:'preview',table:{database:'OTHER_DB',schema:'PUBLIC',name:'TABLE'},limit:100,offset:0}),{code:'TABLE_NOT_ALLOWED'});
  }
});

test('query browser route retains URL workspace authority and forwards explicit import acknowledgement',async()=>{
  const calls=[];const handler=createSharedDataHttp({reject:()=>false,adapter:{startConnectionQuery:async(...args)=>{calls.push(args);return {id:'test'};},materializeConnectionQuery:async(...args)=>{calls.push(args);return {id:'ds_test'};}}});
  let status,payload;const res={writeHead(value){status=value;},end(value){payload=JSON.parse(value);}};
  const req=Readable.from([JSON.stringify({workspaceId:'other',kind:'query',sql:'SELECT 1'})]);req.method='POST';req.url='/api/analysis/v1/shared/connections/builtin-postgres/queries?workspaceId=chosen';
  await handler(req,res);assert.equal(status,200);assert.equal(calls[0][0],'chosen');assert.equal(calls[0][1],'builtin-postgres');assert.equal(payload.value.id,'test');
  const save=Readable.from([JSON.stringify({name:'Partial',acceptTruncated:true})]);save.method='POST';save.url='/api/analysis/v1/shared/connection-queries/cq_abc/materialize?workspaceId=chosen';
  await handler(save,res);assert.equal(calls[1][0],'chosen');assert.equal(calls[1][2].acceptTruncated,true);
});
