import test from 'node:test';
import assert from 'node:assert/strict';
import { DataRepository } from '../service/repository.mjs';
import { storageColumns } from '../service/columns.mjs';

function fixture() {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('from catalog.datasets d join catalog.dataset_versions')) return { rows: [{ id:'sales', version:2, columns:[{name:'region'},{name:'revenue'}], physicalSchema:'public', physicalTable:'sales' }] };
      return { rows:[{ region:'east', revenue:12 } ] };
    },
    async end() {},
  };
  return { repository:new DataRepository({pool}), calls };
}

test('query preserves the requested dataset version and validates paging and projections', async () => {
  const { repository, calls } = fixture();
  const result = await repository.query({datasetId:'sales',version:2,columns:['region'],limit:25,offset:50});
  assert.equal(result.datasetVersion,2);
  assert.equal(result.limit,25);
  assert.deepEqual(calls[1].params,[25,50]);
  await assert.rejects(repository.query({datasetId:'sales',limit:0}), {code:'INVALID_QUERY',status:400});
  await assert.rejects(repository.query({datasetId:'sales',offset:-1}), {code:'INVALID_QUERY',status:400});
  await assert.rejects(repository.query({datasetId:'sales',columns:'region'}), {code:'INVALID_QUERY',status:400});
  await assert.rejects(repository.query({datasetId:'sales',orderBy:{column:'region',direction:'sideways'}}), {code:'INVALID_QUERY',status:400});
});

test('query rejects unknown projection and non-positive schema version', async () => {
  const { repository } = fixture();
  await assert.rejects(repository.query({datasetId:'sales',columns:['secret']}), {code:'INVALID_COLUMN',status:400});
  await assert.rejects(repository.schema('sales',0), {code:'INVALID_VERSION',status:400});
});

test('query exposes canonical types and converts PostgreSQL numeric strings', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('from catalog.datasets d join catalog.dataset_versions')) return { rows: [{ id:'invoice', version:1, columns:[{name:'total',type:'numeric'}], physicalSchema:'public', physicalTable:'invoice' }] };
      return { rows:[{ total:'1.98' }] };
    },
    async end() {},
  };
  const result = await new DataRepository({pool}).query({datasetId:'invoice',columns:['total'],limit:1});
  assert.equal(result.columns[0].type,'number');
  assert.equal(result.rows[0].total,1.98);
});

test('storage maps punctuated, quoted and long Unicode names without renaming public fields', () => {
  const names=['DT（s）','3 班次','含"引号','中文'.repeat(40)];
  const columns=storageColumns(names.map(name=>({name,type:'text'})));
  assert.deepEqual(columns.map(c=>c.name),names);
  assert.deepEqual(columns.map(c=>c.physicalName),['c1','c2','c3','c4']);
  assert.throws(()=>storageColumns([{name:'x'},{name:'x'}]),{code:'INVALID_INGEST'});
  assert.throws(()=>storageColumns([{name:'a\0b'}]),{code:'INVALID_INGEST'});
});

test('changed snapshot content is rejected before writing to the database', async () => {
  let connected=false;
  const repository=new DataRepository({pool:{connect:async()=>{connected=true;}}});
  await assert.rejects(repository.ingestDataset({workspaceId:'p_test',name:'test',rows:[{x:'changed'}],columns:[{name:'x',type:'text'}],operationId:'op',source:{kind:'analysis-snapshot',contentSha256:'wrong'}}),{code:'CONTENT_HASH_MISMATCH'});
  assert.equal(connected,false);
});

test('mapped query returns original labels and dates and orders pagination deterministically', async () => {
  const calls=[];
  const columns=storageColumns([{name:'DT（s）',type:'number'},{name:'工作日',type:'date'}]);
  const pool={query:async(sql,params)=>{
    calls.push({sql,params});
    if(sql.includes('from catalog.datasets d join catalog.dataset_versions'))return{rows:[{id:'d',version:1,rowCount:'1644',columns,physicalSchema:'public',physicalTable:'d'}]};
    return{rows:[{c1:77.87,c2:'2026-08-25'}]};
  }};
  const repository=new DataRepository({pool});
  assert.equal((await repository.schema('d')).rowCount,1644);
  calls.length=0;
  const result=await repository.query({datasetId:'d',orderBy:{column:'DT（s）',direction:'desc'}});
  assert.deepEqual(result.rows,[{'DT（s）':77.87,'工作日':'2026-08-25'}]);
  assert.match(calls[1].sql,/select "c1", "c2".*order by "c1" desc, "_row_index"/);
  await repository.query({datasetId:'d'});
  assert.match(calls[3].sql,/order by "_row_index"/);
});

test('result registration cannot expose internal connection or system tables', async () => {
  let connected=false;
  const repository=new DataRepository({pool:{connect:async()=>{connected=true;throw new Error('must not start a write');}}});
  for (const physicalSchema of ['catalog','pg_catalog','information_schema','pg_toast','private']) {
    await assert.rejects(repository.registerResult({workspaceId:'test',datasetId:'probe',processingRunId:'probe',physicalSchema,physicalTable:'data_connections',columns:[{name:'encrypted_credentials'}]}), {code:'DATA_SOURCE_NOT_ALLOWED',status:403});
  }
  assert.equal(connected,false);
});

test('query rejects an older dataset mapping to internal tables before reading its rows', async () => {
  for (const physicalSchema of ['catalog','pg_catalog','information_schema']) {
    const calls=[];
    const repository=new DataRepository({pool:{query:async(sql)=>{calls.push(sql);return {rows:[{id:'legacy',version:1,physicalSchema,physicalTable:'data_connections',columns:[{name:'encrypted_credentials'}]}]};}}});
    await assert.rejects(repository.query({datasetId:'legacy'}), {code:'DATA_SOURCE_NOT_ALLOWED',status:403});
    assert.equal(calls.length,1);
    assert.match(calls[0],/from catalog.datasets d join catalog.dataset_versions/);
  }
});
