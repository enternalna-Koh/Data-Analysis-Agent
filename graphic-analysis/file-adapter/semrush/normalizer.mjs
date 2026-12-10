import { check } from '../../../analysis-contracts/index.mjs';
import { cellText, detectSemrushSchema } from './schema-detector.mjs';

export const compareText = (a,b) => a<b?-1:a>b?1:0;
export const normalizeText = value => String(value??'').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
const missing = new Set(['','-','–','—','n/a','na','null','#n/a','不适用']);
const factorFields = ['volume','kd','cpc','intent','trend','competitive_density','serp_features','results','position','url','traffic','traffic_pct'];
const intentLabels = new Map([['i','I'],['informational','I'],['信息','I'],['n','N'],['navigational','N'],['导航','N'],['c','C'],['commercial','C'],['商业','C'],['t','T'],['transactional','T'],['交易','T']]);
const currencyMark = /^([A-Z]{3})\s*|^(US\$|CA\$|C\$|AU\$|A\$|NZ\$|HK\$|R\$|[$€£])\s*|\s+([A-Z]{3})$/gi;
const symbolCode = {'US$':'USD','CA$':'CAD','C$':'CAD','AU$':'AUD','A$':'AUD','NZ$':'NZD','HK$':'HKD','R$':'BRL','€':'EUR','£':'GBP','$':'$'};
const dollarCodes = new Set(['USD','CAD','AUD','NZD','SGD','HKD','MXN','ARS','CLP','COP','UYU','TWD','BMD','BZD','BBD','BSD','FJD','GYD','JMD','KYD','NAD','SBD','SRD','TTD','XCD']);
const cleanText = cell => {
  if (cell?.error||cell?.missingFormula) return null;
  const value = String(cellText(cell)??'').normalize('NFKC').trim();
  return missing.has(value.toLowerCase()) ? null : value;
};
const numbers = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$|^\.\d+$/;
const numeric = (text,cell,{max=Number.MAX_SAFE_INTEGER,percentScale=1,suffix=false,currency=false}={}) => {
  let markers = [], amount = text;
  if (currency) amount = amount.replace(currencyMark,(_,head,symbol,tail)=>{
    markers.push(symbolCode[symbol?.toUpperCase()]??(head??tail).toUpperCase()); return '';
  }).trim();
  const percent = amount.endsWith('%');
  if (percent) amount = amount.slice(0,-1).trim();
  const scale = suffix ? {k:1e3,m:1e6,b:1e9}[amount.at(-1)?.toLowerCase()]??1 : 1;
  if (scale!==1) amount = amount.slice(0,-1).trim();
  const underlying = typeof cell?.value==='number'&&cell.kind==='number' ? cell.value : null;
  const value = underlying!==null ? underlying*(percent?100*percentScale:1)
    : numbers.test(amount) ? Number(amount.replaceAll(',',''))*scale*(percent?percentScale:1) : NaN;
  return {value:Number.isFinite(value)&&value>=0&&value<=max?value:null,markers};
};
function trendStats(text) {
  const list = text.replace(/^\[|\]$/g,'').split(/[,;]/).map(v=>v.trim());
  if (list.length!==12||list.some(v=>!/^\d*\.?\d+$/.test(v))) return null;
  const trend = list.map(Number);
  if (trend.some(v=>!Number.isFinite(v)||v>1e6)) return null;
  const mean = trend.reduce((a,b)=>a+b,0)/12;
  const pre = trend.slice(0,9).reduce((a,b)=>a+b,0)/9;
  const recent = trend.slice(9).reduce((a,b)=>a+b,0)/3;
  const max = Math.max(...trend),sorted = [...trend].sort((a,b)=>a-b);
  const median = (sorted[5]+sorted[6])/2;
  return {trend,trend_slope:trend.reduce((sum,v,i)=>sum+(i-5.5)*v,0)/143,
    trend_momentum:pre>0?recent/pre-1:null,
    seasonality_cv:mean>0?Math.sqrt(trend.reduce((sum,v)=>sum+(v-mean)**2,0)/12)/mean:null,
    is_seasonal_spike:max>0&&max>=3*median&&trend.filter(v=>v>=max/2).length<=2,
    peak_month_index:max>0?trend.indexOf(max)+1:null};
}
function currencyInfo(codes,currency) {
  const hints = new Set(codes);
  const hasDollar = hints.delete('$');
  if (currency) hints.add(currency.toUpperCase());
  const detected = hints.size===1 ? [...hints][0] : null;
  const conflict = hints.size>1||Boolean(hasDollar&&detected&&!dollarCodes.has(detected));
  return {detectedCurrency:conflict?null:detected,currencyStatus:conflict?'conflict':detected?'confirmed':'unknown',currencyHints:[...codes].sort(compareText)};
}

export function normalizeSemrush(input,options={}) {
  const {matrix,index,domains,headers,headerCurrencies,profile} = detectSemrushSchema(input,options);
  const byKeyword = new Map(), exceptions = [], invalidCells = {}, markets = new Set(),devices = new Set();
  const rowAudit = {totalRows:matrix.length-1,validRows:0,duplicateRows:0,droppedRows:0,dropReasons:{}};
  const organic = profile.detectedReportType==='organic_research';
  const note = (row,keyword,reason)=>exceptions.push({row,keyword,reason});
  const drop = (line,keyword,reason)=>{rowAudit.droppedRows++;rowAudit.dropReasons[reason]=(rowAudit.dropReasons[reason]??0)+1;note(line,keyword,reason);};
  const invalid = key=>{invalidCells[key]=(invalidCells[key]??0)+1;};
  for (let offset=1;offset<matrix.length;offset++) {
    const cells = matrix[offset], line=offset+1;
    const get = key=>cells[index[key]];
    const keywordCell = get('keyword'), keyword = cleanText(keywordCell);
    const keywordRaw = String(cellText(keywordCell)??'');
    if (cells.length!==headers.length&&cells.some(cell=>cleanText(cell)!==null)) {drop(line,keyword?.slice(0,500)??null,'MALFORMED_ROW');continue;}
    if (!keyword) {drop(line,null,'MISSING_KEYWORD');continue;}
    if (keyword.length>500||keywordRaw.length>500) {drop(line,keywordRaw.slice(0,500),'KEYWORD_TOO_LONG');continue;}
    const row = {source_row:line,keyword_raw:keywordRaw,keyword_norm:normalizeText(keyword)};
    const market = cleanText(get('market')), device = cleanText(get('device'));
    if (market) markets.add(market.toUpperCase());
    if (device) devices.add(device.toLowerCase());
    const take = (key,limits) => {
      const cell = get(key), raw = cleanText(cell);
      if (raw===null) {if (cell?.error||cell?.missingFormula) invalid(key);return null;}
      const {value,markers} = numeric(raw,cell,limits);
      if (value===null) invalid(key);
      else for (const marker of markers) headerCurrencies.add(marker);
      return value;
    };
    row.volume = take('volume',{suffix:true});
    row.kd = take('kd',{max:100});
    row.cpc = take('cpc',{currency:true});
    row.competitive_density = take('competitive_density',{max:1,percentScale:0.01});
    row.results = take('results',{suffix:true});
    row.position = take('position')||null;
    row.traffic = take('traffic',{suffix:true});
    row.traffic_pct = take('traffic_pct',{max:100});
    row.url = cleanText(get('url'))?.slice(0,2048)??null;
    row.serp_features = cleanText(get('serp_features'))?.slice(0,2048)??null;
    const labels = cleanText(get('intent'))?.split(/[,;|/]+/).map(normalizeText)??[];
    row.intent = [...new Set(labels.map(label=>intentLabels.get(label)).filter(Boolean))].sort(compareText);
    if (labels.some(label=>label&&!intentLabels.has(label))) invalid('intent');
    const trend = cleanText(get('trend'));
    const stats = trend===null?null:trendStats(trend);
    if (trend&&!stats) invalid('trend');
    Object.assign(row,stats??{trend:null,trend_slope:null,trend_momentum:null,seasonality_cv:null,is_seasonal_spike:false,peak_month_index:null});
    if (domains.length) row.ranks = Object.fromEntries(domains.flatMap(({domain,index:i})=>{
      const raw = cleanText(cells[i]);
      if (!raw && !cells[i]?.error && !cells[i]?.missingFormula) return [[domain,null]];
      const position = raw ? numeric(raw,cells[i]).value : null;
      if (!Number.isInteger(position)) {invalid('domain_position');return [];}
      return [[domain,position||null]];
    }));
    const prior = byKeyword.get(row.keyword_norm);
    if (prior) {rowAudit.duplicateRows++;note(line,row.keyword_raw,'DUPLICATE_KEYWORD');}
    else byKeyword.set(row.keyword_norm,row);
    if (organic) {
      const detail = {source_row:line,url:row.url,position:row.position,traffic:row.traffic,traffic_pct:row.traffic_pct};
      const target = prior??row;
      target.organic_details??=[];
      target.organic_details.push(detail);
    }
  }
  const rows = [...byKeyword.values()].sort((a,b)=>compareText(a.keyword_norm,b.keyword_norm));
  if (organic) for (const row of rows) {
    const uniqueUrls = new Map();
    for (const item of row.organic_details) {
      const old = uniqueUrls.get(item.url);
      if (!old||(item.position??Infinity)<(old.position??Infinity)) uniqueUrls.set(item.url,item);
    }
    const best = row.organic_details.reduce((old,item)=>(item.position??Infinity)<(old.position??Infinity)?item:old);
    row.position=best.position;row.url=best.url;row.traffic_pct=best.traffic_pct;
    const measured = [...uniqueUrls.values()].filter(item=>item.traffic!==null);
    row.traffic = measured.length?measured.reduce((sum,item)=>sum+item.traffic,0):null;
  }
  rowAudit.validRows = rows.length;
  check(markets.size<=1&&devices.size<=1,'UNSUPPORTED_SEMRUSH_SCHEMA','文件混有多个市场或设备；请按同一口径分开导出。');
  const market = [...markets][0]??null;
  check(!market||!options.market||market===options.market.trim().toUpperCase(),'UNSUPPORTED_SEMRUSH_SCHEMA','指定市场与文件中的市场列冲突。');
  const currency = currencyInfo(headerCurrencies,options.currency);
  if (currency.currencyStatus==='conflict') profile.warnings.push('CPC 币种线索冲突；不参与评分、聚合或跨期涨幅计算。');
  if (!currency.detectedCurrency&&rows.some(row=>row.cpc!==null)&&currency.currencyStatus!=='conflict') profile.warnings.push('CPC 币种未知；保留原值，暂不用于评分或跨期比较。');
  if (Object.keys(invalidCells).length) profile.warnings.push('部分数值、排名或意图无法识别；详见字段异常计数。');
  const missingRates = Object.fromEntries(factorFields.map(field=>{
    const populated = rows.filter(row=>row[field]!==null&&(!Array.isArray(row[field])||row[field].length)).length;
    return [field,rows.length?1-populated/rows.length:null];
  }));
  return {rows,exceptions,profile:{...profile,source:input.source,...currency,rowAudit,invalidCells,missingRates,
    market:market??options.market?.trim().toUpperCase()??'unspecified',device:[...devices][0]??'unspecified',
    samples:rows.slice(0,10).map(({organic_details:_,...row})=>row)}};
}
