import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { Readable } from 'node:stream';
import { SecretStore } from '../connections/secrets.mjs';
import { validateDefinition, mergeCredentials } from '../connections/definition.mjs';
import { ConnectionRepository, publicConnection, BUILTIN_ID } from '../connections/repository.mjs';
import { ConnectionError } from '../connections/errors.mjs';
import { connectionRoute } from '../connections/http.mjs';
import { connectionMethods } from '../connections/adapter.mjs';
import { createSharedDataHttp } from '../integration/http.mjs';

const connectionId=`con_${'a'.repeat(32)}`;
const definition={name:'Example warehouse',description:'Only metadata',provider:'snowflake',config:{account:'org-account',username:'reader',database:'EXAMPLE',warehouse:'COMPUTE_WH',authType:'password'},credentials:{password:'TEST-SECRET-NOT-REAL'}};
const secretStore=()=>new SecretStore({key:randomBytes(32)});

test('AES-GCM round trips credentials, randomizes ciphertext, and binds workspace plus connection',async()=>{
  const secrets=secretStore();const scope='["workspace-a","connection-a"]';
  const a=await secrets.encrypt(definition.credentials,scope), b=await secrets.encrypt(definition.credentials,scope);
  assert.notEqual(a.data,b.data);assert.ok(!JSON.stringify(a).includes(definition.credentials.password));
  assert.deepEqual(await secrets.decrypt(a,scope),definition.credentials);
  await assert.rejects(secrets.decrypt(a,'["workspace-b","connection-a"]'),{code:'CREDENTIALS_UNAVAILABLE'});
  await assert.rejects(secretStore().decrypt(a,scope),{code:'CREDENTIALS_UNAVAILABLE'});
  await assert.rejects(secrets.decrypt({...a,tag:randomBytes(16).toString('base64')},scope),{code:'CREDENTIALS_UNAVAILABLE'});
});

test('internal credential endpoint authentication requires exact HMAC token including non-ASCII headers',async()=>{
  const secrets=secretStore();const token=await secrets.internalToken();
  await secrets.authorize({headers:{'x-dsh-connection-service':token}});
  for(const value of [undefined,'a'.repeat(64),'密'.repeat(64),[token]])await assert.rejects(secrets.authorize({headers:{'x-dsh-connection-service':value}}),{code:'UNAUTHORIZED',status:401});
});

test('configuration rejects URL endpoints, unknown options and unsupported providers',()=>{
  assert.equal(validateDefinition(definition).config.account,'org-account');
  for(const account of ['https://evil.test','localhost','127.0.0.1','abc.snowflakecomputing.com','abc/path','abc:443','abc@evil.test'])
    assert.throws(()=>validateDefinition({...definition,config:{...definition.config,account}}),{code:'INVALID_CONNECTION'});
  assert.throws(()=>validateDefinition({...definition,config:{...definition.config,host:'evil.test'}}),{code:'INVALID_CONNECTION'});
  assert.throws(()=>validateDefinition({...definition,provider:'mysql'}),{code:'PROVIDER_NOT_IMPLEMENTED'});
});

test('blank edits retain secrets, auth switches require new credentials, and key errors never echo PEM',()=>{
  assert.deepEqual(mergeCredentials({password:''},definition.credentials,'password','password'),definition.credentials);
  assert.deepEqual(mergeCredentials({password:'replacement'},definition.credentials,'password','password'),{password:'replacement'});
  assert.throws(()=>mergeCredentials({},definition.credentials,'keypair','password'),{code:'CREDENTIALS_REQUIRED'});
  assert.throws(()=>mergeCredentials({privateKey:'sensitive-invalid-pem'},undefined,'keypair'),error=>error.code==='INVALID_PRIVATE_KEY'&&!error.message.includes('sensitive'));
  const key=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{format:'pem',type:'pkcs8',cipher:'aes-256-cbc',passphrase:'test-phrase'},publicKeyEncoding:{format:'pem',type:'spki'}}).privateKey;
  assert.equal(mergeCredentials({privateKey:key,passphrase:'test-phrase'},undefined,'keypair').privateKey,key);
});

test('private-key replacement clears the previous passphrase and plain PEM ignores unused legacy passphrases',()=>{
  const pair=generateKeyPairSync('rsa',{modulusLength:2048});
  const encrypted=pair.privateKey.export({format:'pem',type:'pkcs8',cipher:'aes-256-cbc',passphrase:'old-phrase'});
  const plain=pair.privateKey.export({format:'pem',type:'pkcs8'});
  const existing={privateKey:encrypted,passphrase:'old-phrase'};
  assert.deepEqual(mergeCredentials({},existing,'keypair','keypair'),existing);
  assert.deepEqual(mergeCredentials({privateKey:plain},existing,'keypair','keypair'),{privateKey:plain});
  assert.deepEqual(mergeCredentials({}, {privateKey:plain,passphrase:'unused-old-phrase'},'keypair','keypair'),{privateKey:plain});
  const replacement=pair.privateKey.export({format:'pem',type:'pkcs8',cipher:'aes-256-cbc',passphrase:'new-phrase'});
  assert.throws(()=>mergeCredentials({privateKey:replacement},existing,'keypair','keypair'),{code:'INVALID_PRIVATE_KEY'});
  assert.deepEqual(mergeCredentials({privateKey:replacement,passphrase:'new-phrase'},existing,'keypair','keypair'),{privateKey:replacement,passphrase:'new-phrase'});
});

test('refresh normalizes legacy plain-PEM passphrases before invoking the Python connector',async()=>{
  const privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'});
  const row={id:connectionId,name:'Legacy PEM',provider:'snowflake',revision:1,config:{...definition.config,authType:'keypair'},encrypted_credentials:{encrypted:true}};
  const client={query:async sql=>({rows:sql.startsWith('select revision')?[{revision:1}]:[]}),release(){}};
  let credentials;
  const repository=new ConnectionRepository({pool:{query:async()=>({rows:[row]}),connect:async()=>client}},
    {secrets:{decrypt:async()=>({privateKey,passphrase:'unused-old-phrase'})},connector:{run:async(_config,value)=>{credentials=value;return {database:'EXAMPLE',schemas:[],tableCount:0,columnCount:0};}}});
  assert.equal((await repository.refresh('workspace',connectionId)).status,'succeeded');
  assert.deepEqual(credentials,{privateKey});
});

test('public connection serializer never includes encrypted or plaintext credentials',()=>{
  const row={id:connectionId,workspace_id:'a',config:definition.config,encrypted_credentials:{data:'CIPHERTEXT'},password:'LEAK',privateKey:'LEAK',revision:1};
  const publicValue=publicConnection(row);assert.equal(publicValue.hasCredentials,true);assert.ok(!JSON.stringify(publicValue).includes('LEAK'));assert.ok(!JSON.stringify(publicValue).includes('CIPHERTEXT'));
});

test('connection lookup and history enforce exact workspace scope including unknown workspaces',async()=>{
  const calls=[];const pool={async query(sql,params){calls.push({sql,params});return {rows:[]};}};
  const repository=new ConnectionRepository({pool},{secrets:secretStore()});
  await assert.rejects(repository.get('unknown-workspace',connectionId),{code:'CONNECTION_NOT_FOUND'});
  assert.deepEqual(await repository.history('unknown-workspace'),[]);
  assert.deepEqual(calls.map(call=>call.params),[['unknown-workspace',connectionId],['unknown-workspace']]);
  assert.ok(calls.every(call=>call.sql.includes('workspace_id=$1')));
});

test('builtin metadata reads only own and public datasets, filters analysis results and keeps nullability unknown',async()=>{
  const calls=[];const data={pool:{},health:async()=>({database:'local'}),datasets:async workspaceId=>{calls.push(workspaceId);return [{id:workspaceId,name:workspaceId,workspaceId,columns:[{name:'value',type:'number'}]},{id:'result',source:{kind:'model-result'}},{id:'document',source:{documentId:'doc'}}];}};
  const catalog=await new ConnectionRepository(data).localCatalog('workspace-a');
  assert.deepEqual(calls,['workspace-a','default']);assert.equal(catalog.tableCount,2);assert.equal(catalog.schemas[0].tables[0].columns[0].nullable,null);
});

test('first-use builtin schema reads the authorized registry without cache or history writes',async()=>{
  const reads=[],queries=[];
  const data={pool:{query:async(sql)=>{queries.push(sql);assert.match(sql,/^select metadata /i);return {rows:[]};}},health:async()=>({database:'local'}),datasets:async workspaceId=>{
    reads.push(workspaceId);return [{id:workspaceId,workspaceId,name:'Orders',physicalSchema:'public',physicalTable:`orders_${workspaceId}`,columns:[{name:'amount',type:'number'}]},{id:'result',source:{kind:'model-result'}}];
  }};
  const value=await new ConnectionRepository(data).schema('work','builtin-postgres');
  assert.equal(value.catalogMode,'registered-datasets');assert.equal(value.refreshedAt,null);assert.ok(Number.isFinite(Date.parse(value.observedAt)));
  assert.deepEqual(reads,['work','default']);assert.equal(value.tableCount,2);assert.equal(queries.length,2);
  assert.deepEqual(value.schemas[0].tables.map(t=>t.workspaceId),['work','default']);
});

test('builtin saved metadata keeps its explicit exclusions and is not silently rebuilt',async()=>{
  const metadata={connectionId:'builtin-postgres',refreshedAt:'2026-10-21T00:00:00Z',schemas:[{name:'public',tables:[{name:'Private',aiExcluded:true}]}]};
  const repository=new ConnectionRepository({pool:{query:async()=>({rows:[{metadata}]})},health:async()=>({database:'local'}),datasets:async()=>{throw Error('unexpected registry rebuild');}});
  assert.deepEqual(await repository.schema('work','builtin-postgres'),metadata);
});

test('an unrefreshed external connection never falls back to the local registry',async()=>{
  const row={id:connectionId,workspace_id:'work',provider:'postgresql',name:'Remote',config:{database:'remote'},revision:1};
  const repository=new ConnectionRepository({pool:{query:async sql=>({rows:sql.startsWith('select metadata')?[]:[row]})},datasets:async()=>{throw Error('wrong database');}});
  const value=await repository.schema('work',connectionId);assert.equal(value.database,'remote');assert.deepEqual(value.schemas,[]);assert.equal(value.catalogMode,undefined);
});

test('complete replacement password recovers unreadable encrypted credentials',async()=>{
  const row={id:connectionId,workspace_id:'a',provider:'snowflake',name:'Example',description:'',config:definition.config,encrypted_credentials:{v:999}};
  const repository=new ConnectionRepository({pool:{query:async()=>({rows:[row]})}},{secrets:secretStore()});
  await assert.rejects(repository.resolve({workspaceId:'a',id:connectionId}),{code:'CREDENTIALS_UNAVAILABLE'});
  const resolved=await repository.resolve({workspaceId:'a',id:connectionId,credentials:{password:'replacement'}});
  assert.deepEqual(resolved.credentials,{password:'replacement'});
});

test('refresh reserves before database lookup and clears reservation after lookup errors',async()=>{
  let release;const pool={query:()=>new Promise(resolve=>{release=resolve;})};
  const repository=new ConnectionRepository({pool});
  const first=repository.refresh('a',connectionId);
  await assert.rejects(repository.refresh('a',connectionId),{code:'REFRESH_IN_PROGRESS'});
  release({rows:[]});await assert.rejects(first,{code:'CONNECTION_NOT_FOUND'});assert.equal(repository.refreshing.size,0);
});

test('connection routes reject direct unauthorized access and redact asynchronous database errors',async()=>{
  const secrets=secretStore();const req={method:'GET',headers:{}};const parts=['workspaces','a','connections'];
  await assert.rejects(connectionRoute(req,parts,null,{secrets}),{code:'UNAUTHORIZED',status:401});
  req.headers['x-dsh-connection-service']=await secrets.internalToken();
  await assert.rejects(connectionRoute(req,parts,null,{secrets,list:async()=>{throw new Error('SECRET database detail');}}),error=>error.code==='CONNECTION_FAILED'&&!error.message.includes('SECRET'));
});

test('server-side adapter adds private service token; proxy scopes by URL and rejects unauthenticated callers',async()=>{
  const secrets=secretStore();let call;
  await connectionMethods(async(path,options)=>{call={path,options};return [];},{secrets}).listConnections('workspace-a');
  assert.equal(call.path,'/api/data/v1/workspaces/workspace-a/connections');assert.equal(call.options.headers['x-dsh-connection-service'],await secrets.internalToken());
  let received;const handler=createSharedDataHttp({reject:()=>false,adapter:{saveConnection:async input=>{received=input;return {id:connectionId};}}});
  const req=Readable.from([JSON.stringify({...definition,workspaceId:'other'})]);req.method='POST';req.url='/api/analysis/v1/shared/connections?workspaceId=chosen';
  let status,payload;const res={writeHead(value){status=value;},end(value){payload=JSON.parse(value);}};
  await handler(req,res);assert.equal(status,200);assert.equal(received.workspaceId,'chosen');assert.equal(payload.value.id,connectionId);
  await createSharedDataHttp({reject:()=>401,adapter:{}})({url:req.url},res);assert.equal(status,401);
});
