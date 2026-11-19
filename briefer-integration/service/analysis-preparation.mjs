import {parse} from 'pgsql-ast-parser';
import {check} from '../contracts/index.mjs';
import {inferSharedDatasetOutput} from '../../integrations/briefer-extensions/python-output-contract.js';

export const analysisStageMethods=new Set(['write','run','gw.write','presentation.write','import_model','import_shared_dataset','import_dataset','publish','gw.materialize']);
const denied=()=>check(false,'ANALYSIS_MODEL_REQUIRED','当前仅可展示原表或检查原表行数。请返回主 Agent 完成语义交接并绑定模型后，再进行正式计算、制图和结论发布。',{},409);
const only=(value,keys)=>Object.keys(value??{}).every(key=>keys.includes(key));
const identifier='(?:"(?:[^"\\r\\n]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)';
const words=new Set('SELECT FROM AS COUNT ORDER BY ASC DESC NULLS FIRST LAST LIMIT OFFSET FETCH NEXT ROW ROWS ONLY'.split(' '));

// PostgreSQL AST also handles our narrow Snowflake subset after safely quoting
// identifiers and removing its database qualifier. No arbitrary SQL rewrite.
function preparationAst(sql,provider){
  if(provider!=='snowflake')return {ast:parse(sql),database:null};
  const tokens=String(sql).match(/--[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\r\n]|"")*"|[A-Za-z_][A-Za-z0-9_$]*|[0-9]+|[.*(),;]|\s+|./g)??[];
  const values=tokens.filter(t=>!/^\s|^--|^\/\*/.test(t));
  if(values.some(t=>!new RegExp(`^(?:${identifier}|[0-9]+|[.*(),;])$`).test(t)))throw Error('unsupported preparation SQL');
  const from=values.findIndex(t=>t.toUpperCase()==='FROM'),relation=[];
  const isId=t=>typeof t==='string'&&new RegExp(`^${identifier}$`).test(t);
  let end=from+1;
  while(from>=0&&isId(values[end])){relation.push(values[end++]);if(values[end]!=='.')break;end++;}
  if(from<0||relation.length>3||!relation.length)throw Error('invalid relation');
  const norm=t=>t.startsWith('"')?t.slice(1,-1).replaceAll('""','"'):t.toUpperCase();
  const database=relation.length===3?norm(relation[0]):null;
  if(database!==null)values.splice(from+1,2);
  const normalized=values.map(t=>isId(t)&&!t.startsWith('"')&&!words.has(t.toUpperCase())?`"${t.toUpperCase()}"`:t).join(' ');
  return {ast:parse(normalized),database};
}

/** A single source, original column references OR one COUNT(*), no filters,
 * joins, expressions, subqueries, custom functions, GROUP BY or write clauses. */
export function preparationSql(sql,provider='postgresql'){
  try{
    const {ast:statements,database}=preparationAst(sql,provider),ast=statements[0],table=ast?.from?.[0];
    if(statements.length!==1||ast.type!=='select'||!only(ast,['type','columns','from','limit','orderBy'])||ast.from?.length!==1||table.type!=='table'||!only(table,['type','name'])||!only(table.name,['name','schema','alias'])||!ast.columns?.length)return null;
    const ref=expr=>expr?.type==='ref'&&only(expr,['type','name','table'])&&(!expr.table||only(expr.table,['name'])&&[table.name.name,table.name.alias].includes(expr.table.name));
    const columns=ast.columns.every(column=>only(column,['expr','alias'])&&ref(column.expr));
    const count=ast.columns.length===1&&only(ast.columns[0],['expr','alias'])&&(()=>{const expr=ast.columns[0].expr;return expr?.type==='call'&&only(expr,['type','function','args'])&&only(expr.function,['name'])&&expr.function.name==='count'&&expr.args?.length===1&&expr.args[0].type==='ref'&&expr.args[0].name==='*'&&!expr.args[0].table;})();
    if(!columns&&!count)return null;
    if(ast.orderBy&&(!columns||!ast.orderBy.every(item=>only(item,['by','order','nulls'])&&ref(item.by))))return null;
    if(ast.limit&&(!only(ast.limit,['limit','offset'])||Object.values(ast.limit).some(value=>value.type!=='integer'||!Number.isSafeInteger(value.value)||value.value<0)))return null;
    return {schema:table.name.schema??null,table:table.name.name,database,kind:count?'count':'preview'};
  }catch{return null;}
}

const rawDataset=schema=>schema&&schema.source?.kind!=='model-result'&&!schema.source?.documentId&&!schema.source?.logicalCandidate&&schema.aiExcluded!==true&&schema.aiEnabled!==false;
async function datasetInput(service,project,args){
  const schema=await service.sharedSchema(project.id,args.datasetId,args.datasetVersion);
  check(rawDataset(schema)&&schema.id===args.datasetId&&schema.version===args.datasetVersion,'ANALYSIS_MODEL_REQUIRED','准备阶段仅可导入已确认的原始数据集固定版本，不能导入分析或语义模型结果。',{},409);
}
async function sqlInput(service,project,block,options){
  if(block.isFileDataSource||(!block.connectionId&&!block.dataSourceId))return denied();
  const connections=await service.connectionCatalog(project.id);
  const entry=connections.find(({connection,workspaceId})=>block.connectionId?connection.id===block.connectionId:block.dataSourceId===`platform:${workspaceId}:${connection.id}`);
  let provider,catalog;
  if(entry){
    if(![project.id,'default'].includes(entry.workspaceId)||entry.connection.aiExcluded===true||entry.connection.aiEnabled===false)return denied();
    provider=entry.connection.provider;catalog=await service.shared.getConnectionSchema(entry.workspaceId,entry.connection.id);
    check(catalog.connectionId===entry.connection.id,'ANALYSIS_SOURCE_UNAVAILABLE','源表目录与所选连接不一致，请重新读取数据来源。',{},409);
  }else{
    if(block.connectionId||block.dataSourceId?.startsWith('platform:'))return denied();
    const sources=await service.adapter.call('sources',{projectId:project.id},options);
    const source=sources.find(source=>source.id===block.dataSourceId&&!source.isFileDataSource);
    if(!source)return denied();provider=source.type;
  }
  const parsed=preparationSql(block.source,provider);
  if(!parsed)return denied();
  if(catalog){
    if(parsed.database&&parsed.database!==catalog.database)return denied();
    const schemas=(catalog.schemas??[]).filter(s=>s.aiExcluded!==true&&s.aiEnabled!==false&&(!parsed.schema||s.name===parsed.schema));
    const tables=schemas.flatMap(s=>(s.tables??[]).filter(t=>t.aiExcluded!==true&&t.aiEnabled!==false&&(!t.workspaceId||[project.id,'default'].includes(t.workspaceId))&&(t.physicalName??t.name)===parsed.table));
    if(tables.length!==1)return denied();
  }
}
async function originalBlock(service,project,block,options){
  if(block.presentation?.role==='caveat')return denied();
  if(block.language==='sql')return sqlInput(service,project,block,options);
  if(block.language!=='python')return denied();
  const outputName=inferSharedDatasetOutput(block.source);
  if(!outputName||outputName!==(block.outputName??block.dataframeName))return denied();
  const [,datasetId,version]=String(block.source).trim().match(/^# Shared dataset (ds_[A-Za-z0-9_-]+) v([1-9][0-9]*)/)??[];
  return datasetInput(service,project,{datasetId,datasetVersion:Number(version)});
}

export async function checkAnalysisPreparation(service,method,args,project,options={}){
  if(!['write','run','import_shared_dataset','presentation.write'].includes(method))return denied();
  if(args.presentation?.role==='caveat')return denied();
  if(method==='import_shared_dataset')return datasetInput(service,project,args);
  if(method==='run'&&(!args.blockId||args.scope&&args.scope!=='block'))return denied();
  let block;
  if(args.blockId){
    const doc=await service.adapter.call('read',{projectId:project.id,documentId:args.documentId},options);
    check(doc.revision===args.expectedRevision,'VERSION_CONFLICT','笔记本版本已变化，请重新读取后再提交。',{},409);
    block=doc.blocks?.find(b=>b.id===args.blockId);
    check(block,'BLOCK_NOT_FOUND','当前笔记本中找不到此单元格。',{},404);
  }
  if(method==='write')return originalBlock(service,project,{...block,...args,...(args.connectionId?{isFileDataSource:false}:{})},options);
  if(!block)return denied();
  // Role/visibility changes cannot disguise a computed result as a source table.
  await originalBlock(service,project,block,options);
  return block;
}
