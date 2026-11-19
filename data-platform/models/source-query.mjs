import {parse,toSql} from 'pgsql-ast-parser';
import {quoteIdentifier as q} from '../service/columns.mjs';
import {checkModel} from './definition.mjs';
import {requireDataset,requireWorkspace} from '../contracts/index.mjs';
const functions=new Set(['sum','avg','min','max','count','abs','round','ceil','ceiling','floor','lower','upper','length','trim','btrim','ltrim','rtrim','substring','substr','replace','concat','coalesce','nullif','greatest','least','date_trunc','date_part','to_char']);
const expressions=new Set(['ref','integer','numeric','string','boolean','null','binary','unary','call','cast','case','list','ternary']);
const casts=new Set(['text','varchar','numeric','decimal','int','integer','bigint','float','double precision','real','boolean','date','timestamp','timestamptz']);
const invalid=message=>checkModel(false,message,'INVALID_MODEL_SQL');
/** Parse and rebuild one SELECT over a versioned source; never execute the input SQL verbatim. */
export function compileSourceQuery(sourceSql,schema){
  const base=`select ${schema.columns.map(c=>`${q(c.physicalName??c.name)} as ${q(c.name)}`).join(',')} from ${q(schema.physicalSchema)}.${q(schema.physicalTable)}`;
  if(sourceSql===undefined)return base;
  if(typeof sourceSql!=='string'||!sourceSql.trim()||sourceSql.length>20000)invalid('SQL 须为 1–20000 字符');
  let statements;try{statements=parse(sourceSql);}catch{invalid('SQL 语法有误，请使用 SELECT … FROM source');}
  if(statements.length!==1||statements[0].type!=='select')invalid('仅支持一条 SELECT 查询');
  const ast=statements[0];
  for(const key of Object.keys(ast))if(!['type','columns','from','where','groupBy','having','orderBy','limit','distinct'].includes(key))invalid('查询包含暂不支持的 SQL 子句');
  if(ast.from?.length!==1||ast.from[0].type!=='table'||ast.from[0].name.name!=='source'||ast.from[0].name.schema||Object.keys(ast.from[0]).some(k=>!['type','name'].includes(k)))invalid('请从 source 查询；source 对应所选表的固定版本，暂不支持跨表 JOIN');
  let nodes=0;
  function walk(node){
    if(!node||typeof node!=='object')return;
    if(++nodes>2000)invalid('查询过于复杂');
    if(Array.isArray(node)){node.forEach(walk);return;}
    if(node.type&&!expressions.has(node.type))invalid(`暂不支持 SQL 表达式：${node.type}`);
    if(node.type==='call'&&(node.function.schema||!functions.has(node.function.name)||node.over||node.withinGroup||node.filter))invalid('查询使用了不支持的函数或窗口表达式');
    if(node.type==='cast'&&(node.to.schema||!casts.has(node.to.name)))invalid('不支持此类型转换');
    if(node.type==='ref'&&node.table?.schema)invalid('不能引用其他数据库或 Schema');
    if(node.op&&!['+','-','*','/','%','^','=','!=','<>','>','<','>=','<=','AND','OR','NOT','LIKE','NOT LIKE','ILIKE','NOT ILIKE','IN','NOT IN','IS NULL','IS NOT NULL','IS TRUE','IS FALSE','IS NOT TRUE','IS NOT FALSE','BETWEEN','NOT BETWEEN','||'].includes(node.op))invalid('不支持此 SQL 运算符');
    Object.values(node).forEach(walk);
  }
  for(const [key,value] of Object.entries(ast))if(!['type','from'].includes(key))walk(value);
  return `with source as (${base}) ${toSql.statement(ast)}`;
}
const typeOf=oid=>[20,21,23,700,701,1700].includes(oid)?'number':oid===16?'boolean':[1082,1114,1184].includes(oid)?'date':'text';
export async function readModelSource(data,input){
  requireWorkspace(input.workspaceId);requireDataset(input.datasetId);
  checkModel(Number.isInteger(input.datasetVersion)&&input.datasetVersion>0,'需要固定的数据版本');
  const schema=await data.schema(input.datasetId,input.datasetVersion);
  checkModel([input.workspaceId,'default'].includes(schema.workspaceId),'数据集不属于当前工作区','MODEL_SCOPE_MISMATCH',403);
  return {schema,sql:compileSourceQuery(input.sourceSql,schema)};
}
export async function queryModelSource(data,input){
  const {schema,sql}=await readModelSource(data,input),limit=input.limit??100,offset=input.offset??0;
  checkModel(Number.isInteger(limit)&&limit>=1&&limit<=1000&&Number.isInteger(offset)&&offset>=0,'无效的预览分页');
  const client=await data.pool.connect();
  try{
    await client.query('begin read only');await client.query("set local statement_timeout='5000ms'");await client.query('set local search_path=pg_catalog');
    const count=await client.query(`select count(*) as total from (${sql}) as result`);
    const result=await client.query(`select * from (${sql}) as result limit $1 offset $2`,[limit,offset]);
    const columns=result.fields.map(f=>({name:f.name,type:typeOf(f.dataTypeID)}));
    checkModel(columns.length>0&&columns.length<=200&&new Set(columns.map(c=>c.name)).size===columns.length,'查询列须为 1–200 个且名称唯一，请为同名列设置别名');
    const rows=result.rows.map(row=>Object.fromEntries(columns.map(c=>[c.name,row[c.name]===null?null:c.type==='number'?Number(row[c.name]):row[c.name]])));
    await client.query('commit');return {datasetId:schema.id,datasetVersion:schema.version,columns,rows,rowCount:Number(count.rows[0].total),offset,limit,hasMore:offset+rows.length<Number(count.rows[0].total)};
  }catch(e){await client.query('rollback');if(!e.status){e.status=400;e.code='MODEL_SQL_ERROR';if(e.message.includes('statement timeout'))e.message='查询超过 5 秒，请缩小查询范围';}throw e;}finally{client.release();}
}
