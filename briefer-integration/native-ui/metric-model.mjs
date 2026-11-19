export const defaultMetric={field:'',aggregation:'sum',decimals:0,prefix:'',suffix:'',separator:true};
export const metricAggregations=[['sum','合计'],['mean','平均'],['min','最小值'],['max','最大值'],['count','非空计数'],['distinctCount','去重计数']];
export function metricQuery(metric,columns){
  const column=columns.find(c=>c.key===metric.field);
  if(!column)throw new Error('请选择有效的指标字段。');
  if(!metricAggregations.some(([key])=>key===metric.aggregation))throw new Error('指标聚合方式无效。');
  if(!['count','distinctCount'].includes(metric.aggregation)&&!/^(number|float\d*|double|int(8|16|32)?|uint(8|16|32)?)$/i.test(column.type))throw new Error('此字段不是可安全聚合的数值类型，请先在 SQL 或 Python 中汇总并转换。');
  return {workflow:[{type:'filter',filters:[{fid:metric.field,rule:{type:'not in',value:[null]}}]},{type:'view',query:[{op:'aggregate',groupBy:[],measures:[{field:metric.field,agg:metric.aggregation,asFieldKey:'metric_value'}]}]}]};
}
export function metricNumberInput(metric){
  return {chartType:'number',xAxis:null,yAxes:[{series:[{id:'metric_value',column:{name:metric.field,type:'float64'},numberFormat:{style:'normal',separatorStyle:metric.separator===false?'999999.99':'999,999.99',decimalPlaces:Math.max(0,Math.min(8,Number(metric.decimals)||0)),multiplier:1,prefix:metric.prefix||null,suffix:metric.suffix||null}}]}]};
}
export function metricNumberResult(value){
  return {dataset:[{source:[{metric_value:value}]}],series:[],xAxis:[],yAxis:[],grid:{},legend:{},tooltip:{}};
}
export function metricValue(rows){
  const value=rows?.[0]?.metric_value;
  // Missing data must never become a misleading zero KPI.
  if(value===null||value===undefined)return null;
  if(typeof value!=='number'||!Number.isFinite(value))throw new Error('指标结果不是有效数值，请检查上游结果。');
  return value;
}
