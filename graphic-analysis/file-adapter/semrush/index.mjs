import { check } from '../../../analysis-contracts/index.mjs';
import { normalizeSemrush } from './normalizer.mjs';
import { domainName } from './schema-detector.mjs';
import { clusterKeywords } from './clustering.mjs';
import { byScore, scoreKeywords, SEMRUSH_NOTICE, summarizeClusters } from './scoring.mjs';
import { diffSnapshots } from './snapshot-diff.mjs';

export function profileSemrush(input,args) {return normalizeSemrush(input,args).profile;}
const compatible = (a,b,key)=>a[key]==='unspecified'||b[key]==='unspecified'||a[key]===b[key];
const gapRows = dataset=>new Map(dataset.rows.map(row=>[row.keyword_norm,row]));
function applyAnalysis(dataset,args,{gap,ownDomain}={}) {
  const {profile,rows,exceptions} = dataset;
  const {rows:scored,effectiveWeights,degradedFactors} = scoreKeywords(rows,{gap,ownDomain,currency:profile.detectedCurrency,weights:args.weights});
  const grouped = clusterKeywords(scored,args.filters,args.clustering);
  const clusterSummary = summarizeClusters(grouped.groups,profile.detectedCurrency);
  const ranked = grouped.groups.flatMap(group=>group.rows).sort(byScore);
  const anomalies = ranked.flatMap(row=>[
    ...(row.is_seasonal_spike?[{row:row.source_row,keyword:row.keyword_raw,reason:'SEASONAL_SPIKE'}]:[]),
    ...(row.partial_score?[{row:row.source_row,keyword:row.keyword_raw,reason:'PARTIAL_SCORE'}]:[]),
    ...(row.kd===null?[{row:row.source_row,keyword:row.keyword_raw,reason:'MISSING_KD'}]:[]),
  ]);
  return {profile,effectiveWeights,degradedFactors,...clusterSummary,rows:ranked,exceptions:[...exceptions,...grouped.exceptions,...anomalies]};
}

export function analyzeSemrush({current,gap,baseline},args) {
  const selected = normalizeSemrush(current,args);
  const supplemental = gap?normalizeSemrush(gap,{sheet:args.gapSheet,reportType:'keyword_gap'}):null;
  const domains = (supplemental??selected).profile.domainColumns;
  const usesGap = supplemental||selected.profile.detectedReportType==='keyword_gap';
  const own = args.ownDomain?domainName(args.ownDomain):null;
  if (usesGap) {
    check(domains.some(column=>column.domain===own),'GAP_DOMAIN_REQUIRED','请确认 Gap 中哪个域名是己方。',{domains:domains.map(column=>column.domain)});
    if (supplemental) {
      check(['market','device'].every(key=>compatible(selected.profile,supplemental.profile,key)),'SNAPSHOT_MISMATCH','主表和 Gap 的市场或设备不同，不能合并。');
      if (['market','device'].some(key=>[selected.profile[key],supplemental.profile[key]].includes('unspecified'))) selected.profile.warnings.push('主表或 Gap 缺市场/设备元数据；未能核实两个文件的口径一致。');
    }
  }
  const result = applyAnalysis(selected,args,{gap:supplemental?gapRows(supplemental):null,ownDomain:usesGap?own:null});
  const prior = baseline?normalizeSemrush(baseline,{sheet:args.baselineSheet}):null;
  if (prior) {
    check(['market','device'].every(key=>compatible(result.profile,prior.profile,key)),'SNAPSHOT_MISMATCH','两期市场或设备不同，不能直接比较。');
    if (['market','device'].some(key=>[result.profile[key],prior.profile[key]].includes('unspecified'))) result.profile.warnings.push('快照缺市场或设备信息；请自行核对同一口径。');
    if (args.currency && prior.profile.currencyStatus==='unknown') result.profile.warnings.push('历史文件币种未知；没有套用当前表声明的币种。');
    // Each period retains its own percentile reference. Report relative scores, not demand growth.
    const old = applyAnalysis(prior,args,{ownDomain:prior.profile.detectedReportType==='keyword_gap'?own:null});
    result.snapshot = diffSnapshots(old,result,{baselineRows:prior.rows,currentRows:selected.rows});
  }
  return {...result,gapProfile:supplemental?.profile??null,baselineProfile:prior?.profile??null,
    warnings:[SEMRUSH_NOTICE,...result.profile.warnings,...(result.snapshot&&!result.snapshot.comparableCpc?['跨期 CPC 缺少相同的已确认币种，已停用涨幅比较。']:[])],
  };
}
