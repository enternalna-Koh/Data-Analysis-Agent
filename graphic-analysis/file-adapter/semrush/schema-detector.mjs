import { AnalysisError, check } from '../../../analysis-contracts/index.mjs';
import { FILE_LIMITS } from '../../../analysis-contracts/files.mjs';
import { readCsvRows } from '../csv.mjs';
import { readWorkbookCells } from '../excel.mjs';

const aliases = {
  keyword:['keyword','keywords','search term','关键词','搜索词'],
  volume:['volume','search volume','搜索量','月均搜索量'],
  kd:['keyword difficulty','keyword difficulty %','kd %','kd','难度','关键词难度'],
  cpc:['cpc','平均点击成本','每次点击费用'],
  intent:['intent','intents','search intent','搜索意图'],
  trend:['trend','trends','趋势'],
  competitive_density:['competitive density','com.','com','competition','竞价竞争度'],
  serp_features:['serp features','serp 特征'],
  results:['number of results','results','结果数'],
  position:['position','current position','rank','排名','当前位置'],
  url:['url','landing page','页面网址'],
  traffic:['traffic','estimated traffic','流量'],
  traffic_pct:['traffic %','traffic (%)','流量占比'],
  market:['database','market','country','市场','国家','数据库'],
  device:['device','设备'],
  position_change:['position difference','position change','排名变化'],
};
const canonical = value => String(value??'').normalize('NFKC').replace(/^\uFEFF/,'').trim().toLowerCase().replace(/\s+/g,' ');
const byAlias = new Map(Object.entries(aliases).flatMap(([key,values])=>values.map(value=>[value,key])));
export const domainName = value => {
  const name = canonical(value).replace(/^https?:\/\//,'').replace(/^www\./,'').replace(/\/$/,'');
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name) ? name : null;
};
const day = value => /^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value));
export const cellText = cell => typeof cell==='object'&&cell!==null ? cell.text : cell;

function readSource({bytes,source},sheet) {
  const extension = source.filename.match(/\.(csv|xlsx)$/i)?.[1]?.toLowerCase();
  check(extension&&bytes?.length>0&&bytes.length<=FILE_LIMITS.bytes,'INVALID_SEMRUSH_FILE','请选择不超过 12 MB 的非空 CSV/XLSX。');
  try {
    if (extension==='xlsx') {
      check(bytes[0]===0x50&&bytes[1]===0x4b,'INVALID_SEMRUSH_FILE','文件内容不是 XLSX。');
      return readWorkbookCells(bytes,sheet);
    }
    check(!sheet,'INVALID_SEMRUSH_FILE','CSV 不能指定工作表。');
    const matrix = readCsvRows(bytes,null);
    const width = matrix[0]?.length??0;
    check(matrix.length*width<=FILE_LIMITS.cells,'INVALID_SEMRUSH_FILE','文件超过 200 万个单元格。');
    return {matrix,sheets:[],selectedSheet:null};
  } catch (error) {
    if (['SHEET_REQUIRED','SHEET_NOT_FOUND','INVALID_SEMRUSH_FILE'].includes(error.code)) throw error;
    throw new AnalysisError('INVALID_SEMRUSH_FILE','无法解析文件；请检查 UTF-8 编码、CSV 引号、XLSX 格式及行列上限。');
  }
}

export function detectSemrushSchema(input,{sheet,reportType='auto'}={}) {
  const {matrix,sheets,selectedSheet,hasMerges} = readSource(input,sheet);
  const headers = (matrix[0]??[]).map(cell=>String(cellText(cell)??'').trim());
  const index = {}, domains = [], unused = [], detected = [], headerCurrencies = new Set();
  for (const [i,header] of headers.entries()) {
    const value = canonical(header);
    const currency = /^(?:cpc|平均点击成本|每次点击费用)\s*(?:\(([a-z]{3})\)|\[([a-z]{3})\]|([a-z]{3}))$/.exec(value);
    const key = currency ? 'cpc' : byAlias.get(value);
    if (key) {
      check(index[key]===undefined,'UNSUPPORTED_SEMRUSH_SCHEMA',`字段 ${key} 匹配到多列，请保留唯一列。`);
      index[key] = i;
      if (currency) headerCurrencies.add((currency[1]??currency[2]??currency[3]).toUpperCase());
    } else {
      const domain = domainName(value.replace(/\s+(?:position|rank)$/,'').replace(/\s*\((?:position|rank)\)$/,''));
      if (domain) domains.push({domain,header,index:i});
      else if (day(value)) detected.push({value,index:i});
      else if (header) unused.push(header.slice(0,255));
    }
  }
  check(index.keyword!==undefined,'MISSING_REQUIRED_COLUMNS','缺少 Keyword / Search Term / 关键词 列。',{required:['keyword'],sheets});
  check(new Set(domains.map(d=>d.domain)).size===domains.length,'UNSUPPORTED_SEMRUSH_SCHEMA','竞品域名列重复，请只保留同一口径的排名列。');
  const guess = domains.length>=2 ? 'keyword_gap'
    : detected.length||index.position_change!==undefined||index.device!==undefined ? 'position_tracking'
    : ['position','url','traffic','traffic_pct'].some(key=>index[key]!==undefined) ? 'organic_research' : 'keyword_magic';
  const detectedReportType = reportType==='auto'?guess:reportType;
  if (detectedReportType==='keyword_gap') check(domains.length>=2,'UNSUPPORTED_SEMRUSH_SCHEMA','Gap 至少需要己方与一个竞品的域名排名列。');
  const latest = detectedReportType==='position_tracking'?detected.sort((a,b)=>a.value<b.value?1:a.value>b.value?-1:0)[0]:null;
  if (latest && index.position===undefined) index.position = latest.index;
  const optional = ['volume','kd','cpc','intent','trend','competitive_density','serp_features','results','position','url','traffic','traffic_pct','market','device'];
  check(optional.slice(0,-2).some(key=>index[key]!==undefined)||domains.length>=2,'UNSUPPORTED_SEMRUSH_SCHEMA','除关键词外未找到可识别的指标列。');
  return {matrix,index,domains,headerCurrencies,headers,profile:{
    detectedReportType,sheets,selectedSheet,positionDate:latest&&index.position===latest.index?latest.value:null,
    mappedColumns:Object.fromEntries(Object.entries(index).map(([key,i])=>[key,headers[i].slice(0,255)])),
    domainColumns:domains.map(({domain,header})=>({domain,header})),
    unmappedColumns:[...unused,...detected.filter(d=>d.index!==index.position).map(d=>d.value)],
    missingOptionalColumns:optional.filter(key=>index[key]===undefined),warnings:hasMerges?['合并单元格只读取已有值，不自动填补。']:[],
  }};
}
