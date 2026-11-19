import {checkModel} from './definition.mjs';

export function normalizeProjectSource(value){
  checkModel(value&&typeof value==='object','请为项目选择一个数据库或文件。','PROJECT_SOURCE_REQUIRED');
  const field={connection:'connectionId',file:'fileId',dataset:'datasetId'}[value.kind];
  checkModel(field&&typeof value[field]==='string'&&value[field].length>0,'无效的项目数据源。','INVALID_PROJECT_SOURCE');
  return {kind:value.kind,[field]:value[field]};
}
export const sameProjectSource=(a,b)=>!!a&&!!b&&a.kind===b.kind&&a[{connection:'connectionId',file:'fileId',dataset:'datasetId'}[a.kind]]===b[{connection:'connectionId',file:'fileId',dataset:'datasetId'}[b.kind]];

/** Resolve fixed-version lineage, never the database used to store a snapshot. */
export async function datasetOrigin(data,workspaceId,datasetId,version,seen=new Set()){
  const key=`${datasetId}:${version??'latest'}`;
  checkModel(!seen.has(key)&&seen.size<16,'数据来源链异常。','PROJECT_SOURCE_INVALID');seen.add(key);
  const schema=await data.schema(datasetId,version);
  checkModel([workspaceId,'default'].includes(schema.workspaceId),'数据集不属于当前工作区。','MODEL_SCOPE_MISMATCH',403);
  if(schema.source?.connectionId)return {kind:'connection',connectionId:schema.source.connectionId};
  if(schema.fileId)return {kind:'file',fileId:schema.fileId};
  if(schema.source?.kind==='model-result'&&schema.source.datasetId)return datasetOrigin(data,workspaceId,schema.source.datasetId,schema.source.datasetVersion,seen);
  if(schema.workspaceId==='default')return {kind:'connection',connectionId:'builtin-postgres'};
  return {kind:'dataset',datasetId:schema.id};
}

export async function datasetMatchesProject(data,workspaceId,source,datasetId,version){
  const origin=await datasetOrigin(data,workspaceId,datasetId,version);
  if(source?.kind==='dataset'&&source.datasetId===datasetId)return true;
  // The built-in connection owns the local catalog, including imported files.
  if(source?.kind==='connection'&&source.connectionId==='builtin-postgres')return true;
  return sameProjectSource(source,origin);
}
