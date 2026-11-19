import test from 'node:test';
import assert from 'node:assert/strict';
import {projectNotebookRead,projectNotebookMutation} from '../briefer-integration/dsh-adapter/read-projection.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {validate} from '../briefer-integration/contracts/index.mjs';

const id=i=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const doc={documentId:id(1),revision:'a'.repeat(64),saveStatus:'saved',title:'Notebook',
  blocks:Array.from({length:85},(_,i)=>({id:id(i+2),title:'长单元格标题'.repeat(40),language:'python',source:`# cell ${i}\n`+'print("中文\\n🧪")\n'.repeat(3000)})),
  runs:Array.from({length:30},()=>({runId:id(300),status:'succeeded',sources:['huge source'.repeat(10000)],outputRefs:[{columns:['huge categories'.repeat(10000)]}]})),
  dataframes:Array.from({length:40},()=>({name:'table',columns:[{name:'id',categories:['large data'.repeat(10000)]}]}))};

test('large Notebook outline stays below host spill size and every block is discoverable',()=>{
  const found=[];let blockOffset=0;
  do{
    const value=projectNotebookRead(doc,{blockOffset,blockLimit:50});
    assert.ok(Buffer.byteLength(JSON.stringify(value))<=36000);
    assert.equal(value.revision,doc.revision);assert.equal(value.blockCount,85);
    assert.ok(value.blocks.every(block=>block.sourceTruncated&&block.nextSourceOffset===block.source.length));
    assert.ok(value.runs.every(run=>!run.sources&&!run.outputRefs));
    found.push(...value.blocks.map(block=>block.id));blockOffset=value.nextBlockOffset;
  }while(blockOffset!==null);
  assert.deepEqual(found,doc.blocks.map(block=>block.id));
});
test('selected Unicode source pages reconstruct the exact source, without mutating native reads',()=>{
  const original=doc.blocks[52].source;let sourceOffset=0,result='';
  do{
    const value=projectNotebookRead(doc,{blockId:doc.blocks[52].id,sourceOffset,sourceLimit:12000});
    assert.ok(Buffer.byteLength(JSON.stringify(value))<=36000);
    assert.equal(value.blocks.length,1);const page=value.blocks[0];
    assert.equal(page.sourceOffset,sourceOffset);result+=page.source;sourceOffset=page.nextSourceOffset;
  }while(sourceOffset!==null);
  assert.equal(result,original);assert.equal(doc.blocks[52].source,original);
  assert.equal(doc.runs[0].sources[0].length,110000);
});
test('GW configuration pages and Python named output metadata remain inspectable',()=>{
  const source={...doc,blocks:[{id:id(2),language:'gw',source:'',gw:{input:{outputName:'sales'},spec:{histories:['big'.repeat(10000)]}}},{id:id(3),language:'python',source:'sales = data',outputName:'sales'}]};
  const value=projectNotebookRead(source,{blockId:id(2)});
  assert.equal(value.blocks[0].sourceFormat,'gw-json');assert.equal(value.blocks[0].sourceLength,JSON.stringify(source.blocks[0].gw).length);
  assert.equal(projectNotebookRead(source,{blockId:id(3)}).blocks[0].outputName,'sales');
});

test('outline returns exact bounded metric input/display without claiming to include editable chart history',()=>{
  const gw={input:{producerBlockId:id(3),outputName:'totals',binding:'pinned',pinnedOutputId:id(4)},display:{kind:'metric',mode:'view',metric:{field:'sales',aggregation:'sum',decimals:2}},spec:{chartId:'saved',histories:['user-custom-history'],fields:[{fid:'sales'}]}};
  const source={...doc,blocks:[{id:id(2),language:'gw',gw}]},before=structuredClone(source),value=projectNotebookRead(source);
  const block=value.blocks[0];assert.deepEqual(block.gwSummary.input,gw.input);assert.deepEqual(block.gwSummary.display,gw.display);
  assert.equal(block.gwSummary.fullDesignIncluded,false);assert.equal(block.gwSummary.historyCount,1);assert.equal(block.gwSummary.chartId,'saved');
  assert.equal(block.gwSummary.spec,undefined);assert.equal(block.sourceTruncated,true);
  assert.match(block.gwSummary.note,/修改现有 GW.*完整 gw-json/);assert.deepEqual(source,before);
  const full=projectNotebookRead(source,{blockId:id(2)}).blocks[0];assert.equal(full.sourceTruncated,false);assert.deepEqual(JSON.parse(full.source),gw);
});

test('oversized GW display omits the whole summary rather than hiding user filters or settings',()=>{
  const source={...doc,blocks:[{id:id(2),language:'gw',gw:{input:{outputName:'sales'},display:{unknownUserSetting:'中文'.repeat(2000)},spec:{histories:['saved']}}}]};
  const value=projectNotebookRead(source),summary=value.blocks[0].gwSummary;
  assert.equal(summary.scope,'omitted-too-large');assert.equal(summary.input,undefined);assert.equal(summary.display,undefined);
  assert.equal(summary.fullDesignIncluded,false);assert.ok(Buffer.byteLength(JSON.stringify(value))<36000);
});
test('paging parameters reject impossible requests and unknown blocks',()=>{
  for(const args of [{sourceOffset:-1},{blockOffset:0.1},{sourceLimit:12001,blockId:id(2)},{blockLimit:0}])assert.throws(()=>validate('read',{documentId:id(1),...args}),{code:'INVALID_PAGE'});
  assert.throws(()=>validate('read',{documentId:id(1),sourceOffset:0}),{code:'BLOCK_REQUIRED'});
  assert.throws(()=>projectNotebookRead(doc,{blockId:id(999)}),{code:'BLOCK_NOT_FOUND'});
});
test('only the official read tool projects the full service document',async()=>{
  let raw;
  const tools=createBrieferTools({defineTool:spec=>spec,project:async()=>({id:'owned'}),service:{call:async()=>{raw=doc;return doc;}}});
  const result=await tools.find(tool=>tool.name==='briefer_read_document').execute({documentId:id(1),blockId:id(2)},{});
  assert.equal(raw,doc);assert.equal(raw.blocks.length,85);assert.equal(result.blocks.length,1);assert.equal(result.blockCount,85);
});
test('large mutation replies preserve run, block, revision and shared input receipts before the outline',async()=>{
  const full={...doc,blockId:doc.blocks.at(-1).id,runId:id(900),autoRun:true,execution:{runId:id(900),status:'queued',sources:['large'.repeat(100000)]},input:{datasetId:'ds_input',datasetVersion:2,dataframeName:'sales',source:'shared-data-platform'},datasetRef:{datasetId:'ds_materialized',datasetVersion:1,columns:['large'.repeat(100000)]},sourceOutput:{outputId:'fixed',producerBlockId:id(3),columns:['large'.repeat(100000)]}};
  const result=projectNotebookMutation(full),serialized=JSON.stringify(result);
  for(const key of ['documentId','blockId','runId','revision','autoRun','input'])assert.deepEqual(result[key],full[key]);
  assert.equal(result.execution.status,'queued');assert.equal(result.datasetRef.datasetId,'ds_materialized');assert.equal(result.sourceOutput.outputId,'fixed');
  assert.ok(serialized.indexOf('runId')<serialized.indexOf('blocks'));assert.ok(Buffer.byteLength(serialized)<36000);
  assert.equal(full.blocks.length,85);assert.ok(full.execution.sources);
  const tools=createBrieferTools({defineTool:spec=>spec,project:async()=>({id:'owned'}),service:{call:async()=>full}});
  const executed=await tools.find(tool=>tool.name==='briefer_write_block').execute({documentId:id(1),language:'python',source:'sales = data',outputName:'sales',expectedRevision:doc.revision,operationId:'single-submit'},{});
  assert.equal(executed.runId,full.runId);assert.equal(executed.blockId,full.blockId);
});
