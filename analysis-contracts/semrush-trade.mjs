import { check } from './index.mjs';
import { validate } from './schema.mjs';

const shape = (properties, required = []) => ({type:'object',additionalProperties:false,properties,required});
const text = (maxLength, description) => ({type:'string',minLength:1,maxLength,description});
const number = (minimum,maximum) => ({type:'number',minimum,maximum});
const terms = {type:'array',minItems:1,maxItems:100,items:text(120,'字面词或短语，不是正则表达式。')};
export const semrushFileId = /^file_[a-f0-9]{32}$/;
export const defaultSemrushWeights = Object.freeze({demand:0.30,intent:0.25,ease:0.25,momentum:0.10,gap:0.10});
export const semrushIntents = ['I','N','C','T'];
const fileId = {...text(37,'当前项目持久文件的 fileId；不接受路径或 URL。'),pattern:semrushFileId.source};
const sheet = text(31,'原始工作表名称；多工作表文件必须明确选择。');
const source = {
  fileId,sheet,
  reportType:{type:'string',enum:['auto','keyword_magic','keyword_gap','organic_research','position_tracking']},
  market:text(32,'已确认且适用于本批文件的市场；不得从语言、币种猜测。'),
  currency:text(3,'已确认的当前表 CPC 币种（如 USD），不做汇率换算。'),
};
export const semrushProfileSchema = shape(source,['fileId']);
const weights = {...shape(Object.fromEntries(Object.keys(defaultSemrushWeights).map(key=>[key,number(0,Number.MAX_VALUE)]))),description:'不传则使用默认分配；传入时未指定项为 0。至少一个正权重。'};
const clustering = shape({similarityThreshold:number(0.01,1),minClusterSize:{type:'integer',minimum:1,maximum:100},maxClusters:{type:'integer',minimum:2,maximum:200}});
const filters = shape({
  minVolume:number(0,Number.MAX_SAFE_INTEGER),maxKd:number(0,100),intents:{...terms,maxItems:4,items:{type:'string',enum:semrushIntents}},
  excludeTerms:terms,includeTerms:terms,brandTerms:terms,
  productSeedGroups:{type:'array',maxItems:64,items:shape({name:text(120,'品类名称。'),patterns:terms},['name','patterns'])},
});
export const semrushTradeSchema = shape({
  ...source,gapFileId:fileId,gapSheet:sheet,baselineFileId:fileId,baselineSheet:sheet,
  ownDomain:text(253,'使用竞品 Gap 时必填；确认哪个域名列是己方，不按列序猜测。'),
  weights,filters,clustering,
},['fileId']);

export function validateSemrushTrade(args, {profile = false} = {}) {
  // Validate each nested type first to keep actionable error codes for callers.
  if (args?.weights !== undefined && !profile) {
    validate(weights,args.weights,'weights','INVALID_WEIGHTS');
    const total = Object.values(args.weights).reduce((sum,v)=>sum+v,0);
    check(total>0&&Number.isFinite(total),'INVALID_WEIGHTS','权重总和必须为有限正数。');
  }
  if (args?.filters !== undefined && !profile) validate(filters,args.filters,'filters','INVALID_FILTER');
  if (args?.clustering !== undefined && !profile) validate(clustering,args.clustering,'clustering','INVALID_FILTER');
  validate(profile ? semrushProfileSchema : semrushTradeSchema,args,'semrush','INVALID_SEMRUSH_FILE');
  for (const key of ['fileId','gapFileId','baselineFileId']) {
    check(args[key]===undefined||semrushFileId.test(args[key]),'INVALID_SEMRUSH_FILE',`${key} 必须是当前项目的持久 fileId。`);
  }
  check(!args.gapSheet||args.gapFileId,'INVALID_SEMRUSH_FILE','gapSheet 必须与 gapFileId 同用。');
  check(!args.baselineSheet||args.baselineFileId,'INVALID_SEMRUSH_FILE','baselineSheet 必须与 baselineFileId 同用。');
  check(!args.currency||/^[a-z]{3}$/i.test(args.currency),'INVALID_SEMRUSH_FILE','币种须为三字母代码，不接受货币符号。');
  const groups = args.filters?.productSeedGroups??[];
  check(groups.length < (args.clustering?.maxClusters??200) &&
    new Set(groups.map(g=>g.name.normalize('NFKC').toLowerCase().trim().replace(/\s+/g,' '))).size===groups.length,
  'INVALID_FILTER','品类名称不能重复，并应为未归类词预留一个词簇。');
  return args;
}
