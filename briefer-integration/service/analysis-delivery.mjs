import {check} from '../contracts/index.mjs';
import {inferSharedDatasetOutput} from '../../integrations/briefer-extensions/python-output-contract.js';
import {isSourcePreview} from './semantic-handoff.mjs';
import {requestDigest} from './semantic-requests.mjs';

const deliveryScope=request=>requestDigest({sourceBlockId:request.sourceBlockId,sourceOutputId:request.sourceOutputId,source:request.source,models:request.models,modelRef:request.modelRef,runId:request.runId,analysisRound:request.analysisRound??1});
const sameModel=(a,b)=>a?.modelId===b?.modelId&&a?.modelVersion===b?.modelVersion;
const modelReference=model=>({modelId:model.modelId,modelVersion:model.modelVersion});
const isProcessTable=block=>['sql','python'].includes(block.language)&&(block.presentation?.role==='result'||block.visibility?.resultHidden===false);
const processSourceDigest=block=>requestDigest({language:block.language,source:block.source,outputName:block.outputName,dataSourceId:block.dataSourceId});

// Only explicitly recorded artifacts from a previously verified, different
// model are historical. Arbitrary text before a model is still checked.
async function historicalArtifacts({requests,request,blocks,outputs,modelInputs,modelImports,model,bindingFor}){
  const excluded=new Set(),firstCurrent=Math.min(...modelInputs.map(id=>blocks.findIndex(b=>b.id===id)));
  if(!model||!Number.isFinite(firstCurrent)||firstCurrent<0)return excluded;
  const index=id=>blocks.findIndex(b=>b.id===id);
  for(const previous of requests){
    if(previous.requestId===request.requestId)continue;
    for(const receipt of [previous.delivery,previous.previousDelivery]){
      const priorModel=receipt?.modelRef??previous.modelRef??(previous.models?.length===1?previous.models[0]:null);
      if(!receipt?.passed||receipt.documentId!==request.documentId||!priorModel||sameModel(priorModel,model))continue;
      const priorInputs=(receipt.modelInputs??[]).filter(id=>sameModel(modelImports.get(id),priorModel)&&index(id)>=0&&index(id)<firstCurrent);
      if(!priorInputs.length)continue;
      const startsAt=Math.min(...priorInputs.map(index));
      for(const id of [...(receipt.summaryBlockIds??[]),...(receipt.chartBlockIds??[]),...(receipt.metricBlockIds??[]),...(receipt.processBlockIds??[])]){
        const position=index(id),block=blocks[position];
        if(position<startsAt||position>=firstCurrent||position===startsAt&&!isProcessTable(block))continue;
        if(block.language==='markdown'){
          const evidence=block.presentation?.evidenceOutputIds;
          if(evidence?.length&&evidence.every(ref=>{const output=outputs.find(o=>o.outputId===ref),producer=index(output?.producerBlockId);return producer>=startsAt&&producer<firstCurrent;}))excluded.add(id);
        }else if(block.language==='gw'){
          const binding=await bindingFor(id),producer=index(binding?.output?.producerBlockId),configured=index(binding?.gw?.input?.producerBlockId);
          if(producer>=startsAt&&producer<firstCurrent&&configured>=startsAt&&configured<firstCurrent)excluded.add(id);
        }else if(isProcessTable(block)){
          const evidence=receipt.processEvidence?.find(item=>item.blockId===id);
          if(evidence?.sourceDigest===processSourceDigest(block)&&outputs.some(output=>output.outputId===evidence.outputId&&output.producerBlockId===id))excluded.add(id);
        }
      }
    }
  }
  return excluded;
}

/** Verify actual persisted artifacts. This checks delivery, not the meaning of every sentence. */
export async function verifyAnalysis(service,args,options={}){
  check(service.semanticRequests&&args.sessionId,'SEMANTIC_SESSION_REQUIRED','请在当前分析会话核验交付。',{},403);
  const requests=service.semanticRequests.list(args.projectId,args.sessionId,args.documentId);
  const request=args.requestId?requests.find(r=>r.requestId===args.requestId):requests.at(-1);
  check(request,'SEMANTIC_REQUEST_NOT_FOUND','此 Notebook 尚无数据库到语义模型的交接记录。',{},404);
  const [document,catalog]=await Promise.all([
    service.adapter.call('read',{projectId:args.projectId,documentId:args.documentId},options),
    service.adapter.call('outputs.list',{projectId:args.projectId,documentId:args.documentId},options)
  ]);
  const issues=[],all=document.blocks??[],sourceIndex=all.findIndex(b=>b.id===request.sourceBlockId);
  const add=(code,message,blockId)=>issues.push({code,message,...(blockId?{blockId}:{})});
  if(sourceIndex<0)add('SOURCE_REMOVED','源表展示块已删除。');
  const blocks=sourceIndex>=0?all.slice(sourceIndex):[],outputs=catalog.outputs??[];
  const valid=o=>o?.stale===false&&o.completeness==='complete'&&!o.truncated&&!o.duplicateColumns&&['explicit-python','sql-result'].includes(o.outputOwnershipHint);
  const currentOutput=id=>outputs.find(o=>o.producerBlockId===id&&valid(o));
  if(sourceIndex>=0&&!currentOutput(request.sourceBlockId))add('SOURCE_NOT_READY','源表展示需要有效实际输出。',request.sourceBlockId);
  if(sourceIndex>=0&&request.source.kind==='connection'){
    const block=all[sourceIndex];
    if(block.language!=='sql'||block.dataSourceId!==`platform:${args.projectId}:${request.source.connectionId}`||!isSourcePreview(block.source,request.source))add('SOURCE_CHANGED','源表展示已不再对应此次选定的数据表。',block.id);
  }
  if(sourceIndex>=0&&request.source.kind==='dataset'){
    const block=all[sourceIndex],match=block.source?.match(/^# Shared dataset (ds_[A-Za-z0-9_-]+) v([1-9][0-9]*)/);
    if(block.language!=='python'||!inferSharedDatasetOutput(block.source)||match?.[1]!==request.source.datasetId||Number(match?.[2])!==request.source.datasetVersion)add('SOURCE_CHANGED','源表必须仍为选定数据集的固定版本导入。',block.id);
  }
  const allowedModels=request.models??[],candidates=request.modelRef?allowedModels.filter(candidate=>sameModel(candidate,request.modelRef)):allowedModels,modelInputs=[],modelImports=new Map();
  const model=args.modelRef?candidates.find(candidate=>sameModel(candidate,args.modelRef)):candidates.length===1?candidates[0]:null;
  if(!candidates.length)add('MODEL_REQUIRED','尚未绑定真实的语义模型版本。');
  else if(args.modelRef&&!model)add('MODEL_SELECTION_MISMATCH','所选模型及固定版本不属于本次交接，不能用另一模型的历史结果替代。');
  else if(!model)add('MODEL_SELECTION_REQUIRED','本次有多个同源候选；请明确传入已核对口径并实际使用的 modelRef，再核验。');
  for(const block of blocks){
    if(block.language!=='python'||!inferSharedDatasetOutput(block.source))continue;
    const match=block.source.match(/^# Shared dataset (ds_[A-Za-z0-9_-]+) v([1-9][0-9]*)/);
    if(!match)continue;
    const schema=await service.shared.getSchema(match[1],Number(match[2]));
    if(schema.source?.kind==='model-result'){
      const imported={modelId:schema.source.modelId,modelVersion:schema.source.modelVersion};modelImports.set(block.id,imported);
      if(model&&sameModel(model,imported)&&currentOutput(block.id))modelInputs.push(block.id);
    }
  }
  if(!modelInputs.length)add('MODEL_INPUT_REQUIRED','需先读取模型并导入其固定版本，等待实际输出后继续分析。');
  const bindings=new Map();
  const bindingFor=id=>{if(!bindings.has(id))bindings.set(id,service.adapter.call('gw.binding',{projectId:args.projectId,documentId:args.documentId,blockId:id},options));return bindings.get(id);};
  const historicalExcluded=await historicalArtifacts({requests,request,blocks,outputs,modelInputs,modelImports,model,bindingFor});
  const checkedBlocks=blocks.filter(b=>!historicalExcluded.has(b.id));
  const summaries=checkedBlocks.filter(b=>b.language==='markdown'&&b.presentation?.role==='result');
  const processTables=checkedBlocks.filter(isProcessTable);
  if(!summaries.length)add('SUMMARY_REQUIRED','计算完成后需要简短的文字结论。');
  for(const block of checkedBlocks){
    if(block.language==='markdown'&&!['result','caveat'].includes(block.presentation?.role))add('INTERMEDIATE_NARRATIVE','中间步骤仅保留代码和表格，移除过程文字分析。',block.id);
  }
  for(const block of processTables){
    if(!currentOutput(block.id))add('PROCESS_NOT_READY','可见过程表必须有自身成功、完整且未过期的固定输出。',block.id);
    if(!summaries.some(summary=>blocks.indexOf(summary)>blocks.indexOf(block)))add('PROCESS_AFTER_SUMMARY','原表和必要计算表须放在本轮简短结论之前；最终结果仍使用 GW。',block.id);
  }
  for(const block of summaries){
    if(!block.source.trim())add('SUMMARY_REQUIRED','计算完成后需要有内容的简短文字结论。',block.id);
    if(block.source.length>600)add('SUMMARY_TOO_LONG','将文字结论缩短到 600 字符内。',block.id);
    if(!block.presentation.evidenceOutputIds?.length||!block.presentation.evidenceOutputIds.every(id=>outputs.some(o=>o.outputId===id&&valid(o)&&blocks.findIndex(b=>b.id===o.producerBlockId)<blocks.indexOf(block)&&modelInputs.some(input=>blocks.findIndex(b=>b.id===input)<=blocks.findIndex(b=>b.id===o.producerBlockId)))))add('SUMMARY_EVIDENCE','结论必须引用其前已展示的模型输入或后续计算的完整有效输出，不能用源表预览替代。',block.id);
    if(modelInputs.length&&!modelInputs.some(id=>blocks.findIndex(b=>b.id===id)<blocks.indexOf(block)))add('SUMMARY_BEFORE_MODEL','先使用语义模型计算，再呈现文字结论。',block.id);
  }
  const results=checkedBlocks.filter(b=>b.language==='gw'&&b.presentation?.role==='result'),metrics=results.filter(b=>b.gw?.display?.kind==='metric'),charts=results.filter(b=>b.gw?.display?.kind!=='metric');
  for(const summary of summaries){
    if(!results.some(result=>blocks.indexOf(result)>blocks.indexOf(summary)))add('SUMMARY_WITHOUT_RESULTS','将本次简短结论放在对应 GW 结果之前；不能把旧结果后的新结论视为顺序已完成。',summary.id);
  }
  // Several scalar questions may coexist in the same notebook. Each card must
  // still have a genuine complete single-row output and pass every check below.
  let scalarMetricResults=metrics.length>0&&metrics.length===results.length;
  if(!metrics.length)add('METRIC_REQUIRED','最终结果需要至少一张有实际数据的指标卡。');
  for(const block of results){
    const binding=await bindingFor(block.id);
    const output=outputs.find(o=>o.outputId===binding.output?.outputId),input=binding.gw?.input;
    const producerIndex=blocks.findIndex(b=>b.id===output?.producerBlockId);
    if(summaries.length&&!summaries.some(s=>blocks.indexOf(s)>producerIndex&&blocks.indexOf(s)<blocks.indexOf(block)))add('RESULT_ORDER','先完成该图表的数据计算，再放本次简短结论，最后展示 GW；前一轮结论不能替代本轮结论。',block.id);
    const ready=binding.output&&binding.stale===false&&binding.output.stale===false&&!binding.output.truncated&&binding.output.completeness==='complete'&&valid(output)&&binding.output.producerBlockId===output.producerBlockId&&input&&input.producerBlockId===output.producerBlockId&&input.outputName===output.name&&(input.binding!=='pinned'||input.pinnedOutputId===output.outputId)&&modelInputs.some(id=>blocks.findIndex(b=>b.id===id)<=blocks.findIndex(b=>b.id===output.producerBlockId));
    if(!ready)add('GW_NOT_READY','GW 必须实际运行并绑定语义模型输入之后的完整、有效固定输出。',block.id);
    if(!ready||output.rowCount!==1)scalarMetricResults=false;
  }
  if(!charts.length&&!scalarMetricResults)add('GW_RESULT_REQUIRED','最后需要 GW 结论表或图表；单行聚合问题可以只用已运行的 GW 指标卡。');
  const current=await service.adapter.call('read',{projectId:args.projectId,documentId:args.documentId},options);
  if(current.revision!==document.revision)add('DOCUMENT_CHANGED','核验期间 Notebook 有更改，请重新核验。');
  const passed=issues.length===0,checkedAt=new Date().toISOString();
  const value={passed,requestId:request.requestId,documentId:args.documentId,revision:document.revision,checkedAt,issues,...(model?{modelRef:modelReference(model)}:{}),modelInputs,processBlockIds:processTables.map(b=>b.id),processEvidence:processTables.map(block=>({blockId:block.id,sourceDigest:processSourceDigest(block),outputId:currentOutput(block.id)?.outputId??null})),summaryBlockIds:summaries.map(b=>b.id),chartBlockIds:charts.map(b=>b.id),metricBlockIds:metrics.map(b=>b.id),scope:{kind:'selected-model-analysis',historicalExcludedBlockIds:[...historicalExcluded]},elapsedMs:Date.now()-Date.parse(request.analysisStartedAt??request.createdAt),performance:service.performanceFor?.(args.projectId,args.sessionId)??null,guarantee:'本次所选模型的结构顺序、固定版本、实际输出与 GW 绑定已核验；列出的历史结果保留，不代表本次重新核验了它们。业务解释仍需与原始需求和独立参考数据核对。'};
  await service.semanticRequests.exclusive(`${args.projectId}:${args.sessionId}`,async()=>{
    const row=service.semanticRequests.get(args.projectId,args.sessionId,request.requestId);
    check(deliveryScope(row)===deliveryScope(request),'ANALYSIS_CHANGED','核验期间分析来源、模型或轮次有变化，请读取当前交接后重新核验。',{},409);
    row.delivery=value;row.timings.deliveryElapsedMs=value.elapsedMs;await service.semanticRequests.save(row);
  });
  return value;
}
