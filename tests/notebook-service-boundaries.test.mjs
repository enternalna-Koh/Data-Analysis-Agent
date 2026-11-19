import test from 'node:test';
import assert from 'node:assert/strict';
import {outputFields,checkOutputBinding,readCompleteOutput} from '../briefer-integration/service/notebook-workflow.mjs';
import {fieldsFromColumns} from '../briefer-integration/native-ui/gw-contract.mjs';

test('server and browser agree on exact numbers and all output field types',()=>{
  const columns=['int64','uint64','decimal','float64','Int32','number','bool','boolean','datetime','text'].map((type,i)=>({key:`field_${i}`,name:type,type}));
  assert.deepEqual(outputFields(columns),fieldsFromColumns(columns));
  assert.equal(outputFields(columns)[0].dataType,'text');
});
test('GW may query only its saved input and cannot materialize stale data',()=>{
  const summary={outputId:'out1',producerBlockId:'python1',name:'sales'};
  const binding={gw:{input:{binding:'upstream',producerBlockId:'python1',outputName:'sales'}},output:{outputId:'out1'}};
  checkOutputBinding(binding,summary);
  assert.throws(()=>checkOutputBinding(binding,{...summary,outputId:'other'}),{code:'INPUT_MISMATCH'});
  assert.throws(()=>checkOutputBinding(binding,{...summary,producerBlockId:'other'}),{code:'INPUT_MISMATCH'});
  assert.throws(()=>checkOutputBinding({...binding,stale:true},summary,{materialize:true}),{code:'STALE_INPUT'});
  checkOutputBinding({...binding,stale:true},summary);
  assert.throws(()=>checkOutputBinding({...binding,gw:{input:{...binding.gw.input,binding:'pinned',pinnedOutputId:'old'}}},summary),{code:'INPUT_MISMATCH'});
});
test('complete GW inputs require every page and reject truncated data',async()=>{
  const summary={outputId:'out1',columns:[],completeness:'complete',rowCount:501};
  const adapter={call:async(_method,args)=>({summary,rows:Array.from({length:args.offset===0?500:1},(_,i)=>({n:args.offset+i}))})};
  assert.equal((await readCompleteOutput(adapter,{})).rows[500].n,500);
  await assert.rejects(readCompleteOutput({call:async()=>({summary:{...summary,truncated:true},rows:[]})},{}),{code:'INCOMPLETE_RESULT'});
  await assert.rejects(readCompleteOutput({call:async()=>({summary,rows:[]})},{}),{code:'INCOMPLETE_RESULT'});
});
