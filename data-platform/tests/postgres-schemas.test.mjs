import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresConfig } from '../connections/providers.mjs';
import { ConnectionRepository } from '../connections/repository.mjs';
import { connectionForm,connectionInput } from '../ui/sources-client.mjs';
import { compileCandidate } from '../semantic/definition.mjs';
import { readModelingConnection } from '../../semantic-modeling/dsh-adapter/modeling-context.mjs';

const config={host:'127.0.0.1',port:55433,username:'reader',database:'demo',schema:'public',authType:'password',sslMode:'disable'};
test('legacy PostgreSQL config keeps its single schema; new grants are explicit and bounded',()=>{
  assert.deepEqual(postgresConfig(config),config);
  assert.deepEqual(postgresConfig({...config,allowedSchemas:[' public ','sales']}).allowedSchemas,['public','sales']);
  assert.equal(postgresConfig({...config,allowedSchemas:['public',...Array.from({length:15},(_,i)=>`s${i}`)]}).allowedSchemas.length,16);
  for(const allowedSchemas of [null,'public,sales',[],['sales'],['public','public'],['public',null],['public',''],['public','a\nb'],['public','PG_temp'],['public','information_schema'],['public','catalog'],['public',...Array.from({length:16},(_,i)=>`s${i}`)]])
    assert.throws(()=>postgresConfig({...config,allowedSchemas}),{code:'INVALID_CONNECTION'});
});

test('connection UI preserves explicit grants and clearing the field narrows scope to the default',()=>{
  const saved={id:`con_${'a'.repeat(32)}`,revision:7,provider:'postgresql',name:'Reader',config:{...config,allowedSchemas:['public','sales']}};
  const form=connectionForm(saved);assert.equal(form.allowedSchemasText,'public\nsales');
  assert.deepEqual(connectionInput(form,saved).config.allowedSchemas,['public','sales']);
  const narrowed=connectionInput({...form,allowedSchemasText:''},saved);
  assert.deepEqual(narrowed.config.allowedSchemas,['public']);assert.equal(narrowed.expectedRevision,7);
  assert.deepEqual(connectionInput({...form,allowedSchemasText:'public\r\n sales \n'},saved).config.allowedSchemas,['public','sales']);
  const legacy=connectionForm({...saved,config});assert.equal(legacy.allowedSchemasText,'');
  assert.deepEqual(connectionInput(legacy,saved).config.allowedSchemas,['public']);
});

test('changing allowed schemas increments the connection revision, removes catalog cache, and invalidates old model tasks',async()=>{
  const row={id:`con_${'b'.repeat(32)}`,workspace_id:'w',provider:'postgresql',name:'Reader',description:'',config,revision:4,encrypted_credentials:{cipher:'test'}};
  let cached=true;
  const client={release(){},async query(sql,params){
    if(sql.startsWith('update catalog.data_connections')){row.config=JSON.parse(params[4]);row.revision++;}
    if(sql.startsWith('delete from catalog.connection_schemas'))cached=false;
    return {rows:sql.startsWith('select * from catalog.data_connections')?[row]:[]};
  }};
  const repository=new ConnectionRepository({pool:{connect:async()=>client}}, {secrets:{decrypt:async()=>({password:'test-only'}),encrypt:async()=>({cipher:'test'})}});
  const saved=await repository.save({workspaceId:'w',id:row.id,provider:'postgresql',name:'Reader',expectedRevision:4,config:{allowedSchemas:['public','sales']}});
  assert.equal(saved.revision,5);assert.equal(cached,false);assert.deepEqual(saved.config.allowedSchemas,['public','sales']);
  const adapter={listConnections:async()=>[saved],getConnectionSchema:async()=>({database:'demo',schemas:[]})};
  await assert.rejects(readModelingConnection(adapter,{workspaceId:'w'},row.id,{provider:'postgresql',connectionRevision:4,database:'demo'}),{code:'MODELING_SOURCE_CHANGED'});
  assert.equal((await readModelingConnection(adapter,{workspaceId:'w'},row.id)).connectionRevision,5);
});

test('semantic compiler can join explicitly catalogued schemas and rejects uncatalogued ones',()=>{
  const catalog={database:'demo',provider:'postgresql',schemas:[
    {name:'sales',tables:[{name:'orders',columns:[{name:'id',type:'integer'},{name:'customer_id',type:'integer'},{name:'amount',type:'numeric'}]}]},
    {name:'crm',tables:[{name:'customers',columns:[{name:'id',type:'integer'},{name:'region',type:'text'}]}]},
  ]};
  const candidate={name:'Region sales',base:{schema:'sales',table:'orders',alias:'o'},grain:['id'],joins:[{relation:{schema:'crm',table:'customers',alias:'c'},left:{table:'o',column:'customer_id'},rightColumn:'id',cardinality:'many_to_one'}],dimensions:[{name:'region',field:{table:'c',column:'region'}}],measures:[{name:'sales',aggregate:'sum',expression:{table:'o',column:'amount'},description:'订单金额',unit:'CNY'}]};
  const result=compileCandidate(candidate,catalog);assert.ok(JSON.stringify(result).includes('\\"crm\\".\\"customers\\"'));
  assert.throws(()=>compileCandidate({...candidate,joins:[{...candidate.joins[0],relation:{...candidate.joins[0].relation,schema:'private'}}]},catalog),{code:'SEMANTIC_TABLE_NOT_FOUND'});
});
