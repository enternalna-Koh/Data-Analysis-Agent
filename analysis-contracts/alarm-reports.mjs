import { check } from './index.mjs';
import { validate } from './schema.mjs';

const names = description => ({ type:'array', minItems:1, maxItems:100, description,
  items:{type:'string',minLength:1,maxLength:1000} });
export const alarmReportFiltersSchema = {type:'object',additionalProperties:false,properties:{
  lines:names('精确匹配 Line；省略为全部来源线体。'),
  stations:names('精确匹配 Station；省略为全部工站。'),
  instances:names('精确匹配 Instance；省略为全部通道。'),
  issues:names('精确匹配 Issue Description 原文；省略为全部异常。'),
}};
export const alarmReportSchema = {type:'object',additionalProperties:false,required:['fileId','date','shift'],properties:{
  fileId:{type:'string',pattern:'^file_[a-f0-9]{32}$',description:'当前项目持久保存的原始报警 Excel fileId，先 analysis_list_files 精确选择。'},
  date:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$',description:'用户选定的工作日 YYYY-MM-DD；按工作日列过滤，不能用开始时间替代。'},
  shift:{type:'string',enum:['白班','夜班'],description:'用户选定班次，不能自动猜测。'},
  layout:{type:'string',enum:['template','standard'],default:'template',description:'报表格式：省略或 template 沿用表2/表3样式及已有项目顺序，自动补齐缺少的异常/工站；standard 使用通用汇总。不是固定原行数；实际汇总覆盖及新增项目以 templateCoverage 为准。'},
  sheet:{type:'string',minLength:1,maxLength:31,description:'多工作表时必须明确指定原始数据所在工作表。'},
  filters:alarmReportFiltersSchema,
}};
export function validateAlarmReport(args) {
  validate(alarmReportSchema,args,'report','INVALID_REPORT');
  check(/^file_[a-f0-9]{32}$/.test(args.fileId),'INVALID_REPORT_FILE','请选择当前项目中的原始 Excel 文件。');
  check(/^\d{4}-\d{2}-\d{2}$/.test(args.date),'INVALID_REPORT_DATE','工作日必须是 YYYY-MM-DD。');
  const day = new Date(`${args.date}T00:00:00Z`);
  check(Number.isFinite(day.getTime()) && day.toISOString().slice(0,10)===args.date && Number(args.date.slice(0,4))>=1900,
    'INVALID_REPORT_DATE','请选择真实有效的工作日（YYYY-MM-DD）。');
  for(const values of Object.values(args.filters??{})) {
    check(values.every(v=>v.trim().length>0),'INVALID_REPORT_FILTER','筛选条件不能是空白文本。');
    check(new Set(values).size===values.length,'INVALID_REPORT_FILTER','筛选条件不能重复。');
  }
  return args;
}
