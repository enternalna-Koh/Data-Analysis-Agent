import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {SemanticRequests,analysisWorkflowAuthority} from '../briefer-integration/service/semantic-requests.mjs';
import {FileAnalysisBindings} from '../briefer-integration/service/file-analysis-bindings.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {brieferCoordinatorTools,brieferSpecialistTools} from '../briefer-integration/dsh-adapter/agent-policy.mjs';
import {pythonFileSource} from '../briefer-integration/native-ui/project-files-ui.mjs';
import {sharedDatasetInputCode} from '../integrations/briefer-extensions/python-output-contract.js';

const project={id:'p_'+'1'.repeat(24),workspace:resolve('.')},documentId='11111111-1111-4111-a111-111111111111',blockId='22222222-2222-4222-a222-222222222222',revision='a'.repeat(64);
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'file-analysis-binding-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const bytes=Buffer.from('isolated file fixture'),file={id:'file_excel',workspaceId:project.id,name:'报警.xlsx',version:1,status:'ready',sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  const mirrored=new Map(),calls=[],blocks=[];let verificationReads=0;
  const adapter={projectId:id=>id,resource:async(_project,path,options)=>{
    const url=new URL(path,'http://fixture');
    if(options.method==='POST'){mirrored.set(options.headers['x-file-name'],Buffer.from(options.body));return new Response(null,{status:204});}
    if(url.pathname.endsWith('/files'))return Response.json([...mirrored.keys()].map(name=>({name})));
    verificationReads++;return new Response(mirrored.get(url.searchParams.get('path'))??'',{status:mirrored.has(url.searchParams.get('path'))?200:404});
  },call:async(method,args)=>{calls.push({method,args});if(method==='native.context')return {workspaceId:'native-workspace'};if(method==='read')return {documentId,revision,blocks};if(method==='write')return {documentId,revision,blockId:args.blockId??blockId};throw Error(`Unexpected adapter ${method}`);}};
  const shared={listFiles:async()=>[file],readFile:async()=>({file,bytes})};
  const requests=new SemanticRequests(join(dir,'semantic.json'));
  const service=new BrieferService({adapter,shared,analysis:{engine:{},call:async()=>[project]},draftPath:join(dir,'drafts.json'),semanticRequests:requests,sessionOwner:async()=> 'owner',analysisStageIdentity:async()=>({kind:'analysis',ownerSessionId:'owner'})});
  await service.initialize();service.notebooks.rows.set('owner',{projectId:project.id,sessionId:'owner',documentId});
  const owner={id:'owner',cwd:project.workspace,agentPreset:'data-analyst'},child={id:'child',cwd:project.workspace,agentPreset:'data-analyst',origin:'subagent',parentSession:'owner'};
  const tools=createBrieferTools({service,project:async()=>project,defineTool:spec=>spec});
  const call=(name,args={},header=owner)=>tools.find(tool=>tool.name===name).execute({documentId,...args},{agent:{session:{header}}});
  const bindingArgs=()=>({fileId:file.id,fileVersion:file.version,sha256:file.sha256,operationId:'file-binding'});
  const bind=()=>call('briefer_prepare_file_analysis',bindingArgs());
  const stage=(method,args={})=>service.checkAnalysisStage(method,{documentId,expectedRevision:revision,sessionId:'child',...args},project,{executionHeader:child});
  return {service,file,blocks,calls,requests,bind,call,stage,bindingArgs,owner,child,verificationReads:()=>verificationReads};
}

test('real coordinator tool verifies ProjectFiles bytes, persists exact reference, and permits existing Excel/Python/local SQL/GW workflow',async t=>{
  const f=await fixture(t),binding=await f.bind();
  assert.equal(binding.mode,'project-file');assert.equal(binding.ownerSessionId,'owner');assert.ok(binding.notebookPath.endsWith('.xlsx'));assert.equal(binding.fileVersion,1);assert.equal(f.verificationReads(),1);
  assert.ok(brieferCoordinatorTools.includes('briefer_prepare_file_analysis'));assert.ok(!brieferSpecialistTools.includes('briefer_prepare_file_analysis'));
  const source=pythonFileSource({name:f.file.name,relCwdPath:binding.notebookPath},'sheet_names');
  await f.call('briefer_write_block',{language:'python',source,outputName:'sheet_names',autoRun:false,expectedRevision:revision,operationId:'file-preview',presentation:{role:'preparation',purpose:'核对真实工作表'}},f.child);
  assert.equal(f.calls.filter(c=>c.method==='write').length,1);
  await f.stage('write',{language:'python',source:`raw = pd.read_excel(${JSON.stringify(binding.notebookPath)}, sheet_name="报警明细")\nsummary = raw.groupby("Station", dropna=False).size()`,outputName:'summary'});
  await f.stage('write',{language:'sql',isFileDataSource:true,source:'SELECT Station, COUNT(*) FROM raw GROUP BY Station'});
  for(const method of ['gw.write','publish','gw.materialize'])await f.stage(method);
  const restored=new FileAnalysisBindings(f.service.fileAnalyses.path);await restored.initialize();assert.deepEqual(restored.get(project.id,'owner',documentId),f.service.fileAnalyses.get(project.id,'owner',documentId));
  assert.equal((await f.bind()).reused,true);
});

test('no binding still rejects file Python, and children cannot bind or spoof path/ready/authority',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.stage('write',{language:'python',source:'raw = pd.read_excel("file.xlsx")',outputName:'raw'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.call('briefer_prepare_file_analysis',f.bindingArgs(),f.child),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  for(const field of ['notebookPath','ready','analysisAuthority'])await assert.rejects(f.call('briefer_prepare_file_analysis',{...f.bindingArgs(),[field]:'invented'}),{code:'INVALID_FILE_BINDING'});
  await assert.rejects(f.service.call('file.prepare',{projectId:project.id,sessionId:'owner',documentId,...f.bindingArgs()}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  f.service.analysisStageIdentity=async()=>({kind:'unknown'});
  await assert.rejects(f.bind(),{code:'ANALYSIS_IDENTITY_UNAVAILABLE'});
});

test('wrong version/hash, another workspace, and changed bound source cannot gain file mode',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.call('briefer_prepare_file_analysis',{...f.bindingArgs(),fileVersion:2}),{code:'FILE_ANALYSIS_SOURCE_CHANGED'});
  await assert.rejects(f.call('briefer_prepare_file_analysis',{...f.bindingArgs(),sha256:'b'.repeat(64)}),{code:'FILE_ANALYSIS_SOURCE_CHANGED'});
  f.file.workspaceId='p_'+'2'.repeat(24);await assert.rejects(f.bind(),{code:'PROJECT_SCOPE'});f.file.workspaceId=project.id;
  await f.bind();
  await assert.rejects(f.call('briefer_prepare_file_analysis',{...f.bindingArgs(),fileVersion:2}),{code:'OPERATION_CONFLICT'});
  await assert.rejects(f.call('briefer_prepare_file_analysis',{...f.bindingArgs(),fileVersion:2,operationId:'new-attempt'}),{code:'FILE_ANALYSIS_SOURCE_LOCKED'});
  f.file.version=2;
  await assert.rejects(f.stage('gw.write'),{code:'FILE_ANALYSIS_SOURCE_CHANGED'});
  await assert.rejects(f.bind(),{code:'OPERATION_CONFLICT'});
});

test('database and file modes are mutually exclusive in both directions and do not share stores',async t=>{
  const f=await fixture(t);f.requests.rows.set('request',{projectId:project.id,ownerSessionId:'owner',documentId});
  await assert.rejects(f.bind(),{code:'ANALYSIS_MODE_CONFLICT'});assert.equal(f.service.fileAnalyses.get(project.id,'owner',documentId),null);
  f.requests.rows.clear();await f.bind();assert.equal(f.requests.rows.size,0);
  await assert.rejects(f.service.call('semantic.prepare',{projectId:project.id,sessionId:'owner',documentId,sourceBlockId:blockId,request:'数据库分析',source:{connectionId:'builtin-postgres',schema:'public',table:'orders'},operationId:'db-attempt'},{analysisAuthority:analysisWorkflowAuthority}),{code:'ANALYSIS_MODE_CONFLICT'});
});

test('file mode blocks external SQL, model/shared imports and manually changed sources while preserving read-only recovery',async t=>{
  const f=await fixture(t);await f.bind();
  for(const args of [{language:'sql',connectionId:'conn',source:'SELECT * FROM public.orders'},{language:'sql',dataSourceId:'platform:project:conn',source:'SELECT * FROM public.orders'},{language:'python',outputName:'data',source:sharedDatasetInputCode({datasetId:'ds_raw',version:1,dataframeName:'data'})}])await assert.rejects(f.stage('write',args),{code:'FILE_ANALYSIS_SOURCE_REQUIRED'});
  for(const method of ['import_model','import_shared_dataset','import_dataset'])await assert.rejects(f.stage(method),{code:'FILE_ANALYSIS_SOURCE_REQUIRED'});
  f.blocks.push({id:blockId,language:'sql',source:'SELECT * FROM public.orders',dataSourceId:'platform:project:conn'});
  await assert.rejects(f.stage('run',{blockId,scope:'block'}),{code:'FILE_ANALYSIS_SOURCE_REQUIRED'});
  await assert.rejects(f.stage('run',{scope:'all'}),{code:'FILE_ANALYSIS_SOURCE_REQUIRED'});
  await assert.rejects(f.stage('gw.write'),{code:'FILE_ANALYSIS_SOURCE_REQUIRED'});
  const before=f.verificationReads();for(const method of ['read','state','outputs.list','semantic.status'])await f.stage(method);assert.equal(f.verificationReads(),before);
});

test('an existing external source cannot be hidden by creating a file binding',async t=>{
  const f=await fixture(t);f.blocks.push({id:blockId,language:'sql',source:'SELECT * FROM public.orders',dataSourceId:'platform:project:conn'});
  await assert.rejects(f.bind(),{code:'ANALYSIS_MODE_CONFLICT'});
});

test('a concurrent database preparation waits for file binding and cannot establish the opposite mode',async t=>{
  const f=await fixture(t),synchronize=f.service.projectFiles.synchronize.bind(f.service.projectFiles);
  let release,entered;const waiting=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  f.service.projectFiles.synchronize=async(...args)=>{entered();await waiting;return synchronize(...args);};
  const first=f.bind();await started;
  const second=f.service.call('semantic.prepare',{projectId:project.id,sessionId:'owner',documentId,sourceBlockId:blockId,request:'数据库分析',source:{connectionId:'builtin-postgres',schema:'public',table:'orders'},operationId:'concurrent-db'},{analysisAuthority:analysisWorkflowAuthority});
  release();assert.equal((await first).mode,'project-file');await assert.rejects(second,{code:'ANALYSIS_MODE_CONFLICT'});assert.equal(f.requests.rows.size,0);
});

test('binding is document-scoped, metadata is rechecked without rereading bytes, and unchanged local SQL runs remain allowed',async t=>{
  const f=await fixture(t);await f.bind();const count=f.verificationReads();
  await assert.rejects(f.stage('write',{documentId:'33333333-3333-4333-a333-333333333333',language:'python',source:'raw = pd.read_excel("elsewhere.xlsx")',outputName:'raw'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  f.blocks.push({id:blockId,language:'sql',source:'SELECT COUNT(*) FROM raw',isFileDataSource:true,dataSourceId:null});
  await f.stage('run',{blockId,scope:'block'});assert.equal(f.verificationReads(),count);
  await assert.rejects(f.stage('run',{blockId,expectedRevision:'b'.repeat(64)}),{code:'VERSION_CONFLICT'});
  f.file.sha256='c'.repeat(64);await assert.rejects(f.stage('run',{blockId}),{code:'FILE_ANALYSIS_SOURCE_CHANGED'});
});

test('official ToolRuntime accepts the file-binding schema and carries native coordinator authority to the real service',async t=>{
  const f=await fixture(t),require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url)),load=name=>import(pathToFileURL(require.resolve(name)).href);
  const {Context}=await load('@deepseek-ai/cordis'),{ToolRuntime,defineTool}=await load('@deepseek-ai/dsh-tools'),{SystemPrompt}=await load('@deepseek-ai/dsh-system-prompt'),{createScope}=await load('@deepseek-ai/dsh-scope');
  const ctx=new Context();new SystemPrompt(ctx,{includeHarnessIdentity:false,includeRuntimeContext:false});const runtime=new ToolRuntime(ctx);
  for(const tool of createBrieferTools({service:f.service,project:async()=>project,defineTool}))runtime.register(tool);
  const agent={session:{header:f.owner}};agent.ctx=createScope(ctx,agent).ctx;
  const schema=runtime.schemas(agent).find(t=>t.name==='briefer_prepare_file_analysis');assert.ok(schema.parameters.required.includes('fileVersion'));assert.equal(schema.parameters.properties.notebookPath,undefined);
  const result=await runtime.execute({agent,name:'briefer_prepare_file_analysis',arguments:{documentId,...f.bindingArgs()},callId:'file-binding-native',signal:new AbortController().signal});
  assert.equal(result.isError,false,JSON.stringify(result));assert.equal(f.service.fileAnalyses.get(project.id,'owner',documentId).fileId,f.file.id);
});
