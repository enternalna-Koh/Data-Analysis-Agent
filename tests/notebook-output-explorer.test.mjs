import test from 'node:test';
import assert from 'node:assert/strict';
import {explorerOutputs,explorerFilter,pageWindow,nextColumnSort,recordText} from '../briefer-integration/native-ui/output-explorer-model.mjs';

test('inline browser resolves only exact explicit outputs owned by this code cell',()=>{
  const attrs={id:'cell',notebookOutputs:[{outputId:'selected'},{outputId:'implicit'},{outputId:'wrong-cell'}]};
  const own={outputId:'selected',producerBlockId:'cell',outputOwnershipHint:'explicit-python',rowCount:237};
  const outputs=[own,{...own,outputId:'implicit',outputOwnershipHint:'implicit'},{...own,outputId:'wrong-cell',producerBlockId:'other'},{...own,outputId:'not-selected'}];
  assert.deepEqual(explorerOutputs(attrs,{loaded:true,outputs}),[own]);
  assert.deepEqual(explorerOutputs(attrs,{loaded:false,outputs}),[]);
  assert.deepEqual(explorerOutputs(attrs,{loaded:true,outputs,error:'offline'}),[]);
  assert.deepEqual(explorerOutputs({...attrs,notebookOutputs:[]},{loaded:true,outputs}),[]);
});

test('page boundaries expose the 51st row and the actual last 37 of 237 rows',()=>{
  assert.deepEqual(pageWindow(237,1,50),{pages:5,page:1,offset:50,first:51,last:100});
  assert.deepEqual(pageWindow(237,4,50),{pages:5,page:4,offset:200,first:201,last:237});
  assert.deepEqual(pageWindow(22,4,50),{pages:1,page:0,offset:0,first:1,last:22});
  assert.deepEqual(pageWindow(0,1,50),{pages:1,page:0,offset:0,first:0,last:0});
});

test('field filter preserves textual IDs and rejects approximate numerical input',()=>{
  assert.deepEqual(explorerFilter({key:'id',type:'string'},'eq','00123'),{field:'id',op:'eq',value:'00123'});
  assert.deepEqual(explorerFilter({key:'n',type:'number'},'gte','12.50'),{field:'n',op:'gte',value:12.5});
  assert.equal(explorerFilter({key:'n',type:'number'},'eq','1e-3').value,.001);
  for(const value of ['','Infinity','NaN','1.0000000000000001','1e-324','9007199254740993'])assert.throws(()=>explorerFilter({key:'n',type:'number'},'eq',value));
  assert.deepEqual(explorerFilter({key:'flag',type:'boolean'},'eq','false'),{field:'flag',op:'eq',value:false});
  assert.throws(()=>explorerFilter({key:'flag',type:'boolean'},'eq','no'));
  assert.deepEqual(explorerFilter({key:'value',type:'number'},'isNull','unused'),{field:'value',op:'isNull'});
});

test('header sorting cycles without changing source records and details retain literal values',()=>{
  const asc=nextColumnSort([],'amount'),desc=nextColumnSort(asc,'amount');
  assert.deepEqual(asc,[{field:'amount',direction:'asc'}]);
  assert.deepEqual(desc,[{field:'amount',direction:'desc'}]);
  assert.deepEqual(nextColumnSort(desc,'amount'),[]);
  assert.equal(recordText(null),'NULL');
  assert.equal(recordText('000013'),'000013');
  assert.equal(recordText('<script>'),'<'+'script>');
});
