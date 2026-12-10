import { parentPort, workerData } from 'node:worker_threads';
import { AnalysisError } from '../../../analysis-contracts/index.mjs';
import { analyzeSemrush, profileSemrush } from './index.mjs';

const {method,sources,args}=workerData;
try {
  if (method==='semrush.profile') parentPort.postMessage({ok:true,value:profileSemrush(sources.current,args)});
  else {
    const result = analyzeSemrush(sources,args);
    const {samples:_,...profile}=result.profile;
    const {effectiveWeights,degradedFactors,boundaries,warnings}=result;
    const summary={profile,effectiveWeights,degradedFactors,boundaries,warnings,keywordCount:result.rows.length,clusterCount:result.clusters.length,
      topClusters:result.clusters.filter(row=>!row.bucket).slice(0,10),
      topKeywords:result.rows.slice(0,15).map(({keyword_raw,cluster_label,opportunity_score,recommended_channel})=>({keyword:keyword_raw,cluster_label,opportunity_score,recommended_channel})),
      snapshot:result.snapshot?Object.fromEntries(['newKeywords','droppedKeywords','volumeSurges','kdSpikes','cpcSpikes','clusterShifts'].map(key=>[key,result.snapshot[key].slice(0,5)])):null,
    };
    let bytes;
    if (method==='semrush.export') {
      const {exportSemrushWorkbook}=await import('./workbook-export.mjs');
      bytes=await exportSemrushWorkbook(result,args);
    } else bytes=Buffer.from(JSON.stringify({format:1,...summary,clusters:result.clusters,gapProfile:result.gapProfile?.source??null,baselineProfile:result.baselineProfile?.source??null}));
    parentPort.postMessage({ok:true,value:{summary,bytes}});
  }
} catch (error) {
  const safe = error instanceof AnalysisError ? {code:error.code,message:error.message,details:error.details,status:error.status}
    : {code:'SEMRUSH_PROCESSING_FAILED',message:'Semrush 文件处理失败，未写入分析结果。',details:{},status:500};
  parentPort.postMessage({ok:false,error:safe});
}
