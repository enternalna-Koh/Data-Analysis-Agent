import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateSemrushTrade } from '../analysis-contracts/semrush-trade.mjs';
import { analyzeSemrush, profileSemrush } from '../graphic-analysis/file-adapter/semrush/index.mjs';
import { normalizeSemrush } from '../graphic-analysis/file-adapter/semrush/normalizer.mjs';

const input = (filename,bytes) => {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {bytes,source:{filename,fileId:`file_${sha256.slice(0,32)}`,sha256,version:1}};
};
const csv = text=>input('sample.csv',Buffer.from(text));
const fixture = name=>input(name,readFileSync(new URL(`fixtures/semrush/${name}`,import.meta.url)));
const magic = fixture('keyword-magic-en.csv'), gap=fixture('keyword-gap.csv'),dirty=fixture('organic-research-dirty.csv');
const workbook=fixture('keyword-magic-multisheet.xlsx'), next=fixture('snapshot-month2.csv');
const member=(rows,keyword)=>rows.find(row=>row.keyword_norm===keyword);
const analyze=(current,options={},other={})=>analyzeSemrush({current,...other},options);
const audit=(profile,values)=>{
  const {totalRows,validRows,duplicateRows,droppedRows}=profile.rowAudit;
  assert.equal(totalRows,validRows+duplicateRows+droppedRows);
  if(values) assert.deepEqual([totalRows,validRows,duplicateRows,droppedRows],values);
};

test('AC-1: actual CSV bytes, units, gaps, combined intents and complete accounting',()=>{
  const result=normalizeSemrush(magic),row=member(result.rows,'wholesale water bottle');
  assert.deepEqual([result.profile.detectedReportType,result.profile.detectedCurrency],['keyword_magic','USD']);
  assert.deepEqual([row.volume,row.kd,row.cpc,row.intent,row.trend.length],[1200,28,1.85,['C','T'],12]);
  assert.equal(member(result.rows,'wholesale led strip light').volume,2_500_000);
  assert.equal(member(result.rows,'led strip light supplier').volume,1200);
  assert.ok(Math.abs(member(result.rows,'water bottle manufacturer').competitive_density-0.35)<1e-9);
  const missing=member(result.rows,'stainless steel mug wholesale');
  assert.deepEqual([missing.kd,missing.cpc,missing.trend],[null,null,null]);
  assert.deepEqual(result.profile.missingRates.volume,1-10/11);
  audit(result.profile,[13,11,1,1]);
  const [original]=normalizeSemrush(csv('Keyword,Volume\n" Ｗater  bottle ",100')).rows;
  assert.deepEqual([original.keyword_raw,original.keyword_norm],[' Ｗater  bottle ','water bottle']);
  const delimited=normalizeSemrush(csv('Keyword;Volume;"CPC (EUR)";Intent\n"bottle, stainless";1,200;€1.85;"Commercial; Transactional"'));
  assert.deepEqual([delimited.rows[0].keyword_raw,delimited.rows[0].volume,delimited.rows[0].cpc,delimited.rows[0].intent,delimited.profile.detectedCurrency],['bottle, stainless',1200,1.85,['C','T'],'EUR']);
  const gp=profileSemrush(gap,{});audit(gp,[5,5,0,0]);
  assert.deepEqual(gp.domainColumns.map(column=>column.domain),['own.example','rival-one.example','rival-two.example']);
});

test('AC-1: multi-Sheet selected explicitly; position-tracking dates; rejects unknown schemas',()=>{
  assert.throws(()=>profileSemrush(workbook,{}),error=>error.code==='SHEET_REQUIRED'&&error.details.sheets.includes('关键词'));
  assert.throws(()=>profileSemrush(workbook,{sheet:'不存在'}),{code:'SHEET_NOT_FOUND'});
  const parsed=normalizeSemrush(workbook,{sheet:'关键词'});
  assert.equal(parsed.profile.detectedCurrency,'EUR');
  const row=member(parsed.rows,'water bottle supplier');
  assert.ok(Math.abs(row.kd-28.12)<1e-9);assert.equal(row.cpc,1.85);assert.deepEqual(row.intent,['C','T']);
  assert.throws(()=>profileSemrush(csv('Name,Number\na,1'),{}),{code:'MISSING_REQUIRED_COLUMNS'});
  assert.throws(()=>profileSemrush(csv('Keyword,Other\na,1'),{}),{code:'UNSUPPORTED_SEMRUSH_SCHEMA'});
  const tracking=profileSemrush(csv('Search Term,2026-02-08,2026-01-09,Search Volume\nwater bottle,3,15,120'),{});
  assert.equal(tracking.detectedReportType,'position_tracking');assert.equal(tracking.positionDate,'2026-02-08');assert.equal(tracking.samples[0].position,3);
});

test('AC-1: BOM, ragged rows, Organic multi-URL evidence and non-default currencies',()=>{
  const result=normalizeSemrush(dirty);
  assert.deepEqual([result.profile.detectedReportType,result.profile.detectedCurrency],['organic_research','EUR']);
  audit(result.profile,[7,3,2,2]);
  assert.deepEqual(result.profile.rowAudit.dropReasons,{MISSING_KEYWORD:1,MALFORMED_ROW:1});
  const row=member(result.rows,'water bottle supplier');
  assert.deepEqual([row.position,row.traffic,row.cpc,row.organic_details.length],[9,32,1.35,3]);
  const incomplete=member(result.rows,'led strip light');
  assert.deepEqual([incomplete.volume,incomplete.kd,incomplete.cpc,incomplete.trend],[null,null,null,null]);
  const money=csv('Keyword,Volume,Intent,CPC\nwater bottle,100,C,$1.20');
  assert.equal(profileSemrush(money,{}).detectedCurrency,null);
  assert.equal(profileSemrush(money,{currency:'CAD'}).detectedCurrency,'CAD');
  assert.equal(profileSemrush(money,{currency:'EUR'}).currencyStatus,'conflict');
  const mixed=analyze(csv('Keyword,Volume,Intent,CPC\nwater bottle,100,C,$1.20\nled strip,100,C,€1.20'));
  assert.ok(mixed.degradedFactors.includes('intent.cpc'));assert.equal(mixed.profile.detectedCurrency,null);
});

test('AC-2: byte-stable clusters, purchase terms do not become product entities; rules win',()=>{
  const result=analyze(magic);
  for(let i=0;i<2;i++) assert.equal(JSON.stringify(analyze(magic)),JSON.stringify(result));
  const names=['wholesale water bottle','water bottle manufacturer','wholesale led strip light','led strip light supplier'];
  const [a,b,c,d]=names.map(name=>member(result.rows,name));
  assert.equal(a.cluster_id,b.cluster_id);assert.equal(c.cluster_id,d.cluster_id);assert.notEqual(a.cluster_id,c.cluster_id);
  assert.deepEqual([a.cluster_label,c.cluster_label],['water bottle','led strip light']);
  assert.ok([a,b,c,d].every(row=>row.b2b_flag));assert.deepEqual(d.modifier_tags,['supplier']);
  const seeded=analyze(magic,{filters:{productSeedGroups:[{name:'采购电器',patterns:['led strip']}],excludeTerms:['polish'],brandTerms:['stainless steel']}});
  const led=seeded.rows.filter(r=>r.keyword_norm.includes('led strip'));
  assert.ok(led.every(r=>r.cluster_label==='采购电器'&&r.cluster_source==='seed_rule'));
  assert.deepEqual(seeded.exceptions.filter(e=>/TERM$/.test(e.reason)).map(e=>e.reason).sort(),['BRAND_TERM','EXCLUDED_TERM']);
  const bounded=analyze(magic,{clustering:{maxClusters:2}});
  assert.equal(bounded.clusters.length,2);assert.equal(bounded.clusters.at(-1).bucket,true);
  assert.equal(bounded.clusters.at(-1).recommended_channel,null);
});

test('AC-3: decay for missing factors, spikes, confirmed Gap and snapshot values',()=>{
  const result=analyze(magic,{weights:{demand:2,intent:1,ease:1,momentum:0,gap:0}});
  assert.equal(Object.values(result.effectiveWeights).reduce((sum,v)=>sum+v,0),1);
  assert.ok(result.degradedFactors.includes('gap'));
  assert.equal(member(result.rows,'wholesale camping tent').is_seasonal_spike,true);
  assert.equal(member(result.rows,'wholesale camping tent').factors.momentum,0.5);
  const steady=member(result.rows,'wholesale water bottle');
  assert.ok(steady.trend_slope>0&&!steady.is_seasonal_spike);
  assert.ok(member(result.rows,'stainless steel mug wholesale').partial_score);
  assert.ok([...result.rows.map(r=>r.opportunity_score),...result.clusters.map(r=>r.cluster_opportunity_score)].every(score=>Number.isFinite(score)&&score>=0&&score<=100));
  const without=analyze(dirty);
  assert.ok(['gap','momentum'].every(key=>without.degradedFactors.includes(key)&&without.effectiveWeights[key]===0));
  assert.ok(Math.abs(Object.values(without.effectiveWeights).reduce((sum,v)=>sum+v,0)-1)<1e-6);
  assert.throws(()=>analyze(magic,{}, {gap}),{code:'GAP_DOMAIN_REQUIRED'});
  const withGap=analyze(magic,{ownDomain:'https://www.own.example'}, {gap});
  assert.ok(member(withGap.rows,'wholesale water bottle').factors.gap>=0.85);
  assert.equal(member(withGap.rows,'water bottle manufacturer').factors.gap,0.1);
  assert.equal(member(withGap.rows,'wholesale garden hose').factors.gap,null);
  const change=analyze(next,{}, {baseline:magic}).snapshot;
  assert.deepEqual(change.newKeywords.map(x=>x.keyword),['insulated lunch box factory']);
  assert.equal(change.volumeSurges[0].volumePct,1);assert.equal(change.volumeSurges[0].volumeDelta,1200);
  assert.equal(change.kdSpikes[0].kdDelta,15);assert.ok(Math.abs(change.cpcSpikes[0].cpcPct-0.4)<1e-6);
  assert.ok(!analyze(next,{}, {baseline:dirty}).snapshot.comparableCpc);
  const market=name=>csv(`Keyword,Volume,Market\nled strip,42,${name}`);
  assert.throws(()=>analyze(market('US'),{}, {baseline:market('DE')}),{code:'SNAPSHOT_MISMATCH'});
});

test('AC-3: Spearman remains at least 0.98 after injecting a 5M-volume keyword',t=>{
  const lines = Array.from({length:256},(_,i)=>`component ${i}C,${i*47%8191+10},${i*13%95},${(i*19%300+2)/100},${['I','C','T'][i%3]}`);
  const header='Keyword,Volume,KD,CPC (USD),Intent\n';
  const before=analyze(csv(header+lines.join('\n'))).rows;
  const after=analyze(csv(header+[...lines,'wholesale outlier product,5000000,19,1.05,T'].join('\n'))).rows.filter(r=>r.keyword_norm!=='wholesale outlier product');
  const ranks=items=>{
    const result=new Map();
    for(let i=0;i<items.length;){let j=i+1;while(items[j]?.opportunity_score===items[i].opportunity_score)j++;for(let k=i;k<j;k++)result.set(items[k].keyword_norm,(i+j-1)/2);i=j;}
    return result;
  };
  const a=ranks(before),b=ranks(after),mean=(before.length-1)/2;
  let covariance=0,sa=0,sb=0;
  for(const [key,rank] of a){const x=rank-mean,y=b.get(key)-mean;covariance+=x*y;sa+=x*x;sb+=y*y;}
  const spearman=covariance/Math.sqrt(sa*sb);
  t.diagnostic(`Spearman=${spearman.toFixed(6)} (n=${before.length})`);
  assert.ok(spearman>=0.98,String(spearman));
});

test('contracts reject unknown keys, URL input, negative/zero/overflow weights and invalid filters',()=>{
  const {fileId}=magic.source;
  for(const options of [{fileId:'http://invalid/info'},{fileId,projectId:'spoofed'},{fileId,gapSheet:'extra'}]) assert.throws(()=>validateSemrushTrade(options),{code:'INVALID_SEMRUSH_FILE'});
  for(const weights of [{ease:-1},{ease:0},{ease:1e308,intent:1e308},{unknown:1}]) assert.throws(()=>validateSemrushTrade({fileId,weights}),{code:'INVALID_WEIGHTS'});
  assert.throws(()=>validateSemrushTrade({fileId,filters:{maxKd:101}}),{code:'INVALID_FILTER'});
  assert.doesNotThrow(()=>validateSemrushTrade({fileId,weights:{demand:2,intent:1}}));
});
