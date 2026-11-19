import {parseDocument, stringify, LineCounter} from 'yaml';
import {validateModel, checkModel} from './definition.mjs';

const allowed=(value,keys,label)=>{
  checkModel(value&&typeof value==='object'&&!Array.isArray(value),`${label} 必须是对象`);
  for(const key of Object.keys(value))checkModel(keys.includes(key),`${label} 不支持字段「${key}」，请勿加入尚未支持的配置`);
};
export function modelYaml(model,source) {
  return stringify({...(model?.id?{id:model.id}:{}),name:model?.name??'新建模型',description:model?.description??'',
    ...(model?.businessDefinitions===undefined?{}:{businessDefinitions:model.businessDefinitions}),
    source:{dataset_id:model?.datasetId??source?.id??'',version:model?.datasetVersion??source?.currentVersion??1,...(model?.sourceSql===undefined?{}:{query:model.sourceSql})},
    dimensions:(model?.dimensions??[]).map(name=>Object.hasOwn(model?.dimensionDescriptions??{},name)?{name,description:model.dimensionDescriptions[name]}:name),measures:model?.measures??[{name:'记录数',aggregate:'count'}]}, {lineWidth:90});
}
export function readModelYaml(text,model) {
  checkModel(typeof text==='string'&&text.length<=100000,'模型 YAML 最多 100000 字符');
  const doc=parseDocument(text,{lineCounter:new LineCounter(),uniqueKeys:true});
  if(doc.errors.length)throw new Error(doc.errors[0].message);
  const data=doc.toJS({maxAliasCount:0});
  allowed(data,['id','name','description','businessDefinitions','source','dimensions','measures'],'模型');
  checkModel(model?.id?data.id===model.id:data.id===undefined,'模型 id 不能修改；新建模型由服务生成 id');
  allowed(data.source,['dataset_id','version','query'],'source');
  checkModel(Array.isArray(data.dimensions),'dimensions 必须是维度数组');
  const descriptions=[];
  const dimensions=data.dimensions.map(d=>{
    if(typeof d==='string')return d;
    allowed(d,['name','description'],'维度');
    checkModel(typeof d.name==='string'&&d.name.trim(),'维度需要字段名称');
    if(d.description!==undefined){checkModel(typeof d.description==='string'&&d.description.length<=2000,'字段说明最多 2000 字符');descriptions.push([d.name,d.description]);}
    return d.name;
  });
  checkModel(Array.isArray(data.measures),'measures 必须是指标数组');
  for(const measure of data.measures)allowed(measure,['name','aggregate','field','description','unit'],'指标');
  return {name:data.name,description:data.description??'',...(data.businessDefinitions===undefined?{}:{businessDefinitions:data.businessDefinitions}),datasetId:data.source.dataset_id,datasetVersion:data.source.version,...(data.source.query===undefined?{}:{sourceSql:data.source.query}),dimensions,...(descriptions.length?{dimensionDescriptions:Object.fromEntries(descriptions)}:{}),measures:data.measures};
}
export function validateModelYaml(text,model,schema,workspaceId) {
  const input=readModelYaml(text,model);
  return validateModel({...input,workspaceId},schema);
}
export function formatModelYaml(text,model) {
  readModelYaml(text,model);
  return parseDocument(text).toString({lineWidth:90});
}

/** Only local drafts are persisted here. Database writes happen exclusively through saveModel. */
export function modelDraftStore(projectId,storage=globalThis.localStorage) {
  const key=`data-browser:model-drafts:v1:${projectId}`;
  return {
    read() {
      try {const rows=JSON.parse(storage.getItem(key)||'[]');return Array.isArray(rows)?rows.filter(r=>r&&typeof r.key==='string'&&typeof r.text==='string'&&r.text.length<=100000&&typeof r.clean==='string'&&(!r.model||r.model.workspaceId===projectId)):[];}catch{return [];}
    },
    write(entries) {storage.setItem(key,JSON.stringify(Object.values(entries).filter(e=>!e.model||e.text!==e.clean)));},
  };
}
