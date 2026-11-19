import test from 'node:test';
import assert from 'node:assert/strict';
import {postgresConfig,connectionProviders} from '../connections/providers.mjs';
import {connectionForm,connectionInput,DataSourcesClient} from '../ui/sources-client.mjs';
import {createSharedDataHttp} from '../integration/http.mjs';
import {Readable} from 'node:stream';
import {databaseCreationOperationId} from '../ui/create-database.mjs';

const config={host:'127.0.0.1',port:5432,username:'importer',database:'business',schema:'public',authType:'password',sslMode:'disable'};
test('reopening database creation recovers the same operation, with different targets and connection revisions isolated',()=>{
  const connection={id:`con_${'a'.repeat(32)}`,revision:2147483647},name='a'.repeat(63);
  const operation=databaseCreationOperationId(connection,name);
  assert.equal(operation,databaseCreationOperationId({...connection},name));assert.ok(operation.length<=128);
  assert.notEqual(operation,databaseCreationOperationId({...connection,revision:1},name));
  assert.notEqual(operation,databaseCreationOperationId(connection,'different'));
});
test('legacy connections remain unprivileged; file import and database creation are separate explicit grants',()=>{
  const legacy=postgresConfig(config);
  assert.notEqual(legacy.fileImportEnabled,true);assert.notEqual(legacy.databaseCreationEnabled,true);
  assert.equal(connectionProviders.postgresql.readOnlyQueries,true);
  assert.equal(postgresConfig({...config,databaseCreationEnabled:true}).databaseCreationEnabled,true);
  assert.throws(()=>postgresConfig({...config,fileImportEnabled:true}),{code:'INVALID_CONNECTION'});
  const importer=postgresConfig({...config,fileImportEnabled:true,allowedSchemas:['public','sales','private'],allowedImportSchemas:['public','sales']});
  assert.equal(importer.fileImportEnabled,true);assert.notEqual(importer.databaseCreationEnabled,true);
  assert.deepEqual(importer.allowedImportSchemas,['public','sales']);
  for(const grant of ['true',1,null,{}]) {
    assert.throws(()=>postgresConfig({...config,fileImportEnabled:grant}),{code:'INVALID_CONNECTION'});
    assert.throws(()=>postgresConfig({...config,databaseCreationEnabled:grant}),{code:'INVALID_CONNECTION'});
  }
});
test('import schema grants cannot widen read scope, use system schemas, omit default or duplicate entries',()=>{
  for(const allowedImportSchemas of [[],['sales'],['public','sales'],['public','pg_catalog'],['public','information_schema'],['public','public'],['public','public\n'],['public',null],Array(17).fill('public')]) {
    assert.throws(()=>postgresConfig({...config,fileImportEnabled:true,allowedImportSchemas}),{code:'INVALID_CONNECTION'});
  }
});
test('connection form defaults off, persists selected grants and explicitly revokes both capabilities',()=>{
  const saved={id:'con_example',revision:8,provider:'postgresql',name:'业务库',description:'',config};
  const form=connectionForm(saved),initial=connectionInput(form,saved);
  assert.equal(initial.config.fileImportEnabled,false);assert.equal(initial.config.databaseCreationEnabled,false);
  const enabled=connectionInput({...form,fileImportEnabled:true,databaseCreationEnabled:true,allowedSchemasText:'public\nsales',allowedImportSchemasText:'public\nsales'},saved);
  assert.deepEqual(postgresConfig(enabled.config).allowedImportSchemas,['public','sales']);
  const edited=connectionForm({...saved,config:enabled.config});
  assert.equal(edited.allowedImportSchemasText,'public\nsales');
  const disabled=connectionInput({...edited,fileImportEnabled:false,databaseCreationEnabled:false},saved);
  assert.equal(disabled.config.fileImportEnabled,false);assert.equal(disabled.config.databaseCreationEnabled,false);assert.equal(disabled.expectedRevision,8);
  assert.deepEqual(disabled.credentials,{});
});
test('database creation client preserves exact input and current workspace',async t=>{
  let seen;t.mock.method(globalThis,'fetch',async(url,opts)=>{seen={url,opts};return{ok:true,json:async()=>({ok:true,value:{status:'succeeded',database:'orders'}})};});
  const input={connectionId:'con_test',expectedConnectionRevision:4,databaseName:'orders',operationId:'fixed'};
  await new DataSourcesClient('scope one').createImportDatabase(input);
  assert.equal(seen.url,'/api/analysis/v1/shared/file-import-databases?workspaceId=scope%20one');
  assert.deepEqual(JSON.parse(seen.opts.body),input);assert.equal(seen.opts.credentials,'same-origin');
});
test('database creation proxy passes authenticated workspace separately and rejects unauthenticated requests',async()=>{
  const calls=[];const input={connectionId:'con_test',databaseName:'orders',operationId:'fixed'};
  const adapter={createImportDatabase:async(...args)=>{calls.push(args);return{status:'succeeded'};}};
  const invoke=async reject=>{
    const req=Readable.from([Buffer.from(JSON.stringify(input))]);req.method='POST';req.url='/api/analysis/v1/shared/file-import-databases?workspaceId=selected';
    let status,result;const res={writeHead(value){status=value;},end(value){result=JSON.parse(value);},once(){},off(){}};
    await createSharedDataHttp({adapter,reject})(req,res);return{status,result};
  };
  assert.equal((await invoke(()=>false)).status,200);assert.deepEqual(calls,[['selected',input]]);
  assert.equal((await invoke(()=>403)).status,403);assert.equal(calls.length,1);
});
