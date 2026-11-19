import {check} from '../contracts/index.mjs';
import {fileImportSchemas} from '../contracts/file-import.mjs';
import {analysisWorkflowAuthority} from './semantic-requests.mjs';

/** Dedicated deterministic import capability. It neither creates a Notebook nor
 * changes a document's file/semantic analysis binding. The data service owns
 * file bytes, connection permissions, transactions and durable operation receipts. */
export async function fileDatabaseImport(service,method,args,project,options={}){
  check(options.analysisAuthority===analysisWorkflowAuthority,'FILE_IMPORT_ROLE_FORBIDDEN','只有数据分析主 Agent 可以管理文件入库。',{},403);
  check(typeof args.sessionId==='string'&&typeof service.analysisStageIdentity==='function','ANALYSIS_IDENTITY_UNAVAILABLE','无法确认当前主会话身份，未执行入库操作。',{},403);
  const identity=await service.analysisStageIdentity(project,args.sessionId,{signal:options.signal});
  check(identity?.kind==='analysis'&&identity.ownerSessionId===args.sessionId,'FILE_IMPORT_ROLE_FORBIDDEN','当前会话不是获准的数据分析主 Agent。',{},403);
  options.signal?.throwIfAborted();
  const methods={'file.import_targets':'listFileImportTargets','file.import_database':'importProjectFileToDatabase','file.create_database':'createImportDatabase'};
  const target=methods[method];
  check(typeof service.shared?.[target]==='function','FILE_IMPORT_UNAVAILABLE','业务数据库文件导入服务尚未配置。',{},503);
  // Copy only the public contract. Host session IDs and authority symbols never
  // become model-controlled data-service input or connection credentials.
  const input=Object.fromEntries(Object.keys(fileImportSchemas[method].properties).filter(key=>Object.hasOwn(args,key)).map(key=>[key,args[key]]));
  return method==='file.import_targets'
    ? service.shared[target](project.id,{signal:options.signal})
    : service.shared[target](project.id,input,{signal:options.signal});
}
