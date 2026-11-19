import {check} from '../contracts/index.mjs';
import {analysisWorkflowAuthority,requestDigest} from './semantic-requests.mjs';
import {notebookFileName} from './project-files.mjs';
import {inferSharedDatasetOutput} from '../../integrations/briefer-extensions/python-output-contract.js';

const reject=()=>check(false,'FILE_ANALYSIS_SOURCE_REQUIRED','当前是固定项目文件分析；不能导入数据库/语义模型或执行外部连接 SQL。请为数据库分析建立独立会话。',{},409);
const externalSql=block=>block.language==='sql'&&(block.isFileDataSource!==true||!!block.connectionId||!!block.dataSourceId);
const reply=row=>({...row,mode:'project-file',nextAction:'delegate_notebook_with_fixed_file_reference',executionBoundary:'保留既有 Python 文件分析能力；这不是 Python 文件系统或网络沙箱。'});

export async function prepareFileAnalysis(service,args,options={}){
  check(options.analysisAuthority===analysisWorkflowAuthority,'SEMANTIC_ROLE_FORBIDDEN','只有数据分析主 Agent 可绑定文件分析。',{},403);
  check(!service.semanticRequests?.list(args.projectId,args.sessionId,args.documentId).length,'ANALYSIS_MODE_CONFLICT','当前 Notebook 已有数据库/语义交接，请使用独立会话分析文件。',{},409);
  const digest=requestDigest([args.documentId,args.fileId,args.fileVersion,args.sha256.toLowerCase()]);
  const prior=service.fileAnalyses.get(args.projectId,args.sessionId,args.documentId);
  if(prior)check(prior.requestDigest===digest,prior.operationId===args.operationId?'OPERATION_CONFLICT':'FILE_ANALYSIS_SOURCE_LOCKED','此文件分析已绑定其他文件或版本，请使用新会话。',{},409);
  const files=await service.projectFiles.synchronize(args.projectId),file=files.find(f=>f.fileId===args.fileId);
  check(file?.ready&&file.version===args.fileVersion&&file.sha256===args.sha256.toLowerCase(),'FILE_ANALYSIS_SOURCE_CHANGED','文件不存在、版本或校验值已变化；请重新读取当前项目文件记录。',{},409);
  check(!prior||prior.notebookPath===file.notebookPath,'FILE_ANALYSIS_SOURCE_CHANGED','项目文件路径已变化，请重新建立文件分析会话。',{},409);
  const document=await service.adapter.call('read',{projectId:args.projectId,documentId:args.documentId},options);
  check(document.documentId===args.documentId,'DOCUMENT_NOT_FOUND','当前项目中找不到此 Notebook。',{},404);
  check(!(document.blocks??[]).some(b=>externalSql(b)||b.language==='python'&&inferSharedDatasetOutput(b.source)),'ANALYSIS_MODE_CONFLICT','此 Notebook 已包含数据库或共享模型输入；请使用独立的文件分析会话。',{},409);
  if(prior)return {...reply(prior),reused:true};
  const row={projectId:args.projectId,ownerSessionId:args.sessionId,documentId:args.documentId,fileId:file.fileId,fileVersion:file.version,sha256:file.sha256,notebookPath:file.notebookPath,name:file.name,operationId:args.operationId,requestDigest:digest,createdAt:new Date().toISOString()};
  return reply(await service.fileAnalyses.save(row));
}

export async function checkFileAnalysisStage(service,method,args,project,binding,options={}){
  // Metadata only. Existing write/run synchronization verifies file bytes; a
  // read-only tool never repeats a 20 MB file read for this admission check.
  const files=await service.shared.listFiles(project.id),file=files.find(f=>f.id===binding.fileId&&f.workspaceId===project.id);
  check(file?.status==='ready'&&(file.version??1)===binding.fileVersion&&file.sha256?.toLowerCase()===binding.sha256&&notebookFileName(service.adapter.projectId?.(project.id)??project.id,file)===binding.notebookPath,'FILE_ANALYSIS_SOURCE_CHANGED','本次分析的原始文件或固定版本已变化；停止修改并重新核对文件。',{},409);
  if(['import_model','import_dataset','import_shared_dataset'].includes(method))return reject();
  let blocks=[];
  if(['write','run','gw.write','presentation.write','gw.materialize'].includes(method)||args.blockId){
    const document=await service.adapter.call('read',{projectId:project.id,documentId:args.documentId},options);
    check(document.revision===args.expectedRevision,'VERSION_CONFLICT','Notebook 已变化，请重新读取。',{},409);
    blocks=document.blocks??[];
    if(args.blockId)check(blocks.some(b=>b.id===args.blockId),'BLOCK_NOT_FOUND','当前 Notebook 没有此单元格。',{},404);
  }
  if(method==='write'){
    const block={...blocks.find(b=>b.id===args.blockId),...args};
    if(externalSql(block)||block.language==='python'&&inferSharedDatasetOutput(block.source))return reject();
  }
  if(blocks.some(b=>externalSql(b)||b.language==='python'&&inferSharedDatasetOutput(b.source)))return reject();
}
