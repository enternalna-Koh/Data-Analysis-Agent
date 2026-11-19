import test from 'node:test';
import assert from 'node:assert/strict';
import {compileSourceQuery} from '../models/source-query.mjs';
import {modelYaml,readModelYaml} from '../models/yaml.mjs';
const schema={physicalSchema:'public',physicalTable:'table"name',columns:[{name:'产线',physicalName:'c0'},{name:'amount',physicalName:'c1'}]};
test('source SQL supports projections, filters and grouping over a quoted fixed source',()=>{
  const sql=compileSourceQuery('select "产线", sum(amount) as total from source where amount > 3 group by "产线" order by total desc',schema);
  assert.match(sql,/"public"\."table""name"/);assert.match(sql,/"c0" as "产线"/);assert.match(sql,/GROUP BY/);
  assert.match(compileSourceQuery("select 'hello; DROP TABLE x' as note from source",schema),/hello; DROP TABLE x/);
});
test('source SQL rejects writes, external tables, nested queries, unsafe functions and casts',()=>{
  for(const query of ['delete from source','select * from source; drop table x','select * from catalog.models','select * from source join x on true','select (select name from catalog.models) from source','select pg_sleep(10) from source',"select pg_read_file('/etc/passwd') from source",'select amount::regclass from source','select * into temp x from source','with x as (delete from t returning *) select * from x','select * from source for update','select count(*) over() from source','select public.lower(amount) from source','select * from source, source b']){
    assert.throws(()=>compileSourceQuery(query,schema),undefined,query);
  }
});
test('SQL model YAML preserves source SQL and version without adding a table to the catalog',()=>{
  const model={name:'Query model',datasetId:'ds_test',datasetVersion:2,sourceSql:'SELECT * FROM source',dimensions:['amount'],measures:[{name:'记录数',aggregate:'count'}]};
  const read=readModelYaml(modelYaml(model));assert.equal(read.sourceSql,model.sourceSql);assert.equal(read.datasetVersion,2);
});
