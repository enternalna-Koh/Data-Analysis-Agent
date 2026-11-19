import {check} from './definition.mjs';

/** Additional restriction supplied by the analysis host; it never grants access. */
export function createAnalysisSourceGuard({binding,workspaceId,readSchema}){
  if(!binding)return null;
  const deny=message=>check(false,message,'SEMANTIC_SCOPE_MISMATCH',403);
  check(binding&&['connection','dataset'].includes(binding.kind),'分析来源绑定无效。','SEMANTIC_SCOPE_MISMATCH',403);
  if(binding.kind==='connection')check(typeof binding.connectionId==='string'&&binding.connectionId&&typeof binding.database==='string'&&binding.database&&typeof binding.provider==='string'&&Object.hasOwn(binding,'connectionRevision'),'分析数据库绑定缺少完整身份。','SEMANTIC_SCOPE_MISMATCH',403);
  else check(typeof binding.datasetId==='string'&&binding.datasetId&&Number.isInteger(binding.datasetVersion)&&binding.datasetVersion>0,'分析文件绑定缺少固定版本。','SEMANTIC_SCOPE_MISMATCH',403);
  const schemas=new Map();
  const schemaFor=(id,version)=>{const key=JSON.stringify([id,version]);if(!schemas.has(key))schemas.set(key,Promise.resolve().then(()=>readSchema(id,version)));return schemas.get(key);};
  function connection(source){
    if(binding.kind!=='connection'||source.connectionId!==binding.connectionId||source.database!==binding.database||!Object.hasOwn(source,'connectionRevision')||source.connectionRevision!==binding.connectionRevision||(source.provider!==undefined&&source.provider!==binding.provider))deny('模型或任务来自另一数据库或连接版本，不能在当前分析范围读取。');
  }
  async function dataset(id,version,seen=new Set()){
    if(typeof id!=='string'||!id||!Number.isInteger(version)||version<1)deny('模型或任务缺少可核验的固定数据版本。');
    const key=JSON.stringify([id,version]);
    if(seen.has(key)||seen.size>=16)deny('模型数据血缘异常，不能证明属于当前分析来源。');
    seen.add(key);
    const schema=await schemaFor(id,version);
    if(!schema||schema.id!==id||schema.version!==version||![workspaceId,'default'].includes(schema.workspaceId))deny('模型数据不属于当前工作区或固定版本。');
    if(binding.kind==='dataset'&&id===binding.datasetId&&version===binding.datasetVersion){
      if(schema.workspaceId!==workspaceId)deny('分析文件不属于当前工作区。');return;
    }
    const source=schema.source;
    if(source?.connectionId){connection(source);return;}
    if(source?.kind==='model-result'&&source.datasetId)return dataset(source.datasetId,source.datasetVersion,seen);
    deny('模型数据没有匹配当前分析来源的完整血缘；请重新创建模型。');
  }
  async function run(value){
    if(value.workspaceId!==workspaceId)deny('语义任务不属于当前分析工作区。');
    if(value.connectionId){connection({...value.source,connectionId:value.connectionId});return;}
    if(value.source?.provider==='dataset')return dataset(value.source.datasetId,value.source.datasetVersion);
    deny('语义任务缺少可核验的分析来源。');
  }
  const model=value=>dataset(value.datasetId,value.datasetVersion);
  async function filter(values,verify){
    const accepted=await Promise.all(values.map(async value=>{try{await verify(value);return value;}catch(error){if(error.code==='SEMANTIC_SCOPE_MISMATCH')return null;throw error;}}));
    return accepted.filter(Boolean);
  }
  return {connection,dataset,run,model,filter};
}
