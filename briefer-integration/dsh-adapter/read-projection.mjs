import {check} from '../contracts/index.mjs';

// Only the model-facing response is paged. Native reads retain their full data.
const MAX_BYTES=36000;
const short=(value,size=160)=>typeof value==='string'?value.slice(0,size):value;
const size=value=>Buffer.byteLength(JSON.stringify(value));
// DSH already supplies parameter schemas with each native tool definition.
// Keep the public service response intact; only omit that duplicate payload
// from the model-facing capability reply unless explicitly requested.
export function projectNotebookCapabilities(value,args={}){
  if(args.includeSchemas===true)return value;
  const {schemas,...summary}=value;
  return {...summary,schemaAccess:{included:false,available:Object.keys(schemas??{}),source:'native-tool-parameters',fullRequest:{includeSchemas:true},
    note:'原生工具参数已包含完整 schema。功能、限制、来源范围与工作流程均保留；确需 schemas 对象时调用 briefer_capabilities({includeSchemas:true})。'}};
}
function gwSummary(gw){
  const summary={...(gw.input!==undefined?{input:gw.input}:{}),...(gw.display!==undefined?{display:gw.display}:{}),chartId:gw.spec?.chartId??null,historyCount:gw.spec?.histories?.length??0,
    scope:'input-and-display-only',fullDesignIncluded:false,note:'这是完整 input/display，不包含图表 history。核对指标卡可直接使用；修改现有 GW 或检查图表筛选/编码先按 blockId 读取完整 gw-json。'};
  return size(summary)<=3000?summary:{scope:'omitted-too-large',fullDesignIncluded:false,note:'input/display 超出摘要预算，请按 blockId 读取完整 gw-json。'};
}
export function projectNotebookRead(document,args={},budget=MAX_BYTES){
  const all=document.blocks??[],selected=args.blockId?all.find(block=>block.id===args.blockId):null;
  check(!args.blockId||selected,'BLOCK_NOT_FOUND','当前笔记本找不到此单元格。',{},404);
  const offset=args.blockOffset??0,limit=args.blockLimit??20;
  const chosen=selected?[selected]:all.slice(offset,offset+limit);
  const sourceOffset=selected?(args.sourceOffset??0):0;
  const sourceLimit=selected?(args.sourceLimit??8000):160;
  const blocks=chosen.map(block=>{
    const source=block.gw!==undefined?JSON.stringify(block.gw):(block.source??'');
    const result={id:block.id,title:short(block.title),language:block.language,source:source.slice(sourceOffset,sourceOffset+sourceLimit),sourceOffset,sourceLength:source.length};
    for(const key of ['outputName','dataframeName','dataSourceId','isFileDataSource','presentation','visibility','presentationEvidence'])if(block[key]!==undefined)result[key]=block[key];
    if(block.gw!==undefined){result.sourceFormat='gw-json';result.gwSummary=gwSummary(block.gw);}
    return result;
  });
  const runs=(document.runs??[]).slice(0,8).map(run=>Object.fromEntries(['runId','blockId','status','startedAt','finishedAt','outputCount','omittedFrameCount'].filter(key=>run[key]!==undefined).map(key=>[key,run[key]])));
  const dataframes=(document.dataframes??[]).slice(0,30).map(frame=>({name:short(frame.name),blockId:frame.blockId,columnCount:frame.columns?.length??0}));
  const value={documentId:document.documentId,title:short(document.title),revision:document.revision,saveStatus:document.saveStatus,blocks,blockCount:all.length,blockOffset:selected?all.indexOf(selected):offset,runs,runCount:document.runs?.length??0,dataframes,dataframeCount:document.dataframes?.length??0,instructions:'源码为预览，修改原块须按 blockId 读全；sourceTruncated 时按 nextSourceOffset 续读。gwSummary 仅完整 input/display，不含 history，不能用它覆盖现有图表。目录下一页用 nextBlockOffset。已知 outputId 直接 read_output；只有缺少输出引用才 list_outputs。已有成功终态不再 get_result；仅缺错误或执行详情时读取原 runId。'};
  const mark=()=>{
    for(const block of blocks){block.sourceTruncated=block.sourceOffset+block.source.length<block.sourceLength;block.nextSourceOffset=block.sourceTruncated?block.sourceOffset+block.source.length:null;}
    value.nextBlockOffset=!selected&&offset+blocks.length<all.length?offset+blocks.length:null;
    value.omittedRunCount=value.runCount-runs.length;value.omittedDataframeCount=value.dataframeCount-dataframes.length;
  };
  mark();
  // Keep valid, self-describing JSON below the official host's spill threshold.
  while(size(value)>budget){
    const largest=blocks.reduce((a,b)=>b.source.length>(a?.source.length??-1)?b:a,null);
    if(largest?.source.length)largest.source=largest.source.slice(0,Math.floor(largest.source.length*0.7));
    else if(dataframes.length)dataframes.pop();else if(runs.length)runs.pop();else if(blocks.length>1)blocks.pop();else if(blocks[0]?.gwSummary)delete blocks[0].gwSummary;else break;
    mark();
  }
  return value;
}

export function projectNotebookMutation(value){
  if(!Array.isArray(value?.blocks))return value;
  const receipt={};
  // A long notebook must never hide the receipt needed to continue safely.
  for(const key of ['documentId','blockId','runId','revision','saveStatus','autoRun','outputName','datasetId','datasetVersion'])if(value[key]!==undefined)receipt[key]=value[key];
  if(value.execution){
    receipt.execution=Object.fromEntries(['runId','documentId','blockId','status','scope','sourceRevision','createdAt','startedAt','finishedAt','error','errorCode','outputCount','omittedFrameCount'].filter(key=>value.execution[key]!==undefined).map(key=>[key,value.execution[key]]));
    if(Array.isArray(value.execution.outputRefs))receipt.execution.outputRefs=value.execution.outputRefs.map(ref=>Object.fromEntries(['outputId','runId','producerBlockId','name','sourceRevision','rowCount','snapshotRowCount','completeness','truncated','duplicateColumns','outputOwnershipHint','stale'].filter(key=>ref[key]!==undefined).map(key=>[key,ref[key]])));
  }
  if(value.runObservation)receipt.runObservation=value.runObservation;
  if(value.outputPreview)receipt.outputPreview=value.outputPreview;
  if(value.boundOutput)receipt.boundOutput=Object.fromEntries(['outputId','runId','producerBlockId','name','sourceRevision','rowCount','snapshotRowCount','completeness','truncated','duplicateColumns','outputOwnershipHint','stale'].filter(key=>value.boundOutput[key]!==undefined).map(key=>[key,value.boundOutput[key]]));
  if(value.notePosition)receipt.notePosition={afterBlockId:value.notePosition.afterBlockId,moved:value.notePosition.moved};
  if(value.input)receipt.input=value.input;
  if(value.datasetRef)receipt.datasetRef=Object.fromEntries(['id','version','datasetId','datasetVersion','workspaceId','rowCount'].filter(key=>value.datasetRef[key]!==undefined).map(key=>[key,value.datasetRef[key]]));
  if(value.sourceOutput)receipt.sourceOutput=Object.fromEntries(['outputId','runId','producerBlockId','name','sourceRevision','rowCount','completeness','stale'].filter(key=>value.sourceOutput[key]!==undefined).map(key=>[key,value.sourceOutput[key]]));
  const projected=projectNotebookRead(value,value.blockId?{blockId:value.blockId,sourceLimit:800}:{blockLimit:10},Math.max(1500,MAX_BYTES-size(receipt)-100));
  return {...receipt,...projected};
}
