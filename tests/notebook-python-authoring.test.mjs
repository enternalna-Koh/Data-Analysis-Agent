import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {validate} from '../briefer-integration/contracts/index.mjs';

const base={documentId:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',language:'python',source:'orders_clean = orders.drop_duplicates().copy()\ndisplay(orders_clean)',expectedRevision:'a'.repeat(64),operationId:'author-cleaning'};
function fixture(){
 const calls=[];
 const tool=createBrieferTools({service:{call:async(method,args)=>{calls.push({method,args});return {saved:true}}},project:async()=>({id:'p_1234567890abcdef12345678'}),defaultWorkspace:'test',defineTool:x=>x}).find(x=>x.name==='briefer_write_block');
 return {calls,write:args=>tool.execute(args,{agent:{session:{header:{cwd:'test'}}}})};
}
test('agent must choose the output when authoring cleaning or aggregation; missing binding never reaches execution',async()=>{
 const {calls,write}=fixture();
 await assert.rejects(write(base),{code:'PYTHON_OUTPUT_REQUIRED'});
 await assert.rejects(write({...base,blockId:'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'}),{code:'PYTHON_OUTPUT_REQUIRED'});
 assert.equal(calls.length,0);
 await write({...base,outputName:'orders_clean'});
 assert.equal(calls[0].args.outputName,'orders_clean');
 await write({...base,source:'monthly_sales = orders_clean.groupby("month").sum()\ndisplay(monthly_sales)\ndisplay(checks)',outputName:'monthly_sales'});
 assert.equal(calls[1].args.outputName,'monthly_sales','The last displayed diagnostic table must not override the author-selected business result');
});
test('agent may explicitly author text/image-only Python without capturing unrelated tables',async()=>{
 const {calls,write}=fixture();
 await write({...base,source:'print("Done")',outputName:''});
 assert.equal(calls[0].args.outputName,'');
});
test('empty output choice is restricted to Python writes; native editing still permits an unfinished unbound cell',()=>{
 assert.doesNotThrow(()=>validate('write',base));
 assert.doesNotThrow(()=>validate('write',{...base,outputName:''}));
 for(const args of [{...base,language:'sql',outputName:''},{...base,language:'markdown',outputName:''},{...base,outputName:'class'}])assert.throws(()=>validate('write',args),{code:'INVALID_OUTPUT_NAME'});
 assert.throws(()=>validate('import_shared_dataset',{...base,datasetId:'ds_test',datasetVersion:1,outputName:''}),{code:'INVALID_OUTPUT_NAME'});
});
test('SQL and Markdown authoring are unaffected by the Python output-choice guard',async()=>{
 const {calls,write}=fixture();
 await write({...base,language:'sql',source:'SELECT 1 AS count',isFileDataSource:true});
 await write({...base,language:'markdown',source:'Analysis'});
 assert.equal(calls.length,2);
});
