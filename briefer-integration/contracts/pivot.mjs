import {chartSpecSchema, AGGREGATES} from '../../analysis-contracts/operations.mjs';
import {validate,contractError} from '../../analysis-contracts/schema.mjs';

const field={type:'string',minLength:1,maxLength:1024,description:'固定输出的真实字段 key，可用 fid: 前缀；不猜字段名。'};
export const pivotSchema={
  type:'object',additionalProperties:false,required:['rows','columns','metrics'],
  properties:{
    name:{type:'string',minLength:1,maxLength:200},
    rows:{type:'array',items:field,maxItems:4,description:'由外到内的行维度。'},
    columns:{type:'array',items:field,maxItems:4,description:'由外到内的列维度，没有列维度时传 []。'},
    metrics:{type:'array',minItems:1,maxItems:8,items:{type:'object',additionalProperties:false,required:['field','aggregate'],properties:{field:{...field,description:'真实字段 key；gw_count_fid + sum 表示输入行数，已汇总次数须用次数字段求和。'},aggregate:{type:'string',enum:AGGREGATES},label:{type:'string',minLength:1,maxLength:120}}}},
    metricAxis:{type:'string',enum:['rows','columns'],description:'指标排在行或列；新建默认 columns。'},
    sort:{type:'object',additionalProperties:false,required:['direction'],properties:{
      axis:{type:'string',enum:['rows','columns'],description:'被排序的单层维度轴；该轴必须恰好 1 个维度，对侧只能放指标。'},
      direction:{type:'string',enum:['ascending','descending','none'],description:'按对侧第一个指标升序/降序。清除排序只传 {direction:"none"}，不传 axis。'},
    },description:'仅单层行或列维度按对侧第一个指标排序；不支持交叉/嵌套维度、第二指标或并列值二级排序。省略时保留同维度、同轴、同首指标的有效旧排序；不能安全保留则报错，需明确新排序或清除。'},
    filters:chartSpecSchema.properties.filters,
    showTotals:{type:'boolean',description:'同时显示各层小计与总计；新建默认 true。'},
    allowCollapse:{type:'boolean',description:'允许手工展开/收起层级，随视图保存；新建默认 true。'},
    numberFormat:{type:'string',maxLength:80,description:'D3 数字格式，例如 ,.2f；空字符串使用默认格式。'},
  },
  description:'可手工继续编辑的 GW 多维透视视图。更新时行、列、指标完整提交，未提供的筛选和样式保持原样；支持受限单维指标排序，不设置 Top N、不截断数据。',
};
export function validatePivot(pivot){
  validate(pivotSchema,pivot,'pivot','INVALID_PIVOT');
  const key=x=>x.replace(/^fid:/,'');
  const dims=[...pivot.rows,...pivot.columns].map(key);
  if(new Set(dims).size!==dims.length)throw contractError('INVALID_PIVOT','pivot','同一维度不能重复放入行列',null);
  const metrics=pivot.metrics.map(m=>`${key(m.field)}\0${m.aggregate}`);
  if(new Set(metrics).size!==metrics.length)throw contractError('INVALID_PIVOT','pivot.metrics','同一字段和聚合不能重复',null);
  if(dims.includes('gw_count_fid'))throw contractError('INVALID_PIVOT','pivot','记录数只能作为指标',null);
  for(const m of pivot.metrics)if(key(m.field)==='gw_count_fid'&&m.aggregate!=='sum')throw contractError('INVALID_PIVOT','pivot.metrics','输入行数使用 gw_count_fid + sum',null);
  if(pivot.sort){
    const fail=message=>{throw contractError('INVALID_PIVOT','pivot.sort',message,null);};
    const {axis,direction}=pivot.sort;
    if(direction==='none'){
      if(axis!==undefined)fail('清除所有透视排序只传 {direction:"none"}，不传 axis');
    }else{
      if(!axis)fail('指标排序必须指定 rows 或 columns 轴');
      const opposite=axis==='rows'?'columns':'rows';
      if(pivot[axis].length!==1||pivot[opposite].length!==0)fail('指标排序仅支持被排轴恰好 1 个维度、对侧 0 个维度；交叉与嵌套维度不支持全局指标排序');
      if(pivot.metricAxis!==undefined&&pivot.metricAxis!==opposite)fail('排序指标必须放在被排序维度的对侧轴');
    }
  }
}
