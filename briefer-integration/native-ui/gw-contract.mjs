/** JSON-only notebook/GW boundary. Configuration belongs to the notebook block. */
export const GW_SCHEMA_VERSION = 1;
const copy = value => JSON.parse(JSON.stringify(value));
export function defaultGwConfig(input = {}, display = {}) {
  return {schemaVersion:GW_SCHEMA_VERSION,input:{producerBlockId:null,outputName:'',binding:'upstream',...input},spec:{histories:[],chartId:null},display:{height:560,collapsed:false,mode:'edit',...display}};
}
export function readGwConfig(value) {
  if (!value) return defaultGwConfig();
  if (value.schemaVersion !== GW_SCHEMA_VERSION) throw new Error('此 GW 块版本尚不支持，请先更新编辑器。');
  const config=defaultGwConfig(value.input,value.display);
  config.spec=copy(value.spec??{histories:[],chartId:null});
  if(!Array.isArray(config.spec.histories)||config.spec.histories.some(h=>typeof h!=='string'))throw new Error('GW 图表配置损坏，原始内容已保留。');
  if(!['upstream','pinned'].includes(config.input.binding))throw new Error('GW 数据绑定方式无效。');
  config.display.height=Math.min(1200,Math.max(320,Number(config.display.height)||560));
  return config;
}
export function fieldsFromColumns(columns = []) {
  const seen=new Set();
  return columns.map(column=>{
    const fid=String(column.key??column.name??'');
    if(!fid||seen.has(fid))throw new Error('结果字段标识为空或重复，请为 SQL 字段设置唯一别名。');
    seen.add(fid);
    const type=String(column.type??'text').toLowerCase();
    // Exact decimals and 64-bit integers remain text unless their producer explicitly
    // declares a safely representable number. Never infer a number from its contents.
    const numeric=/^(number|float(?:16|32|64)?|double|int(?:8|16|32)?|uint(?:8|16|32)?)$/.test(type);
    const temporal=/^(date|datetime|timestamp)/.test(type);
    const boolean=/^(bool|boolean)$/.test(type);
    return {fid,name:String(column.name??column.key),semanticType:numeric?'quantitative':temporal?'temporal':'nominal',analyticType:numeric?'measure':'dimension',dataType:numeric?'number':temporal?'date':boolean?'boolean':'text'};
  });
}
export function inputSignature(input) { return JSON.stringify([input?.binding,input?.producerBlockId,input?.outputName,input?.pinnedOutputId]); }
export function validateSpecFields(spec,fields) {
  const current=new Map(fields.map(field=>[field.fid,field]));
  for(const saved of spec?.fields??[]){
    const next=current.get(saved.fid);
    if(!next)return `输入字段 ${saved.name??saved.fid} 已不存在，请调整上游字段或重新配置图表。`;
    if(saved.dataType&&next.dataType&&saved.dataType!==next.dataType)return `输入字段 ${saved.name??saved.fid} 的类型已变化，请重新配置图表。`;
  }
  return '';
}
export function outputMatchesInput(output,input) {
  if(!output||output.kind!=='gw')return false;
  if(input.binding==='pinned')return output.outputId===input.pinnedOutputId;
  return output.name===input.outputName&&(!input.producerBlockId||output.producerBlockId===input.producerBlockId);
}
export function isEmptyLegacyV2(attrs) {
  if(attrs.renderer==='gw')return false;
  const i=attrs.input;
  return !attrs.output&&!attrs.result&&i&&!i.xAxis&&!i.yAxes?.some(a=>a.series?.some(s=>s.column))&&!i.filters?.length;
}
/** Keep every original attribute so conversion can be reversed without losing work. */
export function legacyGwConfig(attrs,columns=[]) {
  const input=attrs.input??attrs;
  const config=defaultGwConfig({outputName:input.dataframeName??attrs.dataframeName??''});
  const type=input.chartType??attrs.chartType;
  const x=input.xAxis?.name??input.rows?.[0]?.column?.name;
  const y=input.yAxes?.[0]?.series?.[0]?.column?.name??input.yAxis?.[0]?.column?.name??input.metrics?.[0]?.column?.name;
  const known=new Set(columns.map(c=>String(c.key??c.name)));
  config.spec.legacyHint={mark:String(type??'').toLowerCase().includes('line')?'line':String(type??'').toLowerCase().includes('scatter')?'point':String(type??'').toLowerCase().includes('table')?'table':'bar',...(x&&(!known.size||known.has(String(x)))?{x:String(x)}:{}),...(y&&(!known.size||known.has(String(y)))?{y:String(y)}:{})};
  return config;
}
