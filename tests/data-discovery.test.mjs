import test from 'node:test';
import assert from 'node:assert/strict';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {discoverData,discoveryTerms} from '../briefer-integration/service/data-discovery.mjs';
import {ConnectionRepository} from '../data-platform/connections/repository.mjs';
const projectId='p_1234567890abcdef12345678',foreign='p_abcdef1234567890abcdef12',documentId='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const fields=names=>names.map(name=>({name,type:'text'}));
function fixture(){
  const calls=[],connection={id:'con_own',workspaceId:projectId,name:'交易仓库',description:'业务销售分析',provider:'snowflake',config:{database:'BIZ',username:'DO_NOT_EXPOSE',password:'DO_NOT_EXPOSE'},lastRefreshAt:'2026-10-12T00:00:00Z'};
  const connections={[projectId]:[connection],default:[{...connection,id:'con_public',workspaceId:'default',name:'公共样例',description:''}]};
  const catalogs={con_own:{connectionId:'con_own',database:'BIZ',refreshedAt:'2026-10-12T00:00:00Z',schemas:[{name:'PUBLIC',tables:[
    {name:'INVOICE',columns:fields(['INVOICEID','CUSTOMERID','INVOICEDATE','BILLINGCOUNTRY','TOTAL'])},
    {name:'COUNTRY_WEATHER',columns:fields(['COUNTRY','DATE','TEMPERATURE'])},
    {name:'CUSTOMERS',columns:fields(['CUSTOMERID','COUNTRY','CREATED_DATE'])},
  ]}]},con_public:{connectionId:'con_public',database:'PUBLIC_DB',refreshedAt:'2026-10-12T00:00:00Z',schemas:[{name:'DEMO',tables:[{name:'PRODUCT_PRICE',columns:fields(['PRODUCT','PRICE'])}]}]}};
  const datasets={[projectId]:[],default:[]},models=[],outputs=[];
  const document={documentId,title:'Current Notebook',revision:'a'.repeat(64),blocks:[{id:'block-sql',language:'sql',dataSourceId:`platform:${projectId}:con_own`}]};
  const shared={
    listConnections:async workspace=>{calls.push(['connections',workspace]);return connections[workspace]??[];},
    getConnectionSchema:async(workspace,id)=>{calls.push(['schema',workspace,id]);return catalogs[id];},
    listDatasets:async workspace=>{calls.push(['datasets',workspace]);return datasets[workspace]??[];},
    listModels:async workspace=>{calls.push(['models',workspace]);return models;},
  };
  const adapter={call:async(method,args)=>{calls.push([method,args]);assert.ok(['read','outputs.list'].includes(method),'No native mutation/query allowed');assert.equal(args.projectId,projectId);if(args.documentId!==documentId)throw Object.assign(Error('foreign'),{code:'DOCUMENT_NOT_FOUND',status:404});return method==='read'?document:{outputs};}};
  const service=new BrieferService({adapter,shared,analysis:{call:async method=>{assert.equal(method,'projects');return[{id:projectId,name:'test'}];}},draftPath:'unused/discovery-drafts.json'});
  const run=(query='按客户国家观察每月销售金额',rest={})=>service.call('discover',{projectId,query,...rest});
  return{service,shared,adapter,connection,connections,catalogs,datasets,models,outputs,document,calls,run};
}

test('business aliases find an English source with real qualified references and metadata-only calls',async()=>{
  const f=fixture(),r=await f.run();assert.equal(r.status,'matches');assert.equal(r.candidates[0].name,'INVOICE');
  assert.deepEqual(r.candidates[0].reference,{workspaceId:projectId,connectionId:'con_own',database:'BIZ',schema:'PUBLIC',table:'INVOICE'});
  assert.equal(r.candidates[0].sqlRelation,'"BIZ"."PUBLIC"."INVOICE"');
  assert.deepEqual(new Set(r.candidates[0].matchedOn.map(m=>m.term)),new Set(['sales','amount','customer','geography','time']));
  assert.ok(r.candidates[0].fields.some(c=>c.name==='BILLINGCOUNTRY'));assert.equal(r.matching,'explainable_keywords');assert.equal(r.readOnly,true);
  assert.doesNotMatch(JSON.stringify(r),/DO_NOT_EXPOSE|password|username|credentials/);assert.ok(f.calls.every(([method])=>['connections','schema','datasets','models'].includes(method)));
});

test('no-match and missing catalogs are explicit; generic time/location cannot identify a sales source',async()=>{
  const f=fixture();assert.equal((await f.run('托卡马克磁约束与核聚变中子壁负荷')).status,'no_match');
  f.catalogs.con_own.schemas[0].tables=f.catalogs.con_own.schemas[0].tables.filter(t=>t.name!=='INVOICE');f.connection.description='';
  const partial=await f.run();assert.equal(partial.status,'ambiguous');assert.ok(partial.clarification);
  f.catalogs.con_public={connectionId:'con_public',database:'PUBLIC_DB',refreshedAt:null,schemas:[]};const r=await f.run('zzz');assert.equal(r.missingCatalogs[0].reason,'not_refreshed');
});

test('limit one preserves ambiguity computed from all candidates',async()=>{
  const f=fixture();f.catalogs.con_own.schemas[0].tables=[{name:'A',columns:fields(['amount'])},{name:'B',columns:fields(['total'])}];f.catalogs.con_public.schemas=[];
  const r=await f.run('金额',{limit:1});assert.equal(r.status,'ambiguous');assert.equal(r.candidates.length,1);assert.equal(r.totalMatches,2);assert.equal(r.truncated,true);
});

test('connection scope rejects foreign IDs before schema calls and does not expose foreign or AI-excluded metadata',async()=>{
  const f=fixture();await assert.rejects(f.run('sales',{connectionId:'con_foreign'}),{code:'CONNECTION_NOT_FOUND'});assert.equal(f.calls.filter(c=>c[0]==='schema').length,0);
  f.connections[projectId].push({...f.connection,id:'con_excluded',aiEnabled:false});
  f.catalogs.con_own.schemas[0].tables.push({name:'HIDDEN_SALES',aiExcluded:true,columns:fields(['secret'])},{name:'FOREIGN_SALES',workspaceId:foreign,columns:[]});
  f.catalogs.con_own.schemas[0].tables[0].columns.push({name:'SECRET_COLUMN',aiEnabled:false});
  f.datasets[projectId].push({id:'foreign-dataset',workspaceId:foreign,name:'leaked sales',columns:[]});
  const r=await f.run('sales');assert.doesNotMatch(JSON.stringify(r),/SECRET_COLUMN|HIDDEN_SALES|FOREIGN_SALES|leaked sales|con_excluded/);assert.ok(r.errors.some(e=>e.code==='PROJECT_SCOPE'));
  assert.ok(f.calls.filter(c=>c[0]==='schema').every(c=>[projectId,'default'].includes(c[1])));
});

test('only current project models and own/public dataset schemas are discovered with immutable versions',async()=>{
  const f=fixture();f.datasets.default.push({id:'ds_public',workspaceId:'default',name:'Revenue data',version:2,columns:fields(['revenue','date'])});
  f.models.push({id:'mdl_sales',workspaceId:projectId,name:'Sales model',description:'Validated business definition',version:3,dimensions:['country'],measures:[{name:'total_revenue',aggregate:'sum',field:'amount'}]});
  const r=await f.run('revenue');assert.equal(r.candidates.find(c=>c.kind==='dataset').reference.datasetVersion,2);const model=r.candidates.find(c=>c.kind==='model');assert.equal(model.reference.modelVersion,3);assert.deepEqual(new Set(model.fields.map(f=>f.name)),new Set(['total_revenue','country']));
  assert.deepEqual(f.calls.filter(c=>c[0]==='models').map(c=>c[1]),[projectId]);
});

test('unique online document supplies schema context; stale, truncated and implicit outputs stay unverified',async()=>{
  const f=fixture();f.service.views.set('one',{id:'one',projectId,documentId,online:true,lastSeen:Date.now()});
  for(const [i,extra] of [{stale:true},{stale:false,truncated:true},{stale:false,outputOwnershipHint:'implicit-python'},{stale:false}].entries()){
    f.document.blocks.push({id:`cell${i}`,language:'python'});
    f.outputs.push({producerBlockId:`cell${i}`,outputId:`out${i}`,name:`sales_${i}`,columns:fields(['amount']),executedAt:'2026-10-12T00:00:00Z',outputOwnershipHint:'explicit-python',completeness:'complete',...extra});
  }
  const r=await f.run('sales',{limit:20});assert.equal(r.context.reason,'unique_online_notebook');
  const candidates=r.candidates.filter(c=>c.kind==='notebook_output');assert.equal(candidates.length,4);assert.deepEqual(candidates.map(c=>c.freshness.verified),[false,false,false,true]);
  assert.equal(candidates[1].freshness.truncated,true);assert.equal(candidates[0].freshness.stale,true);
});

test('multiple online notebooks do not guess a context; explicit foreign document is rejected',async()=>{
  const f=fixture();for(const id of ['one','two'])f.service.views.set(id,{id,projectId,documentId:id==='one'?documentId:'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',online:true,lastSeen:Date.now()});
  const r=await f.run();assert.equal(r.context.documentId,null);assert.equal(r.context.reason,'multiple_online_notebooks');assert.equal(f.calls.filter(c=>c[0]==='read').length,0);
  await assert.rejects(f.run('sales',{documentId:'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'}),{code:'DOCUMENT_NOT_FOUND'});
});

test('a connection filter excludes unrelated Notebook outputs and all shared dataset/model candidates',async()=>{
  const f=fixture();f.outputs.push({producerBlockId:'csv',outputId:'out',name:'sales',columns:fields(['amount']),stale:false});
  const r=await f.run('sales',{documentId,connectionId:'con_own'});assert.ok(r.candidates.every(c=>['connection','table'].includes(c.kind)));
  assert.equal(f.calls.filter(c=>c[0]==='outputs.list'||c[0]==='datasets'||c[0]==='models').length,0);
  assert.ok(f.calls.filter(c=>c[0]==='schema').every(c=>c[2]==='con_own'));
});

test('metadata errors are bounded and sanitized; healthy sources remain searchable',async()=>{
  const f=fixture(),original=f.shared.getConnectionSchema;f.shared.getConnectionSchema=async(workspace,id)=>{if(id==='con_public')throw Object.assign(Error('token=DO_NOT_EXPOSE'),{code:'CONNECTION_FAILED'});return original(workspace,id);};
  const r=await f.run();assert.equal(r.candidates[0].name,'INVOICE');assert.equal(r.errors[0].code,'CONNECTION_FAILED');assert.doesNotMatch(JSON.stringify(r),/DO_NOT_EXPOSE/);
  f.catalogs.con_own.schemas[0].tables.unshift({name:'SALES_'+('x'.repeat(100000)),columns:[]});const bad=await f.run();assert.ok(bad.errors.some(e=>e.code==='INVALID_CATALOG_METADATA'));assert.ok(Buffer.byteLength(JSON.stringify(bad))<32000);
});

test('large valid field catalogs keep exact names and bounded payloads with explicit truncation',async()=>{
  const f=fixture();f.catalogs.con_own.schemas[0].tables=Array.from({length:25},(_,i)=>({name:`sales_${i}`,description:'x'.repeat(1000),columns:Array.from({length:120},(_,j)=>({name:`amount_${i}_${j}_${'a'.repeat(180)}`,type:'decimal',description:'y'.repeat(500)}))}));
  const r=await f.run('sales amount',{limit:20});assert.ok(Buffer.byteLength(JSON.stringify(r))<=32000);assert.equal(r.truncated,true);assert.ok(r.candidates.filter(c=>c.kind==='table').every(c=>c.fieldsTruncated&&c.fieldCount===120));assert.ok(r.candidates.some(c=>c.fields.some(field=>field.name.length>160)),'Do not truncate actual SQL identifiers');
});

test('catalog calls honor an overall deadline without querying data or hanging the tool',async()=>{
  const f=fixture();f.shared.getConnectionSchema=()=>new Promise(()=>{});const start=Date.now();
  const r=await discoverData(f.service,{projectId,query:'sales'},{discoveryDeadlineMs:30,discoveryCallTimeoutMs:10});
  assert.ok(Date.now()-start<300);assert.ok(r.errors.some(e=>e.code==='CATALOG_TIMEOUT'));
});

test('public service contract validates search bounds and recognizes last-month aliases',async()=>{
  const f=fixture();for(const args of [{query:''},{query:'x'.repeat(501)},{query:'sales',limit:0},{query:'sales',limit:21}])await assert.rejects(f.service.call('discover',{projectId,...args}));
  assert.ok(discoveryTerms('上个月订单').some(t=>t.key==='time'));assert.ok(discoveryTerms('上月销售').some(t=>t.key==='sales'));
});

test('last-month sales matches uppercase Snowflake compound columns with explicit time/amount evidence',async()=>{
  const f=fixture();f.catalogs.con_own.schemas[0].tables=[{name:'ORDERS',columns:fields(['O_ORDERKEY','O_ORDERDATE','O_TOTALPRICE'])}];f.catalogs.con_public.schemas=[];
  const r=await f.run('上个月销售额');assert.equal(r.status,'matches');assert.equal(r.candidates[0].name,'ORDERS');
  assert.ok(r.candidates[0].matchedOn.some(m=>m.term==='time'&&m.on==='field:O_ORDERDATE'));
  assert.ok(r.candidates[0].matchedOn.some(m=>m.term==='amount'&&m.on==='field:O_TOTALPRICE'));
});

test('mixed literal Chinese and known aliases retain both 编号 and 金额 when choosing current Notebook fields',async()=>{
  const f=fixture();f.document.blocks.push({id:'raw',language:'python'});
  f.outputs.push({producerBlockId:'raw',outputId:'raw-output',name:'df_raw',columns:fields(['编号','金额']),executedAt:'2026-10-12T00:00:00Z',stale:false,outputOwnershipHint:'explicit-python',completeness:'complete'});
  const terms=discoveryTerms('编号 金额');assert.deepEqual(new Set(terms.map(t=>t.key)),new Set(['编号','amount']));
  const r=await f.run('编号 金额',{documentId});assert.equal(r.status,'matches');assert.equal(r.candidates[0].name,'df_raw');
  assert.deepEqual(new Set(r.candidates[0].matchedOn.map(m=>m.on)),new Set(['field:编号','field:金额']));
  assert.ok(r.evidenceLimits.includes('primary_foreign_keys_and_join_cardinality_not_verified'));assert.ok(r.evidenceLimits.includes('metric_definition_and_currency_not_verified'));
});

test('unknown Chinese business subject is not discarded beside sales or generalized amount/date matches',async()=>{
  const f=fixture();const terms=discoveryTerms('机器人 销售');assert.ok(terms.some(t=>t.key==='机器人'&&t.literal));assert.ok(terms.some(t=>t.key==='sales'));
  assert.equal((await f.run('机器人 销售')).status,'ambiguous');
  assert.equal((await f.run('机器人 销售 金额 日期')).status,'ambiguous','Generic metadata matches do not establish an unknown business subject');
  assert.deepEqual(new Set(discoveryTerms('上个月销售额').map(t=>t.key)),new Set(['time','sales','amount']),'Known phrase spans must not produce duplicate literal requirements');
});

function builtinFixture(){
  const f=fixture();
  f.connections[projectId]=[{id:'builtin-postgres',workspaceId:projectId,name:'本地 PostgreSQL',provider:'postgresql',builtin:true}];
  f.connections.default=[];
  const columns=[{name:'InvoiceId',physicalName:'c1',type:'integer'},{name:'InvoiceDate',physicalName:'c2',type:'datetime'},{name:'Total',physicalName:'c3',type:'number'},{name:'BillingCountry',physicalName:'c4',type:'text'}];
  const dataset={id:'ds_public_invoice',workspaceId:'default',name:'Invoice',version:2,physicalSchema:'public',physicalTable:'ds_invoice_v2',columns,source:{kind:'sample'}};
  f.datasets.default.push({...dataset,currentVersion:2});
  f.catalogs['builtin-postgres']={connectionId:'builtin-postgres',database:'shared_data',refreshedAt:'2026-10-21T00:00:00Z',schemas:[{name:'public',tables:[{name:'Invoice',physicalName:'ds_invoice_v2',datasetId:dataset.id,workspaceId:'default',columns:fields(columns.map(c=>c.name))}]}]};
  const schemas=new Map([[dataset.id,dataset]]);
  f.shared.getSchema=async(id,version)=>{f.calls.push(['dataset-schema',id,version]);const value=schemas.get(id);if(!value)throw Object.assign(new Error('DO_NOT_EXPOSE'),{code:'DATASET_NOT_FOUND'});return value;};
  return {...f,dataset,schemas,tables:f.catalogs['builtin-postgres'].schemas[0].tables};
}

test('a new local workspace discovers physical tables from the real uncached registry path',async()=>{
  const f=builtinFixture(),queries=[];
  const repository=new ConnectionRepository({pool:{query:async sql=>{queries.push(sql);assert.match(sql,/^select metadata /i);return {rows:[]};}},health:async()=>({database:'shared_data'}),datasets:async workspace=>f.datasets[workspace]??[]});
  f.shared.getConnectionSchema=(workspace,id)=>repository.schema(workspace,id);
  const value=await f.run('销售金额',{connectionId:'builtin-postgres'});
  const table=value.candidates.find(v=>v.kind==='table');
  assert.equal(table.sqlRelation,'"public"."ds_invoice_v2"');assert.equal(table.reference.connectionId,'builtin-postgres');
  assert.ok(Number.isFinite(Date.parse(table.catalogCapturedAt)));assert.deepEqual(value.missingCatalogs,[]);assert.equal(value.readOnly,true);
  assert.ok(queries.length>0);assert.ok(f.calls.every(([method])=>['connections','schema','datasets','models','dataset-schema'].includes(method)));
});

test('registered builtin tables expose physical SQL identifiers and retain logical labels for discovery',async()=>{
  const f=builtinFixture(),r=await f.run('数据库销售金额');
  const candidate=r.candidates[0];
  assert.equal(candidate.kind,'table','database requests prefer the SQL access form');
  assert.deepEqual(candidate.reference,{workspaceId:projectId,connectionId:'builtin-postgres',database:'shared_data',schema:'public',table:'ds_invoice_v2'});
  assert.equal(candidate.sqlRelation,'"public"."ds_invoice_v2"','PostgreSQL uses the physical relation, without the virtual catalog database prefix');
  assert.deepEqual(candidate.datasetRef,{workspaceId:'default',datasetId:'ds_public_invoice',datasetVersion:2});
  assert.deepEqual(new Set(candidate.fields.map(c=>c.name)),new Set(['c1','c2','c3','c4']));
  assert.equal(candidate.fields.find(c=>c.name==='c3').logicalName,'Total');
  assert.ok(candidate.matchedOn.some(match=>match.term==='amount'&&match.on==='field-label:c3'));
  assert.equal(r.status,'matches','dataset and SQL access to one version are not two competing business sources');
  assert.ok(r.candidates.some(c=>c.kind==='dataset'),'file access remains available');
  const filtered=await f.run('销售金额',{connectionId:'builtin-postgres'});
  assert.ok(filtered.candidates.some(c=>c.kind==='table'));
  assert.ok(filtered.candidates.every(c=>['table','connection'].includes(c.kind)));
});

test('builtin table resolution preserves authorization, exclusions and stale-catalog failures',async()=>{
  const f=builtinFixture();
  f.tables[0].columns.push({name:'SecretSales',aiExcluded:true});
  f.dataset.columns.push({name:'SecretSales',physicalName:'c5',type:'text'});
  f.tables.push({name:'INTERNAL_SALES',columns:fields(['secret'])});
  for(const [id,patch] of [['foreign',{workspaceId:foreign}],['stale',{physicalTable:'changed_physical_table'}],['missing',null],['notebook',{source:{documentId}}]]){
    f.tables.push({name:`Sales ${id}`,datasetId:id,physicalName:`ds_${id}`,workspaceId:projectId,columns:fields(['Total'])});
    if(patch)f.schemas.set(id,{...f.dataset,id,workspaceId:projectId,physicalTable:`ds_${id}`,...patch});
  }
  const r=await f.run('销售金额');
  assert.ok(r.candidates.some(c=>c.kind==='table'&&c.reference.table==='ds_invoice_v2'));
  assert.doesNotMatch(JSON.stringify(r.candidates),/SecretSales|"c5"|INTERNAL_SALES|changed_physical_table|Sales foreign|Sales notebook|DO_NOT_EXPOSE/);
  assert.ok(r.errors.some(e=>e.code==='PROJECT_SCOPE'));
  assert.ok(r.errors.some(e=>e.code==='CATALOG_STALE'));
  assert.ok(r.errors.some(e=>e.code==='DATASET_NOT_FOUND'));
  assert.doesNotMatch(JSON.stringify(r.errors),/DO_NOT_EXPOSE/);
  assert.ok(!f.calls.some(call=>call[0]==='dataset-schema'&&call[1]===undefined),'unregistered internal tables are never resolved');
});

test('builtin physical schema discovery uses bounded parallel metadata reads',async()=>{
  const f=builtinFixture();f.tables.length=0;f.datasets.default.length=0;
  for(let i=0;i<17;i++){
    const id=`sales_${i}`;f.tables.push({name:id,datasetId:id,physicalName:`ds_${i}`,workspaceId:projectId,columns:fields(['Total'])});
    f.schemas.set(id,{...f.dataset,id,workspaceId:projectId,name:id,physicalTable:`ds_${i}`});
  }
  let active=0,peak=0;
  f.shared.getSchema=async id=>{active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,5));active--;return f.schemas.get(id);};
  const r=await f.run('销售金额',{connectionId:'builtin-postgres',limit:20});
  assert.equal(r.candidates.filter(c=>c.kind==='table').length,17);
  assert.ok(peak>1&&peak<=8,`metadata concurrency must be bounded, observed ${peak}`);
});

test('natural comparison requests match billing and music vocabulary without treating actions as business subjects',async()=>{
  const f=builtinFixture();
  f.tables[0].name='Chinook Invoice';
  f.datasets.default[0].name='Chinook Invoice';
  const query='用 Chinook 按账单国家和音乐类型比较销售额、销量。';
  const terms=discoveryTerms(query);
  assert.ok(terms.some(t=>t.key==='sales'&&t.queryTerms.includes('账单')));
  assert.ok(terms.some(t=>t.key==='genre'&&t.queryTerms.includes('音乐类型')));
  assert.ok(!terms.some(t=>t.literal),'Known business phrases and comparison actions do not become unknown subjects');
  const r=await f.run(query);
  assert.equal(r.status,'matches');
  assert.ok(r.candidates.some(c=>c.kind==='table'&&c.reference.table==='ds_invoice_v2'));
  assert.ok(r.candidates[0].matchedOn.some(match=>match.term==='geography'));
  assert.ok(r.evidenceLimits.includes('primary_foreign_keys_and_join_cardinality_not_verified'),'A term match cannot prove that the related music tables can be joined');
  assert.equal((await f.run('机器人账单金额')).status,'ambiguous','Unknown business subjects remain protected beside billing and amount aliases');
});

test('PostgreSQL relation names quote exact schema and table independently and never prepend database',async()=>{
  const f=fixture();f.connection.provider='postgresql';
  const catalog=f.catalogs.con_own,schema=catalog.schemas[0];
  catalog.database='actual_database';schema.name='Sales . "Area';
  schema.tables=[{name:'Invoice.Items"; SELECT 1; --',columns:fields(['TOTAL'])}];
  const r=await f.run('销售金额',{connectionId:'con_own'}),table=r.candidates.find(c=>c.kind==='table');
  assert.equal(table.sqlRelation,'"Sales . ""Area"."Invoice.Items""; SELECT 1; --"');
  assert.equal(table.reference.database,'actual_database','Keep catalog identity separate from SQL relation syntax');
  assert.ok(!table.sqlRelation.includes('actual_database')&&!table.sqlRelation.includes('BIZ'));
  assert.ok(r.evidenceLimits.includes('sqlRelation_is_a_catalog_relation_name_not_a_validated_full_query'));
  assert.ok(f.calls.every(([method])=>['connections','schema'].includes(method)),'Relation construction never probes or runs SQL');
});

test('Snowflake qualified relations use the returned catalog database with case and quoted segments intact',async()=>{
  const f=fixture(),catalog=f.catalogs.con_own,schema=catalog.schemas[0];
  catalog.database='Catalog."DB';schema.name='Sales . EU';schema.tables=[{name:'Invoice.Items',columns:fields(['TOTAL'])}];
  const r=await f.run('销售金额',{connectionId:'con_own'}),table=r.candidates.find(c=>c.kind==='table');
  assert.equal(table.sqlRelation,'"Catalog.""DB"."Sales . EU"."Invoice.Items"');
  assert.ok(!table.sqlRelation.includes('BIZ'),'Do not substitute connection config for actual catalog metadata');
  assert.deepEqual(table.reference,{workspaceId:projectId,connectionId:'con_own',database:'Catalog."DB',schema:'Sales . EU',table:'Invoice.Items'});
});

test('missing Snowflake database and unsupported providers do not invent an executable relation',async()=>{
  const f=fixture();delete f.catalogs.con_own.database;
  let r=await f.run('销售金额',{connectionId:'con_own'});
  assert.ok(r.candidates.some(c=>c.kind==='table'));
  assert.ok(r.candidates.every(c=>!Object.hasOwn(c,'sqlRelation')),'Missing Snowflake database cannot fall back to connection config');
  f.connection.provider='postgresql';r=await f.run('销售金额',{connectionId:'con_own'});
  assert.equal(r.candidates.find(c=>c.kind==='table').sqlRelation,'"PUBLIC"."INVOICE"','A PostgreSQL relation does not need a database prefix');
  for(const provider of ['mysql','sqlite','unknown']){
    f.connection.provider=provider;r=await f.run('销售金额',{connectionId:'con_own'});
    assert.ok(r.candidates.every(c=>!Object.hasOwn(c,'sqlRelation')),`${provider} is not a supported discovery SQL dialect`);
  }
});

test('relation hints remain limited to valid authorized tables, never datasets, models or Notebook outputs',async()=>{
  const f=builtinFixture();
  f.models.push({id:'mdl_sales',workspaceId:projectId,name:'Sales',version:1,dimensions:['country'],measures:[{name:'amount'}]});
  let r=await f.run('销售金额');
  assert.ok(r.candidates.some(c=>c.kind==='dataset'));
  assert.ok(r.candidates.some(c=>c.kind==='model'));
  assert.ok(r.candidates.filter(c=>c.kind!=='table').every(c=>!Object.hasOwn(c,'sqlRelation')));
  f.tables[0].aiExcluded=true;r=await f.run('销售金额');
  assert.ok(!r.candidates.some(c=>c.kind==='table'));
  assert.ok(r.candidates.every(c=>!Object.hasOwn(c,'sqlRelation')),'Excluding a table also excludes its SQL relation');
  const external=fixture();external.catalogs.con_own.schemas[0].name='PUBLIC\0INVALID';
  const invalid=await external.run('销售金额',{connectionId:'con_own'});
  assert.ok(invalid.candidates.every(c=>!Object.hasOwn(c,'sqlRelation')),'An invalid identifier must not be rendered as SQL');
});
