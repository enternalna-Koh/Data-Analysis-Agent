import { check } from '../../../analysis-contracts/index.mjs';
import { defaultSemrushWeights } from '../../../analysis-contracts/semrush-trade.mjs';
import { compareText } from './normalizer.mjs';
import { b2bFor } from './clustering.mjs';

const clamp = v=>Math.max(0,Math.min(1,v));
const round = v=>Math.round(v*100)/100;
const intentValues = {T:1,C:0.85,N:0.25,I:0.20};
export const SEMRUSH_NOTICE = '机会分是当前样本的搜索线索，不是销量、利润或投放回报。词量合计也不是去重后的市场需求；候选品需用询盘、转化和履约成本验证。';
const factorNames = Object.keys(defaultSemrushWeights);
export const byScore = (a,b)=>(b.opportunity_score??-1)-(a.opportunity_score??-1)||(b.volume??-1)-(a.volume??-1)||compareText(a.keyword_norm,b.keyword_norm);
function percentile(values) {
  // log1p preserves ranks; midpoint ties avoid arbitrary ordering among equal values.
  const list=values.filter(v=>v!==null).map(v=>[v,Math.log1p(v)]).sort((a,b)=>a[1]-b[1]||a[0]-b[0]);
  const ranks = new Map();
  for (let a=0;a<list.length;) {
    let b=a+1;
    while (b<list.length&&list[a][1]===list[b][1]) b++;
    const rank=list.length===1?0.5:(a+b-1)/(2*(list.length-1));
    for (let j=a;j<b;j++) ranks.set(list[j][0],rank);
    a=b;
  }
  return ranks;
}
function gapFactor(row,own) {
  if (!row?.ranks||!own||!Object.hasOwn(row.ranks,own)||row.ranks[own]===undefined) return null;
  const rank=row.ranks[own];
  const competitor=Object.entries(row.ranks).reduce((best,[domain,position])=>domain!==own&&position?Math.min(best,position):best,Infinity);
  if (rank!==null&&rank<=3) return 0.1;
  if (competitor===Infinity) return null;
  if (competitor<=10&&(rank===null||rank>20)) return 0.85+0.15*(10-competitor)/9;
  return competitor<=10?0.45:0.25;
}
function channel(row,base){
  if (base===null) return '内容种草';
  if (base<=0.25) return row.intent.includes('N')?'排除/否词':'内容种草';
  if (row.kd!==null&&row.kd<=45) return 'SEO 落地页';
  if (base>=0.60&&!row.is_seasonal_spike) return 'Ads 精准测试';
  return '内容种草';
}
export function scoreKeywords(rows,{currency,weights=defaultSemrushWeights,gap,ownDomain}={}) {
  const volumeRank=percentile(rows.map(r=>r.volume));
  const cpcRank=currency?percentile(rows.map(r=>r.cpc)):new Map();
  const measured = new Set(); let hasRankedCpc=false;
  const factors = rows.map(row=>{
    const b2b = b2bFor(row.keyword_norm);
    const base = row.intent.length?clamp(Math.max(...row.intent.map(tag=>intentValues[tag]))+(b2b?0.10:0)+(row.intent.length>1?0.05:0)):b2b?0.60:null;
    const cpc = cpcRank.get(row.cpc);
    if (base!==null&&cpc!==undefined) hasRankedCpc=true;
    const average = row.trend?.reduce((sum,v)=>sum+v,0)/12;
    const momentum = !average?null:row.is_seasonal_spike?0.5
      :clamp(0.5+(row.trend_slope/average*6+(row.trend_momentum??0))/4);
    const result = {
      demand:volumeRank.get(row.volume)??null,intent:base===null?null:cpc===undefined?base:0.6*base+0.4*cpc,
      ease:row.kd===null?null:clamp(1-row.kd/100),momentum,
      gap:gapFactor(gap?gap.get(row.keyword_norm):row,ownDomain),
    };
    for (const key of factorNames) if (result[key]!==null) measured.add(key);
    return {row,result,base};
  });
  const retained = factorNames.reduce((total,key)=>total+(measured.has(key)?weights[key]??0:0),0);
  check(retained>0,'INVALID_WEIGHTS','有效行没有匹配到所选正权重因子；请检查数据或调整权重。');
  const effectiveWeights=Object.fromEntries(factorNames.map(key=>[key,measured.has(key)?(weights[key]??0)/retained:0]));
  const degradedFactors=factorNames.filter(key=>!measured.has(key));
  if (!hasRankedCpc) degradedFactors.push('intent.cpc');
  return {effectiveWeights,degradedFactors,rows:factors.map(({row,result,base})=>{
    let sum=0,denominator=0;
    for (const key of factorNames) if (result[key]!==null) {
      sum+=effectiveWeights[key]*result[key];denominator+=effectiveWeights[key];
    }
    return {...row,factors:result,missing_factors:factorNames.filter(key=>result[key]===null),
      partial_score:denominator<1-1e-9||(base!==null&&!cpcRank.has(row.cpc)),
      opportunity_score:denominator?round(100*clamp(sum/denominator)):null,recommended_channel:channel(row,base)};
  })};
}
const median = values=>{
  const sorted=values.filter(v=>v!==null).sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
  return sorted.length?(sorted[mid]+sorted[Math.floor((sorted.length-1)/2)])/2:null;
};
const aggregate = (rows,key,weighted=false)=>{
  let value=0,denominator=0;
  for (const row of rows) if (row[key]!==null) {
    const weight=weighted?row.volume??0:1;
    value+=weight*row[key];denominator+=weight;
  }
  return denominator?value/denominator:null;
};
const mode = values=>{
  const counts = new Map();
  for (const value of values) counts.set(value,(counts.get(value)??0)+1);
  return [...counts.keys()].sort((a,b)=>counts.get(b)-counts.get(a)||compareText(a,b))[0]??null;
};
export function summarizeClusters(groups,currency) {
  const summaries=groups.map(({id,label,source,bucket,rows})=>{
    const ranked=[...rows].sort(byScore);
    const score=aggregate(rows,'opportunity_score');
    const volume=rows.filter(row=>row.volume!==null);
    return {cluster_id:id,cluster_label:label,cluster_source:source,keyword_count:rows.length,
      total_volume:volume.length?volume.reduce((sum,row)=>sum+row.volume,0):null,
      avg_kd:aggregate(rows,'kd'),volume_weighted_kd:aggregate(rows,'kd',true),volume_weighted_cpc:currency?aggregate(rows,'cpc',true):null,
      dominant_intent:mode(rows.flatMap(row=>row.intent)),b2b_keyword_ratio:rows.filter(row=>row.b2b_flag).length/rows.length,
      avg_momentum:aggregate(rows,'trend_momentum'),seasonal_spike_ratio:rows.filter(row=>row.trend).length?rows.filter(row=>row.is_seasonal_spike).length/rows.filter(row=>row.trend).length:null,
      cluster_opportunity_score:score===null?null:round(score),quadrant:null,
      recommended_channel:bucket?null:mode(rows.map(row=>row.recommended_channel)),top_sample_keywords:ranked.slice(0,5).map(row=>row.keyword_raw),bucket};
  });
  const visible=summaries.filter(row=>!row.bucket&&row.volume_weighted_kd!==null);
  const boundaries={kd:median(visible.map(row=>row.volume_weighted_kd)),score:median(visible.map(row=>row.cluster_opportunity_score))};
  for (const row of visible) {
    const easy=row.volume_weighted_kd<=boundaries.kd,high=row.cluster_opportunity_score>=boundaries.score;
    row.quadrant=easy?(high?'核心蓝海首攻':'高潜长尾孵化'):(high?'头部红海攻坚':'低价值观察');
  }
  return {boundaries,clusters:summaries.sort((a,b)=>Number(a.bucket)-Number(b.bucket)||b.cluster_opportunity_score-a.cluster_opportunity_score||compareText(a.cluster_label,b.cluster_label))};
}
