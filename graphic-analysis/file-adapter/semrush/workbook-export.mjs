import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';

const scalar = value => Array.isArray(value) ? value.join('；') : value && typeof value==='object' ? JSON.stringify(value) : value;
const valueRows = value=>Object.entries(value??{}).map(([key,item])=>({key,value:scalar(item)}));
const sheets = ['01_执行摘要与口径说明','02_选品词簇机会榜','03_蓝海关键词明细','04_SEO与Ads执行清单','05_异常与排除词清单','06_跨期快照变化'];
const percent='0.00%', kd='0.00"%"', decimal='0.00', volume='#,##0.##';
const clusterColumns = [
  ['cluster_id','词簇 ID',32],['cluster_label','产品词簇',40],['cluster_source','分类来源',16],['keyword_count','词数',10,volume],
  ['total_volume','原始搜索量之和',18,volume],['avg_kd','平均 KD',12,kd],['volume_weighted_kd','搜索量加权 KD',18,kd],
  ['volume_weighted_cpc','搜索量加权 CPC',18],['dominant_intent','主要意图',12],['b2b_keyword_ratio','B2B 词占比',14,percent],
  ['avg_momentum','平均趋势动量',16,percent],['seasonal_spike_ratio','脉冲词占比',14,percent],['cluster_opportunity_score','机会分（0~100）',18,decimal],
  ['quadrant','机会象限',18],['recommended_channel','渠道建议',18],['top_sample_keywords','代表词（最多 5 个）',56],
];
export async function exportSemrushWorkbook(result, args) {
  const stream = new PassThrough(), chunks = [];
  stream.on('data',chunk=>chunks.push(chunk));
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({stream,useStyles:true,creator:'DSH 数据分析平台'});
  const currency = result.profile.detectedCurrency;
  const money = currency ? `${decimal} "${currency}"` : decimal;
  const table = (sheetName,columns,entries) => {
    const sheet=book.addWorksheet(sheetName,{views:[{state:'frozen',ySplit:1}]});
    sheet.columns=columns.map(([,name,width,format])=>({width,style:format?{numFmt:format}:{}}));
    sheet.autoFilter={from:{row:1,column:1},to:{row:Math.max(1,entries.length+1),column:columns.length}};
    const header = sheet.addRow(columns.map(([,name])=>name));
    header.font={bold:true,color:{argb:'FFFFFFFF'}};
    header.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF19404D'}};
    header.commit();
    for (const item of entries) sheet.addRow(columns.map(([key])=>scalar(item[key])??null)).commit();
    sheet.commit();
  };
  const sourceDetails = [result.profile,result.gapProfile,result.baselineProfile].flatMap((profile,i)=>{
    if (!profile) return [];
    const prefix=['当前','Gap','历史'][i];
    return valueRows({...profile.source,表型:profile.detectedReportType,工作表:profile.selectedSheet,市场:profile.market,设备:profile.device,
      币种:profile.detectedCurrency??'未知/冲突',列映射:profile.mappedColumns,字段异常:profile.invalidCells,缺失率:profile.missingRates,警示:profile.warnings,...profile.rowAudit})
      .map(row=>({...row,key:`${prefix} / ${row.key}`}));
  });
  table(sheets[0],[['key','项目',28],['value','值 / 说明',120]],[
    ...sourceDetails,...valueRows({生效权重:result.effectiveWeights,降级项:result.degradedFactors.length?result.degradedFactors:'无',己方域名:args.ownDomain??null,
      过滤规则:args.filters??{},KD分界:result.boundaries.kd,机会分分界:result.boundaries.score,
      计算说明:'同一文件/市场按中位分位秩比较；在有数据的因子上重归一化。词簇机会分为词级分数均值，象限分界采用可画词簇中位数。',
      '快照（若启用）':'当前与历史排序的分位参考各自独立。CPC 仅在两期同一已确认币种下比较；缺失不是 0。',
      限制:result.warnings,入选词数:result.rows.length,词簇数:result.clusters.length}),
  ]);
  table(sheets[1],clusterColumns.map(col=>col[0]==='volume_weighted_cpc'?[...col,money]:col),result.clusters);
  table(sheets[2],[['keyword_raw','原词',45],['keyword_norm','规范化关键词',45],['source_row','原始行号',12],['cluster_label','所属词簇',34],['entity_text','产品实体',36],
    ['modifier_tags','修饰词',24],['b2b_flag','B2B',10],['intent','意图',12],['volume','搜索量',18,volume],['kd','KD',12,kd],['cpc','CPC',14,money],
    ['competitive_density','广告竞争密度',15,decimal],['serp_features','SERP 特征',22],['results','搜索结果数',16,volume],
    ['position','排名',12],['url','排名页',30],['traffic','自然流量估计',16,volume],['traffic_pct','流量占比',14,kd],['organic_details','多 URL 来源证据',44],
    ['trend','12 期趋势',34],['trend_slope','趋势斜率',14,'0.0000'],['trend_momentum','近 3 / 前 9 期',16,percent],['seasonality_cv','变异系数',14,decimal],
    ['peak_month_index','峰值期序号',14],['is_seasonal_spike','季节脉冲',14],
    ...['demand','intent','ease','momentum','gap'].map(key=>[`factor_${key}`,`因子 ${key}`,16,'0.0000']),
    ['opportunity_score','机会分（0~100）',16,decimal],['missing_factors','缺失因子',20],['partial_score','部分计分',14],['recommended_channel','渠道建议',18],
  ],result.rows.map(row=>({...row,organic_details:row.organic_details?JSON.stringify(row.organic_details):null,...Object.fromEntries(Object.entries(row.factors).map(([k,v])=>[`factor_${k}`,v]))})));
  const order = ['SEO 落地页','Ads 精准测试','内容种草','排除/否词'];
  const executable = new Set(result.clusters.filter(row=>!row.bucket).map(row=>row.cluster_id));
  const execute = result.rows.filter(row=>executable.has(row.cluster_id)).sort((a,b)=>order.indexOf(a.recommended_channel)-order.indexOf(b.recommended_channel)||Number(a.cluster_label>b.cluster_label)-Number(a.cluster_label<b.cluster_label)||b.opportunity_score-a.opportunity_score);
  table(sheets[3],[['recommended_channel','执行渠道',18],['cluster_label','主题组',34],['keyword_raw','关键词',45],['intent','意图',12],['volume','搜索量',16,volume],
    ['kd','KD',10,kd],['cpc','CPC',14,money],['opportunity_score','机会分',14,decimal],['is_seasonal_spike','季节脉冲',14]],execute);
  table(sheets[4],[['row','源数据行',12],['keyword','原始关键词',52],['reason','异常 / 排除原因代码',30]],result.exceptions);
  if (result.snapshot) {
    const {newKeywords,droppedKeywords,volumeSurges,kdSpikes,cpcSpikes,clusterShifts}=result.snapshot;
    const tagged = (items,change)=>items.map(item=>({...item,change}));
    table(sheets[5],[['change','变化类型',20],['keyword','关键词',48],['cluster_label','词簇',38],['volume','单期搜索量',14,volume],
      ['volumeBefore','历史搜索量',14,volume],['volumeAfter','当前搜索量',14,volume],['volumeDelta','搜索量增量',14,volume],['volumePct','搜索量涨幅',14,percent],
      ['kd','单期 KD',11,kd],['kdBefore','历史 KD',11,kd],['kdAfter','当前 KD',11,kd],['kdDelta','KD 变动 (pp)',14,decimal],
      ['cpc','单期 CPC',12,decimal],['cpcBefore','历史 CPC',12,decimal],['cpcAfter','当前 CPC',12,decimal],['cpcPct','CPC 涨幅',12,percent],
      ['opportunity_score','单期机会分',14,decimal],['relativeScoreDelta','相对机会分变动',16,decimal]],[
      ...tagged(newKeywords,'新增词'),...tagged(droppedKeywords,'消失词'),...tagged(volumeSurges,'搜索量增长'),...tagged(kdSpikes,'KD 加剧'),...tagged(cpcSpikes,'CPC 上涨'),...tagged(clusterShifts,'词簇变化'),
    ]);
  }
  await book.commit();
  return Buffer.concat(chunks);
}
