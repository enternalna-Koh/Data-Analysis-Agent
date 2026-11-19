import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveBinding} from '../briefer-integration/service/notebook-workflow.mjs';

const wire={projectId:'project',documentId:'document'};
const input={producerBlockId:'producer',outputName:'monthly_sales',binding:'upstream'};
function fixture(outputs){
  const reads=[];
  return {reads,adapter:{call:async(method,args)=>{
    if(method==='outputs.list')return {outputs};
    assert.equal(method,'outputs.read');reads.push(args.outputId);
    const output=outputs.find(output=>output.outputId===args.outputId);
    assert.ok(output);
    return {summary:{...output,completeness:'complete',rowCount:1,columns:[{key:'revenue',type:'number'}]},rows:[{revenue:output.revenue}]};
  }}};
}
const output=(outputId,stale,revenue,outputOwnershipHint='sql-result')=>({outputId,stale,revenue,outputOwnershipHint,producerBlockId:input.producerBlockId,name:input.outputName});

test('upstream GW binding skips historical versions and uses the current output',async()=>{
  const {adapter,reads}=fixture([output('old',true,100),output('latest',false,200)]);
  const result=await resolveBinding(adapter,wire,input);
  assert.deepEqual(reads,['latest']);assert.equal(result.rows[0].revenue,200);
});
test('upstream GW binding requires proven current output before reading or authoring a chart',async()=>{
  for(const stale of [true,undefined]){
    const {adapter,reads}=fixture([output('old',stale,100)]);
    await assert.rejects(resolveBinding(adapter,wire,input),{code:'OUTPUT_NOT_FOUND'});
    assert.deepEqual(reads,[]);
  }
});
test('pinned GW binding retains access to the explicitly selected historical result',async()=>{
  const {adapter,reads}=fixture([output('old',true,100,'unverified'),output('latest',false,200)]);
  const result=await resolveBinding(adapter,wire,{...input,binding:'pinned',pinnedOutputId:'old'});
  assert.deepEqual(reads,['old']);assert.equal(result.rows[0].revenue,100);
});
test('upstream binding requires confirmed output ownership, independently of freshness',async()=>{
  for(const hint of ['implicit-python','unverified',null]){
    const {adapter,reads}=fixture([output('unconfirmed',false,100,hint)]);
    await assert.rejects(resolveBinding(adapter,wire,input),{code:'UNVERIFIED_INPUT'});assert.deepEqual(reads,[]);
  }
  for(const hint of ['explicit-python','sql-result']){
    const {adapter,reads}=fixture([output('old-variable',false,100,'implicit-python'),output('owned',false,200,hint)]);
    assert.equal((await resolveBinding(adapter,wire,input)).rows[0].revenue,200);assert.deepEqual(reads,['owned']);
  }
});
