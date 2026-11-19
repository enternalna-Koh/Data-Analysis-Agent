import {parseDocument,stringify} from 'yaml';
import {modelYaml,readModelYaml} from '../models/yaml.mjs';
import {readCandidateYaml} from '../semantic/yaml.mjs';

export const sourceKey=source=>!source?null:source.remote
  ?JSON.stringify(['remote',source.connectionId,source.databaseName,source.physicalSchema,source.physicalTable])
  :JSON.stringify(['dataset',source.id,source.currentVersion]);
export const defaultDescription=source=>source?`基于数据表 ${[source.physicalSchema,source.physicalTable??source.name].filter(Boolean).join('.')} 创建的模型。`:'';
export const blankSourceForm=source=>({mode:'table',source:source??null,sql:'SELECT *\nFROM source',name:source?.name??'',description:defaultDescription(source),importDimensions:true,importDescriptions:true});
export function selectFormSource(form,source){
  return {...form,source,mode:source.remote?'table':form.mode,
    name:!form.name||form.name===form.source?.name?source.name:form.name,
    description:!form.description||form.description===defaultDescription(form.source)?defaultDescription(source):form.description};
}
const countName=columns=>{let name='记录数';while(columns.some(c=>c.name===name))name='_'+name;return name;};

/** Only reads metadata/query output. Creation returns an editable draft, never a saved model. */
export async function createSourceDraft({api,projectId,semanticProjectId,form}){
  if(!form.source||!form.name.trim())throw new Error('请选择数据表并填写模型名称。');
  let source=form.source,text;
  if(source.remote){
    if(form.mode!=='table')throw new Error('远端 SQL 来源暂不支持，请选择数据表。');
    const found=await api.workflow(projectId,semanticProjectId,{action:'discover',connectionId:source.connectionId});
    if(found.connection.id!==source.connectionId||found.catalog.database!==source.databaseName)throw new Error('数据连接已变化，请重新选择数据表。');
    const table=found.catalog.schemas.find(s=>s.name===source.physicalSchema)?.tables.find(t=>(t.physicalName??t.name)===source.physicalTable);
    if(!table)throw new Error('数据表已不在当前连接目录中，请刷新后重新选择。');
    source={...source,columns:table.columns,currentVersion:found.connection.revision};
    const candidate={type:'semantic_candidate',name:form.name.trim(),description:form.description,
      base:{schema:source.physicalSchema,table:table.name,alias:'base'},grain:[],joins:[],
      dimensions:form.importDimensions===false?[]:table.columns.map(c=>({name:c.name,field:{table:'base',column:c.name},...(form.importDescriptions!==false&&c.description?{description:c.description}:{})})),
      measures:[{name:countName(table.columns),aggregate:'count',description:'来源数据表的记录数量。',unit:'行'}],questions:[],businessDefinitions:''};
    const doc=parseDocument(stringify(candidate,{lineWidth:100}));
    doc.contents.items.find(pair=>pair.key.value==='grain').key.commentBefore=' 请通过真实查询确认记录粒度，再填写唯一标识字段。';
    doc.get('dimensions',true).items.forEach((item,i)=>{item.commentBefore=` 数据类型：${table.columns[i].type}`;});
    text=doc.toString({lineWidth:100});
  }else{
    const scoped=await api.catalog(projectId,semanticProjectId);
    if(!scoped.datasets.some(d=>d.id===source.id))throw new Error('数据表不属于当前项目来源。');
    const schema=await api.schema(source.id,source.currentVersion);
    const definition={datasetId:source.id,datasetVersion:schema.version,...(form.mode==='query'?{sourceSql:form.sql}:{})};
    const columns=form.mode==='query'?(await api.modelRequest(projectId,'source',{...definition,semanticProjectId,limit:1})).columns:schema.columns;
    source={...source,columns,currentVersion:schema.version};
    const dimensionDescriptions=form.importDimensions===false||form.importDescriptions===false?{}:Object.fromEntries(columns.filter(c=>typeof c.description==='string'&&c.description.trim()).map(c=>[c.name,c.description]));
    text=modelYaml({...definition,name:form.name.trim(),description:form.description,dimensions:form.importDimensions===false?[]:columns.map(c=>c.name),dimensionDescriptions,measures:[{name:countName(columns),aggregate:'count'}]});
  }
  return {name:form.name.trim(),text,sourceKind:source.remote?'remote':'dataset',origin:{...form,source}};
}

export function readSourceDraft(text,origin){
  if(!origin?.source?.remote)return readModelYaml(text);
  const candidate=readCandidateYaml(text),source=origin.source;
  if(candidate.base?.schema!==source.physicalSchema||![source.physicalTable,source.name].includes(candidate.base?.table))throw new Error('草稿来源与所选数据表不一致，请重新选择数据表。');
  if(typeof candidate.name!=='string'||!candidate.name.trim())throw new Error('请填写模型名称。');
  if(!Array.isArray(candidate.dimensions)||!Array.isArray(candidate.measures)||!Array.isArray(candidate.grain)||!Array.isArray(candidate.joins))throw new Error('dimensions、measures、grain 和 joins 必须为数组。');
  const fields=new Set(source.columns.map(c=>c.name));
  const aliases=new Set([candidate.base.alias,...candidate.joins.map(j=>j.relation?.alias)]);
  const checkField=field=>{
    if(!field||typeof field.column!=='string'||!aliases.has(field.table))throw new Error('字段引用必须指定已声明的表别名和字段名称。');
    if(field.table===candidate.base.alias&&!fields.has(field.column))throw new Error(`字段「${field.column}」不在来源表中。`);
  };
  for(const dimension of candidate.dimensions){
    if(!dimension||typeof dimension.name!=='string'||!dimension.name.trim())throw new Error('每个维度需要名称与字段引用。');
    checkField(dimension.field);
  }
  const expression=value=>{if(value&&typeof value==='object'){if('column' in value)checkField(value);else{expression(value.left);expression(value.right);}}};
  for(const measure of candidate.measures)expression(measure?.expression);
  for(const join of candidate.joins)checkField(join.left);
  for(const key of candidate.grain)if(!fields.has(key))throw new Error(`粒度字段「${key}」不在来源表中。`);
  return candidate;
}

export function draftForSource(entries,source){
  const key=sourceKey(source);
  const matches=Object.values(entries).filter(e=>key&&sourceKey(e.origin?.source??e.form?.source)===key);
  return matches.find(e=>!e.form)??matches[0];
}
