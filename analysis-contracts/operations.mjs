import { validate, contractError } from './schema.mjs';

const str = (description, examples) => ({type:'string',minLength:1,maxLength:4096,description,...(examples ? {examples} : {})});
const enumOf = (values, description) => ({type:'string',enum:values,description,examples:[values[0]]});
const array = (items, options={}) => ({type:'array',items,...options});
const object = (properties, required=[], options={}) => ({type:'object',properties,required,additionalProperties:false,...options});
const union = (...oneOf) => ({oneOf});
const nullable = schema => union(schema,{type:'null'});
const scalar = union({type:'string'},{type:'number'},{type:'boolean'},{type:'null'});
export const SORT_VALUES = ['ascending','descending','none'];
export const STACK_VALUES = ['stack','normalize','none'];
export const AGGREGATES = ['sum','count','max','min','mean','median','variance','stdev','distinctCount'];
export const MARK_VALUES = ['auto','bar','line','area','point','circle','square','tick','rect','arc','text','boxplot','table'];
export const CHANNELS = {x:'columns',y:'rows',color:'color',size:'size',shape:'shape',text:'text',details:'details'};
const fid = str('字段 ID；查询中使用 f1，图表引用优先使用 fid:f1。请先 inspect 获取实际 ID。',['fid:f1']);
const sort = enumOf(SORT_VALUES,'GW 图表排序，不是字段值的字典/日期排序。分类轴 x.sort 按 y 度量给 x 分类排序，y.sort 则按对轴值排序；月份按时间顺序通常省略 sort。顶层 sort 保留兼容映射到最后一个 y 度量，不能用它要求月份顺序。查询结果按列值排序请使用 query.workflow 的 sort 步骤。');
const field = union(fid,object({field:fid,aggregate:enumOf(AGGREGATES,'聚合函数'),sort,timeUnit:enumOf(['year','quarter','month','week','day','hour','minute','second','iso_year','iso_week'],'日期粒度')},['field']));
const channel = union(field.oneOf[0],field.oneOf[1],array(field,{maxItems:256}));
const bounds = array(nullable({type:'number'}),{minItems:2,maxItems:2,description:'恰好 [下界,上界]，null 表示无界；时间使用毫秒时间戳。',examples:[[120,null]]});
const filter = {
  oneOf: ['oneOf','notIn','range','timeRange'].map(key => object({field:fid,[key]:key.endsWith('Range')||key==='range'?bounds:array(scalar)},['field',key])),
  description:'图表筛选：field 加且只加 oneOf / notIn / range / timeRange。不要使用查询的 fid/rule 格式。',
  examples:[{field:'fid:f3',range:[120,null]}]
};
const computedBase = {name:str('计算字段名称'),analyticType:enumOf(['measure','dimension'],'字段类别')};
const computed = {oneOf:[
  object({...computedBase,expr:str('SQL 表达式。中文、空格等字段名用双引号引用；例如 sum("不良数") / sum("产量") * 100。',['sum("不良数") / sum("产量") * 100'])},['name','expr']),
  object({...computedBase,bin:object({field:fid,count:{type:'integer',minimum:1}},['field'])},['name','bin']),
  object({...computedBase,log:object({field:fid,base:{type:'number',exclusiveMinimum:0}},['field'])},['name','log'])
]};
const common = {name:str('图表标题'),mark:enumOf(MARK_VALUES,'图形'),...Object.fromEntries(Object.keys(CHANNELS).map(k=>[k,channel])),filters:array(filter),sort,limit:{type:'integer',minimum:-1,description:'-1 不限；其他值为非负整数。'},stack:enumOf(STACK_VALUES,'堆叠方式；不接受布尔值。')};
export const chartSpecSchema = object({...common,...Object.fromEntries(['opacity','theta','radius','longitude','latitude','geoId'].map(k=>[k,channel])),computed:array(computed,{maxItems:256}),aggregate:{type:'boolean'}},[],{
  description:'分析接口的简洁图表配置。只接受列出的字段；完整 IChart、config/layout 等内部格式不能作为工具参数。',
  examples:[{name:'各产线产量',mark:'bar',x:{field:'fid:f1',sort:'descending'},y:{field:'fid:f3',aggregate:'sum'},filters:[{field:'fid:f3',range:[120,null]}]}]
});
export const chartChangesSchema = object({...common,...Object.fromEntries([...Object.keys(CHANNELS),'filters'].map(k=>[k,nullable(common[k])]))},[],{
  description:'增量修改。未提供的配置保留；通道或 filters 设 null / [] 清空。sort 与 stack 取值同创建接口。',examples:[{x:{field:'fid:f1',sort:'descending'},stack:'none',filters:[{field:'fid:f3',range:[120,null]}]}]
});
const queryRule = {oneOf:[
  ...['range','temporal range'].map(type=>object({type:{const:type,type:'string'},value:bounds,...(type==='temporal range'?{offset:{type:'number'},format:str('日期格式')}: {})},['type','value'])),
  ...['one of','not in'].map(type=>object({type:{const:type,type:'string'},value:array(scalar)},['type','value'])),
  object({type:{type:'string',const:'regexp'},value:str('正则表达式'),caseSensitive:{type:'boolean'}},['type','value'])
]};
const expression = object({op:enumOf(['bin','log2','log10','one','binCount','dateTimeDrill','dateTimeFeature','log','paint','expr'],'GW 计算操作'),as:str('输出字段 ID'),num:{type:'number'},params:array(object({type:enumOf(['field','value','expression','constant','format','offset','map','sql','newmap','displayOffset'],'表达式参数类别'),value:{}},['type','value']))},['op','as','params']);
const queryView = {oneOf:[
  object({op:{type:'string',const:'raw'},fields:array(str('字段 ID'))},['op','fields']),
  object({op:{type:'string',const:'aggregate'},groupBy:array(str('分组字段 ID')),measures:array(object({field:str('原始字段 ID；agg=expr 时为引用字段 ID 的 SQL 表达式，例如 sum(f4)/sum(f3)*100。查询数据以 ID 为键，不能在这里使用中文显示名。'),agg:enumOf([...AGGREGATES,'expr'],'聚合函数'),asFieldKey:str('结果列名'),format:str('格式'),offset:{type:'number'}},['field','agg','asFieldKey']))},['op','groupBy','measures']),
  object({op:{type:'string',const:'fold'},foldBy:array(str('折叠字段 ID')),newFoldKeyCol:str('输出名称列'),newFoldValueCol:str('输出值列')},['op','foldBy','newFoldKeyCol','newFoldValueCol']),
  object({op:{type:'string',const:'bin'},binBy:str('字段 ID'),newBinCol:str('输出列'),binSize:{type:'number',exclusiveMinimum:0}},['op','binBy','newBinCol','binSize'])
]};
const queryStep = {oneOf:[
  object({type:{type:'string',const:'filter'},filters:array(object({fid:str('原始字段 ID，例如 f3'),rule:nullable(queryRule)},['fid','rule']))},['type','filters']),
  object({type:{type:'string',const:'transform'},transform:array(object({key:str('输出字段 ID'),expression},['key','expression']))},['type','transform']),
  object({type:{type:'string',const:'view'},query:array(queryView)},['type','query']),
  object({type:{type:'string',const:'sort'},by:array(str('当前结果列的 ID 或别名'),{minItems:1,examples:[['total']]}),sort:enumOf(['ascending','descending'],'查询排序方向；不接受 asc/desc。')},['type','by','sort'])
]};
export const querySchema = object({workflow:array(queryStep,{maxItems:64}),limit:{type:'integer',minimum:0,description:'0 表示按调用方上限；DSH 工具最多 500 行。'},offset:{type:'integer',minimum:0},tag:str('计算请求标签')},['workflow'],{
  description:'GW workflow 查询。图表筛选用 field/range，查询筛选用 fid/rule；排序 by 必须是数组。',
  examples:[{workflow:[{type:'filter',filters:[{fid:'f3',rule:{type:'range',value:[120,null]}}]},{type:'view',query:[{op:'aggregate',groupBy:['f1'],measures:[{field:'f3',agg:'sum',asFieldKey:'total'}]}]},{type:'sort',by:['total'],sort:'descending'}],limit:100}]
});
export const payloadSchemas = {create:{key:'spec',schema:chartSpecSchema,code:'INVALID_CHART'},update:{key:'changes',schema:chartChangesSchema,code:'INVALID_CHART'},query:{key:'query',schema:querySchema,code:'INVALID_QUERY'}};

function validateBounds(value, path, code) {
  if (value[0] !== null && value[1] !== null && value[0] > value[1]) throw contractError(code,path,'下界不能大于上界',value,[120,null]);
}
export function validatePayload(method,args) {
  const contract=payloadSchemas[method]; if(!contract)return;
  const {key,schema,code}=contract, value=args?.[key]; validate(schema,value,key,code);
  if(method==='query') {
    value.workflow.forEach((step,i)=>{
      if(step.type==='filter') step.filters.forEach((f,j)=>{if(['range','temporal range'].includes(f.rule?.type))validateBounds(f.rule.value,`query.workflow[${i}].filters[${j}].rule.value`,code);});
      if(step.type==='transform') step.transform.forEach((t,j)=>{
        if(t.key!==t.expression.as)throw contractError(code,`query.workflow[${i}].transform[${j}].key`,'必须与 expression.as 相同',t.key,t.expression.as);
      });
    });
  } else {
    value.filters?.forEach((f,i)=>{if(f.range||f.timeRange)validateBounds(f.range??f.timeRange,`${key}.filters[${i}].${f.range?'range':'timeRange'}`,code);});
    value.computed?.forEach((c,i)=>{if(c.log?.base===1)throw contractError(code,`${key}.computed[${i}].log.base`,'对数底数不能为 1',1,10);});
  }
}
