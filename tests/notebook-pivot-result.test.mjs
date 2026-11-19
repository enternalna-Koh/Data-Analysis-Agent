import test from 'node:test'
import assert from 'node:assert/strict'
import {pivotResultSnapshot,nextPivotSort} from '../briefer-integration/native-ui/pivot-result.mjs'

test('pivot adapter preserves the native matrix, typed paths, row order and page',()=>{
  const result={page:2,pageSize:2,pageCount:3,pivotRows:['country','city'],pivotColumns:['year','quarter'],pivotMetrics:['sum(revenue)','count'],data:{index:[['CN','Shenzhen'],['CN','Huizhou']],columns:[['sum(revenue)',2025,'Q1'],['count',2025,'Q1'],['sum(revenue)',2026,'Q1']],data:[[12.5,2,99],[null,0,'9007199254740993']]}}
  const before=structuredClone(result),snapshot=pivotResultSnapshot(result)
  assert.deepEqual(snapshot.rows,[{row_0:'CN',row_1:'Shenzhen',value_0:12.5,value_1:2,value_2:99},{row_0:'CN',row_1:'Huizhou',value_0:null,value_1:0,value_2:'9007199254740993'}])
  assert.deepEqual(snapshot.columns.map(column=>column.label),['country','city','2025 / Q1 / sum(revenue)','2025 / Q1 / count','2026 / Q1 / sum(revenue)'])
  assert.equal(snapshot.offset,2);assert.deepEqual(result,before)
  const column=snapshot.columns[2],desc=nextPivotSort(column,null),asc=nextPivotSort(column,desc)
  assert.deepEqual(desc,{_tag:'column',metric:'sum(revenue)',columnValues:[2025,'Q1'],order:'desc'})
  assert.equal(asc.order,'asc');assert.equal(nextPivotSort(column,asc),null)
  assert.deepEqual(nextPivotSort(snapshot.columns[0],desc),{_tag:'row',row:'country',order:'desc'})
})

test('pivot adapter supports scalar indices and reports malformed matrices',()=>{
  const value={page:1,pageSize:50,pivotRows:['region'],pivotColumns:[],data:{index:['West'],columns:[['sum']],data:[[7]]}}
  assert.deepEqual(pivotResultSnapshot(value).rows,[{row_0:'West',value_0:7}])
  assert.throws(()=>pivotResultSnapshot({...value,data:{...value.data,data:[[7,8]]}}),/行列数量/)
})
