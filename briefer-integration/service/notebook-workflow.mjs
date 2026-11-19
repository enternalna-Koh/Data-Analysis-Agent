import {createHash} from 'node:crypto';
import {check} from '../contracts/index.mjs';
export function outputFields(columns) {
  return columns.map(column=>{
    const fid=String(column.key??column.name),type=String(column.type??'text').toLowerCase();
    const numeric=/^(number|float(?:16|32|64)?|double|int(?:8|16|32)?|uint(?:8|16|32)?)$/.test(type),temporal=/^(date|datetime|timestamp)/.test(type),boolean=/^(bool|boolean)$/.test(type);
    return {fid,name:String(column.name??fid),semanticType:numeric?'quantitative':temporal?'temporal':'nominal',analyticType:numeric?'measure':'dimension',dataType:numeric?'number':temporal?'date':boolean?'boolean':'text'};
  });
}
export async function readCompleteOutput(adapter,wire,options={}) {
  const first=await adapter.call('outputs.read',{projectId:wire.projectId,documentId:wire.documentId,outputId:wire.outputId,offset:0,limit:500},options);
  const summary=first.summary??first;
  check(summary.completeness==='complete'&&!summary.truncated,'INCOMPLETE_RESULT','输入结果不完整，请在上游汇总或缩小查询范围后重新运行。',{},409);
  check(!summary.duplicateColumns,'DUPLICATE_COLUMNS','请为重复列设置不同名称后再创建图表。',{},409);
  check(Number.isInteger(summary.rowCount)&&summary.rowCount>=0&&summary.rowCount<=20000,'RESULT_TOO_LARGE','GW 输入上限为 20,000 行，请先在 SQL/Python 中汇总。',{},413);
  const rows=[...(first.rows??[])];
  for(let offset=rows.length;offset<summary.rowCount;offset+=500){
    const page=await adapter.call('outputs.read',{projectId:wire.projectId,documentId:wire.documentId,outputId:wire.outputId,offset,limit:500},options);
    check((page.summary?.outputId??page.outputId??summary.outputId)===summary.outputId,'OUTPUT_CHANGED','输入结果引用已变化。',{},409);
    rows.push(...page.rows);
  }
  check(rows.length===summary.rowCount,'INCOMPLETE_RESULT','读取的结果行数与固定快照不一致。',{},409);
  return {summary,rows,fields:outputFields(summary.columns??first.columns??[])};
}
export async function resolveBinding(adapter,wire,input,options) {
  check(input&&typeof input.producerBlockId==='string'&&typeof input.outputName==='string','INVALID_INPUT','请选择上游单元格的输出。');
  if(input.binding==='pinned'){
    const value=await readCompleteOutput(adapter,{...wire,outputId:input.pinnedOutputId},options);
    check(value.summary.producerBlockId===input.producerBlockId&&value.summary.name===input.outputName,'INPUT_MISMATCH','固定结果与声明的上游输出不一致。',{},409);
    return value;
  }
  const catalog=await adapter.call('outputs.list',{projectId:wire.projectId,documentId:wire.documentId},options);
  const current=(catalog.outputs??catalog).filter(output=>output.stale===false&&output.producerBlockId===input.producerBlockId&&(output.name??output.outputName)===input.outputName);
  check(current.length,'OUTPUT_NOT_FOUND','上游还没有对应的结果，请先运行上游单元格。',{},409);
  const output=current.find(output=>['explicit-python','sql-result'].includes(output.outputOwnershipHint));
  check(output,'UNVERIFIED_INPUT','此输出尚未确认归属该单元格；请为 Python 块设置 outputName 并重新运行，或显式固定所选历史结果。',{},409);
  return readCompleteOutput(adapter,{...wire,outputId:output.outputId},options);
}
export function createGwConfig(engine,args,fields=[],existing=null) {
  const chartId='chart_'+createHash('sha256').update(`${args.documentId}:${args.operationId}`).digest('hex').slice(0,24);
  let spec=args.spec??{histories:[],chartId:null};
  if(args.chart){const created=engine.createChart(args.chart,fields,chartId);spec={histories:[created.history],chartId,fields};}
  if(args.pivot){
    check(!existing||['producerBlockId','outputName','binding','pinnedOutputId'].every(key=>existing.input[key]===args.input[key]),'PIVOT_INPUT_CHANGED','修改透视视图不能更换整个块的数据来源；请保留 input，使用另一数据源时新增块。',{},409);
    const histories=[...(existing?.spec.histories??[])];
    const selected=args.chartId??existing?.spec.chartId;
    let index=histories.findIndex(history=>engine.readHistory(history).visId===selected);
    check(!args.chartId||index>=0,'PIVOT_NOT_FOUND','找不到指定透视视图。',{},404);
    if(index>=0&&engine.readHistory(histories[index]).config.geoms[0]!=='table'){
      check(!args.chartId,'NOT_A_PIVOT','指定视图不是透视表；省略 chartId 可新增透视视图。');index=-1;
    }
    const id=index>=0?engine.readHistory(histories[index]).visId:chartId;
    const created=engine.createPivot(args.pivot,fields,id,index>=0?histories[index]:undefined);
    if(index>=0)histories[index]=created.history;else histories.push(created.history);
    spec={histories,chartId:id,fields};
  }
  for(const history of spec.histories??[])engine.validateHistory(history);
  return {schemaVersion:1,input:args.input,spec:{...spec,fields:spec.fields??fields},display:{height:560,collapsed:false,mode:args.chart?'view':'edit',...(args.pivot?existing?.display:{}),...args.display}};
}
export function checkOutputBinding(binding,summary,{materialize=false}={}) {
  check(binding.output?.outputId===summary.outputId,'INPUT_MISMATCH','结果不属于此 GW 单元格当前版本的输入。',{},409);
  const input=binding.gw?.input;
  check(input&&input.producerBlockId===summary.producerBlockId&&input.outputName===summary.name,'INPUT_MISMATCH','结果与单元格声明的上游输出不一致。',{},409);
  if(input.binding==='pinned')check(input.pinnedOutputId===summary.outputId,'INPUT_MISMATCH','结果与固定输入版本不一致。',{},409);
  if(materialize)check(!binding.stale&&!binding.output.stale,'STALE_INPUT','上游已修改，请重新运行此图表后输出数据。',{},409);
}
export function nativeConnection(connection,workspaceId) {
  const id=`platform:${workspaceId}:${connection.id}`;
  return {config:{type:connection.provider==='builtin-postgres'?'psql':connection.provider,data:{id,name:connection.name,isDemo:false,isDefault:false,connStatus:'online',lastConnection:null,workspaceId}},structure:{status:'success',schemas:{}},integration:{workspaceId,connectionId:connection.id}};
}
