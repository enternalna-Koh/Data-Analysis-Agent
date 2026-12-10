import { byScore } from './scoring.mjs';
import { compareText } from './normalizer.mjs';

const difference = (before,after)=>before!==null&&after!==null?after-before:null;
const fraction = (before,after)=>before>0&&after!==null?after/before-1:null;
const projection = row=>({keyword:row.keyword_norm,volume:row.volume,kd:row.kd,cpc:row.cpc,opportunity_score:row.opportunity_score});
export function diffSnapshots(baseline,current,{baselineRows,currentRows}) {
  const currency = current.profile.detectedCurrency, comparableCpc=Boolean(currency&&currency===baseline.profile.detectedCurrency);
  const prior = new Map(baselineRows.map(row=>[row.keyword_norm,row]));
  const latest = new Set(currentRows.map(row=>row.keyword_norm));
  const matched=current.rows.flatMap(row=>{
    const prev=prior.get(row.keyword_norm);if(!prev)return [];
    return [{keyword:row.keyword_norm,volumeBefore:prev.volume,volumeAfter:row.volume,volumeDelta:difference(prev.volume,row.volume),volumePct:fraction(prev.volume,row.volume),
      kdBefore:prev.kd,kdAfter:row.kd,kdDelta:difference(prev.kd,row.kd),
      cpcBefore:prev.cpc,cpcAfter:row.cpc,cpcPct:comparableCpc?fraction(prev.cpc,row.cpc):null}];
  });
  const oldGroups = new Map(baseline.clusters.filter(row=>!row.bucket).map(row=>[row.cluster_id,row]));
  const scoreComparable = JSON.stringify(baseline.effectiveWeights)===JSON.stringify(current.effectiveWeights)
    &&JSON.stringify(baseline.degradedFactors)===JSON.stringify(current.degradedFactors)
    &&baseline.profile.detectedCurrency===currency;
  const clusterShifts = current.clusters.flatMap(row=>{
    const old=oldGroups.get(row.cluster_id);if(!old)return [];
    return [{cluster_label:row.cluster_label,volumeBefore:old.total_volume,volumeAfter:row.total_volume,
      volumeDelta:difference(old.total_volume,row.total_volume),relativeScoreDelta:scoreComparable?difference(old.cluster_opportunity_score,row.cluster_opportunity_score):null}];
  }).sort((a,b)=>Math.abs(b.volumeDelta??0)-Math.abs(a.volumeDelta??0)||compareText(a.cluster_label,b.cluster_label));
  const by = key=>(a,b)=>(b[key]??-Infinity)-(a[key]??-Infinity)||compareText(a.keyword,b.keyword);
  return {comparableCpc,scoreComparable,
    newKeywords:current.rows.filter(row=>!prior.has(row.keyword_norm)).sort(byScore).map(projection),
    droppedKeywords:baseline.rows.filter(row=>!latest.has(row.keyword_norm)).sort(byScore).map(projection),
    volumeSurges:matched.filter(row=>row.volumeDelta>0).sort(by('volumePct')).slice(0,50),
    kdSpikes:matched.filter(row=>row.kdDelta>=10).sort(by('kdDelta')),
    cpcSpikes:matched.filter(row=>row.cpcPct>=0.25-1e-12).sort(by('cpcPct')),
    clusterShifts};
}
