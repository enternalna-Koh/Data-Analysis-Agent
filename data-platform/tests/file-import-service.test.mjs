import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {FileImports} from '../connections/file-imports.mjs';
import {parseImportFile} from '../connections/file-import-parser.mjs';
import {writeImportedTable,createImportedDatabase,importClientConfig} from '../connections/postgres-file-import.mjs';
import {businessFileFixtures} from '../../tests/fixtures/pg-file-import.mjs';
import {ConnectionError} from '../connections/errors.mjs';
import {connectionRoute} from '../connections/http.mjs';
import {connectionMethods} from '../connections/adapter.mjs';
import {exportWorkbook} from '../../graphic-analysis/file-adapter/excel.mjs';

const config={host:'127.0.0.1',port:5432,username:'fixture',database:'fixture_db',schema:'public',allowedSchemas:['public','imports'],authType:'password',sslMode:'disable',fileImportEnabled:true,allowedImportSchemas:['public','imports'],databaseCreationEnabled:true};
const credentials={password:'test-only-memory'},connectionId=`con_${'a'.repeat(32)}`,fileId=`file_${'b'.repeat(32)}`;
const parsed={columns:[{name:'编号',physicalName:'编号',type:'text',storageType:'text'},{name:'金额',physicalName:'金额',type:'number',storageType:'numeric'}],rows:[{'编号':"0001'; DROP TABLE x;--",'金额':2.5},{'编号':'12345678901234567890','金额':null}],rowCount:2,sheet:null,headerRow:1,warnings:[]};
function remoteFixture(overrides={}){
  const calls=[];const state={existing:null,dbExisting:null,commitFailure:false,commentFailure:false,insertFailure:false,allowed:true,...overrides};
  const client={on(){},async connect(){},async end(){},async query(sql,params){calls.push({sql,params});
    if(sql.includes('current_database()'))return {rows:[{database:config.database}]};
    if(sql.includes('pg_try_advisory'))return {rows:[{locked:true}]};
    if(sql.includes('pg_class c'))return {rows:state.existing?[{relkind:'r',marker:state.existing}]:[]};
    if(sql.includes('pg_database d'))return {rows:state.dbExisting?[{datname:'new_business',marker:state.dbExisting}]:[]};
    if(sql.includes('information_schema.columns'))return {rows:parsed.columns.map(c=>({column_name:c.physicalName,data_type:c.storageType}))};
    if(sql.includes('has_schema_privilege')||sql.includes('rolcreatedb'))return {rows:[{allowed:state.allowed}]};
    if(sql.startsWith('INSERT')&&state.insertFailure)throw Object.assign(new Error('sensitive query/password must not escape'),{code:'XX000'});
    if(sql.startsWith('COMMENT ON DATABASE')&&state.commentFailure)throw Error('private context');
    if(sql==='COMMIT'&&state.commitFailure)throw Error('connection closed after commit');
    if(sql.startsWith('SELECT count'))return {rows:[{count:state.count??parsed.rowCount}]};
    return {rows:[]};}};
  return {calls,state,clientFactory:()=>client};
}
function serviceFixture(){
  const bytes=Buffer.from('编号,金额\n001,2.5\n'),sha256=createHash('sha256').update(bytes).digest('hex'),operations=new Map(),registered=new Map();let writerCalls=0,parseCalls=0,revision=1,refreshFails=false,registrationFails=false,receiptFails=false,commitFails=false;
  const row={id:connectionId,workspace_id:'p_test',provider:'postgresql',revision:1,config:{...config},encrypted_credentials:{opaque:true}};
  const client={release(){},async query(sql,params=[]){
    if(sql.includes('pg_try_advisory'))return {rows:[{locked:true}]};
    if(sql.startsWith('SELECT * FROM catalog.file_import_operations'))return {rows:operations.has(params[1])?[operations.get(params[1])]:[]};
    if(sql.startsWith('INSERT INTO catalog.file_import_operations'))operations.set(params[1],{request_hash:params[3],status:'prepared'});
    if(sql==='COMMIT'&&commitFails)throw Error('lost acknowledgement');
    if(sql.startsWith('UPDATE catalog.file_import_operations')){if(receiptFails)throw Error('private error');Object.assign(operations.get(params[1]),{status:params[2],receipt:JSON.parse(params[3])});}
    if(sql.startsWith('SELECT id,workspace_id,config'))return {rows:registered.has(params[0])?[registered.get(params[0])]:[]};
    if(sql.startsWith('INSERT INTO catalog.data_connections')){if(registrationFails)throw Error('database offline');registered.set(params[0],{id:params[0],workspace_id:params[1],config:JSON.parse(params[4]),revision:1});}
    return {rows:[]};}};
  const connections={pool:{connect:async()=>client},data:{file:async(workspace,id)=>{if(workspace!=='p_test'||id!==fileId)throw Object.assign(Error('missing'),{code:'FILE_NOT_FOUND'});return {id:fileId,workspaceId:workspace,version:1,sha256,filename:'source.csv',storageKey:'original',sizeBytes:bytes.length};}},
    async get(workspace,id,tx){if(workspace!=='p_test'||id!==connectionId)throw new ConnectionError('CONNECTION_NOT_FOUND','连接不存在。',404);return {...row,revision:tx?revision:row.revision};},
    async list(){return [{...row,workspaceId:row.workspace_id,builtin:false},{id:'builtin-postgres',builtin:true,provider:'postgresql',config:{}}];},
    secrets:{decrypt:async()=>credentials,encrypt:async()=>({opaque:true}),internalToken:async()=>'not-a-production-key'},refresh:async()=>{if(refreshFails)throw Error('refresh unavailable');return {status:'succeeded'};}};
  const service=new FileImports(connections,{storage:{get:async()=>bytes},parser:async()=>{parseCalls++;return parsed;},tableWriter:async()=>{writerCalls++;return {committed:true,idempotent:writerCalls>1,verified:true,verification:'transaction-and-row-count'};},databaseWriter:async()=>({created:true,verified:true,idempotent:false})});
  const input={fileId,fileVersion:1,sha256,connectionId,expectedConnectionRevision:1,schema:'public',tableName:'sales',operationId:'import-one'};
  return {service,connections,row,input,operations,registered,get writerCalls(){return writerCalls;},get parseCalls(){return parseCalls;},set revision(v){revision=v;},set refreshFails(v){refreshFails=v;},set registrationFails(v){registrationFails=v;},set receiptFails(v){receiptFails=v;},set commitFails(v){commitFails=v;}};
}

test('real Excel and CSV workers preserve all 1007 oracle rows, long identifiers, times and late mixed values',async()=>{
  const fixtures=businessFileFixtures();for(const kind of ['xlsx','csv']){const actual=await parseImportFile(fixtures[kind]);assert.equal(actual.rowCount,1007);assert.deepEqual(actual.rows,fixtures[kind].rows);assert.equal(actual.columns.length,fixtures[kind].columns.length);}
});
test('CSV respects selected header after a preamble, quotes and trailing empty fields; unsafe numeric override and malformed CSV fail',async()=>{
  const value=await parseImportFile({filename:'a.csv',bytes:Buffer.from('说明\nid,note,last\n001,"a,b\nline",\n'),options:{headerRow:2}});
  assert.deepEqual(value.rows,[{id:'001',note:'a,b\nline',last:null}]);
  await assert.rejects(parseImportFile({filename:'a.csv',bytes:Buffer.from('id\n12345678901234567890'),options:{columnTypes:[{column:1,type:'number'}]}}),{code:'TYPE_CONFLICT'});
  await assert.rejects(parseImportFile({filename:'a.csv',bytes:Buffer.from('id,value\n"unterminated')}),{code:'CSV_INVALID'});
});
test('multi-sheet requires exact selection, no missing formula blank bypass, no row/SQL/path parser options',async()=>{
  const fixture=businessFileFixtures().xlsx;
  await assert.rejects(parseImportFile({...fixture,options:{}}),{code:'SHEET_REQUIRED'});
  await assert.rejects(parseImportFile({...fixture,options:{sheet:'not found'}}),{code:'SHEET_NOT_FOUND'});
  assert.throws(()=>parseImportFile({...fixture,options:{missingFormula:'blank'}}),{code:'INVALID_FILE_IMPORT'});
});
test('explicit numeric conversions cannot silently round high precision CSV or Excel text decimals',async()=>{
  for(const filename of ['a.csv','a.xlsx']){
    const value='0.1234567890123456789';
    const bytes=filename.endsWith('csv')?Buffer.from(`amount\n${value}\n`):exportWorkbook({columns:[{name:'amount',key:'amount',type:'text'}],rows:[{amount:value}]});
    assert.equal((await parseImportFile({filename,bytes})).rows[0].amount,value);
    await assert.rejects(parseImportFile({filename,bytes,options:{columnTypes:[{column:1,type:'number'}]}}),{code:'TYPE_CONFLICT'});
  }
  const safe=await parseImportFile({filename:'a.csv',bytes:Buffer.from('amount\n1.2500e2\n'),options:{columnTypes:[{column:1,type:'number'}]}});assert.equal(safe.rows[0].amount,125);
  const underflow={filename:'a.csv',bytes:Buffer.from('amount\n1e-324\n')};assert.equal((await parseImportFile(underflow)).rows[0].amount,'1e-324');await assert.rejects(parseImportFile({...underflow,options:{columnTypes:[{column:1,type:'number'}]}}),{code:'TYPE_CONFLICT'});
});
test('long and colliding field names stay uniquely mapped within PostgreSQL byte limits without extra columns',async()=>{
  const headers=['字段'.repeat(40),'column_1',...Array.from({length:65},(_,i)=>`column_1_${i+1}`)];
  const parsed=await parseImportFile({filename:'names.csv',bytes:Buffer.from(headers.join(',')+'\n'+headers.map(()=>'1').join(',')+'\n')});
  assert.equal(parsed.columns.length,headers.length);assert.equal(parsed.columns[0].name,headers[0]);assert.equal(parsed.columns[0].physicalName,'column_1_66');assert.equal(new Set(parsed.columns.map(c=>c.physicalName)).size,headers.length);assert.ok(parsed.columns.every(c=>Buffer.byteLength(c.physicalName)<=63));
});
test('writer uses only quoted fixed DDL and bound values, preserves column count, verifies before COMMIT',async()=>{
  const f=remoteFixture();const result=await writeImportedTable({config,credentials,schema:'public',tableName:'销"售',parsed,marker:'source-marker',clientFactory:f.clientFactory});
  assert.equal(result.committed,true);const insert=f.calls.find(c=>c.sql.startsWith('INSERT'));
  assert.deepEqual(insert.params,[...Object.values(parsed.rows[0]),...Object.values(parsed.rows[1])]);assert.ok(!insert.sql.includes('DROP TABLE'));
  assert.equal(f.calls.find(c=>c.sql.startsWith('CREATE TABLE')).sql,'CREATE TABLE "public"."销""售" ("编号" text,"金额" numeric)');
  assert.ok(f.calls.findIndex(c=>c.sql.startsWith('SELECT count'))<f.calls.findIndex(c=>c.sql==='COMMIT'));
});
test('existing unmarked table is never written; exact receipt retry validates schema/count without INSERT',async()=>{
  const f=remoteFixture({existing:'other'});await assert.rejects(writeImportedTable({config,credentials,schema:'public',tableName:'sales',parsed,marker:'mine',clientFactory:f.clientFactory}),{code:'IMPORT_TABLE_EXISTS'});assert.ok(!f.calls.some(c=>c.sql.startsWith('INSERT')||c.sql.startsWith('CREATE')));
  f.state.existing='mine';const result=await writeImportedTable({config,credentials,schema:'public',tableName:'sales',parsed,marker:'mine',clientFactory:f.clientFactory});assert.equal(result.idempotent,true);assert.equal(result.verification,'source-marker-schema-and-row-count');
  f.state.count=1;await assert.rejects(writeImportedTable({config,credentials,schema:'public',tableName:'sales',parsed,marker:'mine',clientFactory:f.clientFactory}),{code:'IMPORT_RESULT_CHANGED'});
});
test('mid-insert failure rolls back, commit acknowledgement loss is unknown, unknown missing table cannot be recreated',async()=>{
  const args={config,credentials,schema:'public',tableName:'sales',parsed,marker:'mine'},f=remoteFixture({insertFailure:true});
  await assert.rejects(writeImportedTable({...args,clientFactory:f.clientFactory}),e=>e.code==='FILE_IMPORT_FAILED'&&!e.message.includes('password'));assert.ok(f.calls.some(c=>c.sql==='ROLLBACK'));assert.ok(!f.calls.some(c=>c.sql==='COMMIT'));
  const unknown=await writeImportedTable({...args,clientFactory:remoteFixture({commitFailure:true}).clientFactory});assert.equal(unknown.status,'unknown');assert.equal(unknown.committed,null);
  await assert.rejects(writeImportedTable({...args,recoveryOnly:true,clientFactory:remoteFixture().clientFactory}),{code:'IMPORT_RECOVERY_REQUIRED'});
});
test('writer locks query settings and TLS; rejects disabled and unauthorized schemas before connection',async()=>{
  assert.equal(importClientConfig({...config,sslMode:'verify-full'},credentials).ssl.rejectUnauthorized,true);assert.equal(importClientConfig({...config,sslMode:'require'},credentials).ssl.rejectUnauthorized,false);assert.match(importClientConfig(config,credentials).options,/standard_conforming_strings=on/);
  let connected=false;await assert.rejects(writeImportedTable({config:{...config,fileImportEnabled:false},credentials,schema:'public',tableName:'sales',parsed,marker:'m',clientFactory:()=>{connected=true;}}),{code:'FILE_IMPORT_FORBIDDEN'});assert.equal(connected,false);
});
test('database creation requires separate permission, refuses existing name, and does not wrap CREATE DATABASE in a transaction',async()=>{
  const args={config,credentials,databaseName:'new_business',marker:'mine'},f=remoteFixture();assert.equal((await createImportedDatabase({...args,clientFactory:f.clientFactory})).created,true);assert.ok(f.calls.some(c=>c.sql.startsWith('CREATE DATABASE')));assert.ok(!f.calls.some(c=>c.sql==='BEGIN'));
  await assert.rejects(createImportedDatabase({...args,config:{...config,databaseCreationEnabled:false},clientFactory:f.clientFactory}),{code:'DATABASE_CREATION_FORBIDDEN'});
  await assert.rejects(createImportedDatabase({...args,clientFactory:remoteFixture({dbExisting:'other'}).clientFactory}),{code:'DATABASE_EXISTS'});
  const noRight=remoteFixture({allowed:false});await assert.rejects(createImportedDatabase({...args,clientFactory:noRight.clientFactory}),{code:'DATABASE_CREATION_PERMISSION_DENIED'});assert.ok(!noRight.calls.some(c=>c.sql.startsWith('CREATE DATABASE')));
});
test('database COMMENT failure returns created-but-unknown; only exact marker can recover existing database',async()=>{
  const args={config,credentials,databaseName:'new_business',marker:'mine'};
  const failed=await createImportedDatabase({...args,clientFactory:remoteFixture({commentFailure:true}).clientFactory});assert.equal(failed.created,true);assert.equal(failed.status,'unknown');
  const f=remoteFixture({dbExisting:'mine'}),retry=await createImportedDatabase({...args,recoveryOnly:true,clientFactory:f.clientFactory});assert.equal(retry.idempotent,true);assert.ok(!f.calls.some(c=>c.sql.startsWith('CREATE DATABASE')));
});
test('service rejects wrong file ownership/version/hash, disabled grant, and disallowed schema before remote writes',async()=>{
  for(const changed of [{fileVersion:2},{sha256:'f'.repeat(64)},{schema:'private'},{rows:[]}]){const f=serviceFixture();await assert.rejects(f.service.importFile('p_test',{...f.input,...changed}));assert.equal(f.writerCalls,0);}
  const f=serviceFixture();await assert.rejects(f.service.importFile('other',f.input),{code:'CONNECTION_NOT_FOUND'});f.row.config.fileImportEnabled=false;await assert.rejects(f.service.importFile('p_test',f.input),{code:'FILE_IMPORT_FORBIDDEN'});assert.equal(f.parseCalls,0);
});
test('operation fingerprint rejects changed parameters; permission revision is rechecked under lock after parsing',async()=>{
  const f=serviceFixture();const first=await f.service.importFile('p_test',f.input);assert.equal(first.committed,true);await assert.rejects(f.service.importFile('p_test',{...f.input,tableName:'different'}),{code:'OPERATION_CONFLICT'});assert.equal(f.writerCalls,1);
  const changed=serviceFixture();changed.revision=2;await assert.rejects(changed.service.importFile('p_test',changed.input),{code:'CONNECTION_VERSION_CONFLICT'});assert.equal(changed.writerCalls,0);
});
test('committed table remains succeeded when catalog refresh fails, and same operation retries remain fixed',async()=>{
  const f=serviceFixture();f.refreshFails=true;const result=await f.service.importFile('p_test',f.input);assert.equal(result.status,'succeeded');assert.equal(result.catalogRefreshWarning.code,'IMPORT_CATALOG_REFRESH_FAILED');assert.equal((await f.service.importFile('p_test',f.input)).idempotent,true);
});
test('new database registers a stable separate connection with only public scope and no creation grant',async()=>{
  const f=serviceFixture(),input={connectionId,expectedConnectionRevision:1,databaseName:'new_business',operationId:'create-one'};
  const result=await f.service.createDatabase('p_test',input);assert.equal(result.registered,true);const target=f.registered.get(result.connectionId);assert.equal(target.config.database,'new_business');assert.deepEqual(target.config.allowedSchemas,['public']);assert.deepEqual(target.config.allowedImportSchemas,['public']);assert.equal(target.config.fileImportEnabled,true);assert.equal(target.config.databaseCreationEnabled,false);
  assert.equal((await f.service.createDatabase('p_test',input)).connectionId,result.connectionId);assert.equal(f.registered.size,1);
});
test('remote database creation with local registration failure yields pending rather than a false success; same operation repairs',async()=>{
  const f=serviceFixture(),input={connectionId,expectedConnectionRevision:1,databaseName:'new_business',operationId:'create-one'};f.registrationFails=true;
  const result=await f.service.createDatabase('p_test',input);assert.equal(result.status,'registration_pending');assert.equal(result.created,true);assert.equal(result.registered,false);
  f.registrationFails=false;assert.equal((await f.service.createDatabase('p_test',input)).registered,true);
});
test('local receipt or COMMIT failure cannot report a registered database; confirmed table commit is preserved',async()=>{
  for(const fault of ['receiptFails','commitFails']){
    const f=serviceFixture();f[fault]=true;const result=await f.service.createDatabase('p_test',{connectionId,expectedConnectionRevision:1,databaseName:'new_business',operationId:'create-one'});
    assert.equal(result.status,'registration_pending');assert.equal(result.created,true);assert.equal(result.registered,false);assert.equal(result.committed,null);assert.equal(result.connectionId,undefined);
    const table=serviceFixture();table[fault]=true;const imported=await table.service.importFile('p_test',table.input);assert.equal(imported.status,'succeeded');assert.equal(imported.committed,true);assert.ok(imported.localReceiptWarning);
  }
});
test('connection adapter and authenticated routes expose dedicated imports, never arbitrary query operations',async()=>{
  const calls=[],adapter=connectionMethods(async(path,options)=>{calls.push({path,options});return {};},{secrets:{internalToken:async()=>'fixture'}});
  const controller=new AbortController();await adapter.listFileImportTargets('p_test',{signal:controller.signal});await adapter.importProjectFileToDatabase('p_test',{operationId:'o'},{signal:controller.signal});await adapter.createImportDatabase('p_test',{databaseName:'new_business'},{signal:controller.signal});assert.ok(calls.every(c=>c.options.signal===controller.signal));
  assert.deepEqual(calls.map(c=>c.path),['/api/data/v1/workspaces/p_test/file-import-targets','/api/data/v1/workspaces/p_test/file-imports','/api/data/v1/workspaces/p_test/file-import-databases']);
  let invoked=false;await assert.rejects(connectionRoute({method:'GET',headers:{},once(){},off(){}},['workspaces','p_test','file-import-targets'],{}, {secrets:{authorize:async()=>{throw new ConnectionError('UNAUTHORIZED','denied',401);}},fileImports:{targets:async()=>{invoked=true;}}}),{code:'UNAUTHORIZED'});assert.equal(invoked,false);
});
