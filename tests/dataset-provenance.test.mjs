import test from 'node:test';
import assert from 'node:assert/strict';
import {connectionSnapshotProvenance} from '../data-platform/ui/dataset-provenance.mjs';

const snapshot={kind:'semantic-snapshot',connectionId:'con_snowflake',database:'SNOWFLAKE_SAMPLE_DATA',semanticRunId:'sem_orders',semanticProjectId:'smp_orders',queryJobId:'cq_snapshot',capturedAt:'2026-10-12T06:25:06.246Z',executedAt:'2026-10-12T06:25:06.246Z',partial:false,truncated:false,grain:['订单状态','客户细分'],sql:'SELECT status, SUM(amount) FROM orders GROUP BY status',validation:{passed:true,checksPassed:5,checksTotal:5,scope:'全量键/关联/聚合一致性检查',validatedAt:'2026-10-12T06:25:07.190Z',sourceRowCount:1500000,snapshotRowCount:15}};
test('semantic snapshot shows recorded origin and validation, never the local storage database or connector config',()=>{
  const view=connectionSnapshotProvenance({...snapshot,databaseName:'chinook',physicalSchema:'workspace_data'},[{id:'con_snowflake',name:'Snowflake 官方样例库',provider:'snowflake',config:{password:'do-not-render',account:'private-account'}}]);
  const rows=Object.fromEntries(view.rows);
  assert.equal(rows['来源连接'],'Snowflake 官方样例库');assert.equal(rows['连接 ID'],'con_snowflake');assert.equal(rows['来源数据库'],'SNOWFLAKE_SAMPLE_DATA');
  assert.equal(rows['语义任务 ID'],'sem_orders');assert.equal(rows['查询任务 ID'],'cq_snapshot');assert.equal(rows['来源 SQL'],snapshot.sql);assert.equal(rows['验证范围'],snapshot.validation.scope);
  assert.equal(rows['源事实记录数'],1500000);assert.equal(rows['验证快照行数'],15);assert.match(rows['采集时验证'],/5\/5/);assert.match(rows['快照采集时间'],/2026/);
  assert.match(rows['保存范围'],/完整结果/);assert.match(view.description,/固定聚合快照.*不是实时/);
  for(const hidden of ['chinook','workspace_data','do-not-render','private-account'])assert.ok(!JSON.stringify(view).includes(hidden),hidden);
});
test('missing completeness or validation is reported as unknown, while partial flags always take precedence',()=>{
  const minimal={kind:'semantic-snapshot',connectionId:'missing'};
  const rows=Object.fromEntries(connectionSnapshotProvenance(minimal).rows);
  assert.equal(rows['来源连接'],'未记录');assert.match(rows['保存范围'],/不能确定/);assert.equal(rows['采集时验证'],'未记录');assert.equal(rows['快照采集时间'],'未记录');
  for(const patch of [{partial:true},{truncated:true},{offset:10}])assert.match(Object.fromEntries(connectionSnapshotProvenance({...snapshot,...patch}).rows)['保存范围'],/部分结果/);
  assert.match(Object.fromEntries(connectionSnapshotProvenance({...snapshot,partial:undefined}).rows)['保存范围'],/不能确定/);
});
test('existing connection imports keep their real table and query provenance and unrelated sources use the existing view',()=>{
  const rows=Object.fromEntries(connectionSnapshotProvenance({kind:'connection-import',connectionName:'历史连接名称',connectionId:'con_one',queryJobId:'cq_one',executedAt:'2026-10-12T01:00:00Z',partial:false,truncated:false,offset:0,table:{database:'warehouse',schema:'public',name:'orders'},sql:'SELECT * FROM orders'}).rows);
  assert.equal(rows['来源连接'],'历史连接名称');assert.equal(rows['来源数据表'],'warehouse.public.orders');assert.equal(rows['查询任务 ID'],'cq_one');assert.match(rows['保存范围'],/完整结果/);
  assert.equal(connectionSnapshotProvenance({kind:'model-result'}),null);assert.equal(connectionSnapshotProvenance(undefined),null);
});
