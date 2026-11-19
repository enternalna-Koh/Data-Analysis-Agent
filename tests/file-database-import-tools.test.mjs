import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {createBrieferHttp} from '../briefer-integration/service/http.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {definitions,validate} from '../briefer-integration/contracts/index.mjs';
import {brieferCoordinatorTools,brieferSpecialistTools} from '../briefer-integration/dsh-adapter/agent-policy.mjs';
import {analysisWorkflowAuthority} from '../briefer-integration/service/semantic-requests.mjs';
import {notebookSkillPrerequisites} from '../briefer-integration/dsh-adapter/skill-guard.mjs';
import {installNotebookSkillGuard} from '../briefer-integration/dsh-adapter/skill-guard.mjs';
import {readNotebookSkills,registerNotebookSkills} from '../briefer-integration/dsh-adapter/skills.mjs';

const project={id:'p_'+'1'.repeat(24),workspace:resolve('.'),name:'isolated fixture'};
const owner={id:'owner',cwd:project.workspace,agentPreset:'data-analyst'};
const input={fileId:'file_'+'2'.repeat(32),fileVersion:1,sha256:'a'.repeat(64),connectionId:'con_'+'3'.repeat(32),expectedConnectionRevision:2,schema:'业务数据',tableName:'销售原件',options:{sheet:'明细',headerRow:2,columnTypes:[{column:1,type:'text'}]},operationId:'original-file-import'};
const createInput={connectionId:input.connectionId,expectedConnectionRevision:2,databaseName:'sales_archive',operationId:'create-sales-archive'};
const names=['briefer_list_file_import_targets','briefer_import_project_file_to_database','briefer_create_import_database'];
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'file-database-tools-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const calls=[],notebookCalls=[],timingCalls=[];
  const target={connectionId:input.connectionId,name:'业务库',provider:'postgresql',revision:2,database:'business',defaultSchema:'业务数据',allowedImportSchemas:['业务数据'],fileImportEnabled:true,canCreateDatabase:true,createTableOnly:true,formats:['xlsx','xls','csv']};
  let receipt={status:'succeeded',committed:true,verified:true,operationId:input.operationId,connectionId:input.connectionId,connectionRevision:2,database:'business',schema:input.schema,tableName:input.tableName,rowCount:103,columnCount:3,source:{fileId:input.fileId,fileVersion:1,sha256:input.sha256},idempotent:false};
  const shared={
    listFileImportTargets:async(...args)=>{calls.push({method:'targets',args});return {targets:[target]};},
    importProjectFileToDatabase:async(...args)=>{calls.push({method:'import',args});return receipt;},
    createImportDatabase:async(...args)=>{calls.push({method:'create',args});return {status:'succeeded',created:true,committed:true,idempotent:false,connectionId:'con_'+'4'.repeat(32),revision:1,database:createInput.databaseName,defaultSchema:'public',allowedImportSchemas:['public']};},
  };
  const service=new BrieferService({adapter:{call:async(...args)=>{notebookCalls.push(args);throw Error('Must not operate a Notebook');}},shared,analysis:{engine:{},call:async(method)=>{assert.equal(method,'projects');return [project];}},draftPath:join(dir,'drafts.json'),sessionOwner:async(_project,id)=>id,analysisStageIdentity:async()=>({kind:'analysis',ownerSessionId:owner.id})});
  await service.initialize();
  service.beginAnalysisTiming=async()=>timingCalls.push('begin');service.recordToolTiming=async()=>timingCalls.push('record');
  const tools=createBrieferTools({service,project:async()=>project,defineTool:spec=>spec});
  const call=(name,args={},header=owner)=>tools.find(tool=>tool.name===name).execute(args,{agent:{session:{header}},signal:new AbortController().signal});
  return {service,calls,notebookCalls,timingCalls,tools,call,target,setReceipt:value=>{receipt=value;}};
}

test('main tools use fixed file/target contracts without Notebook creation, execution, timing or mode changes',async t=>{
  const f=await fixture(t),binding={projectId:project.id,ownerSessionId:owner.id,documentId:'old-notebook',fileId:'old-file'};
  f.service.fileAnalyses.rows.set('existing',binding);
  assert.deepEqual(await f.call(names[0]),{targets:[f.target]});
  const value=await f.call(names[1],input);
  assert.equal(value.rowCount,103);assert.equal(value.schema,input.schema);
  assert.equal(f.calls[1].args[0],project.id);assert.deepEqual(f.calls[1].args[1],input);
  assert.ok(f.calls[1].args[2].signal instanceof AbortSignal);
  const created=await f.call(names[2],createInput);
  assert.equal(created.database,'sales_archive');assert.equal(created.revision,1);
  assert.deepEqual(f.calls[2].args[1],createInput);
  assert.deepEqual([...f.service.fileAnalyses.rows.values()],[binding]);
  assert.equal(f.service.notebooks.rows.size,0);assert.deepEqual(f.notebookCalls,[]);assert.deepEqual(f.timingCalls,[]);
});

test('only root current data-analyst has all three capabilities; child, independent and unknown identities cannot borrow them',async t=>{
  const f=await fixture(t);
  for(const name of names){
    assert.ok(brieferCoordinatorTools.includes(name));assert.ok(!brieferSpecialistTools.includes(name));
    assert.deepEqual(notebookSkillPrerequisites(name),['notebook-file-import']);
    const args=name===names[1]?input:name===names[2]?createInput:{};
    for(const header of [null,{...owner,agentPreset:'briefer-analyst'},{...owner,origin:'subagent',parentSession:'parent'},{...owner,parentSession:'parent'}])await assert.rejects(f.call(name,args,header),{code:'SEMANTIC_ROLE_FORBIDDEN'});
    f.service.analysisStageIdentity=async()=>({kind:'unknown'});
    await assert.rejects(f.call(name,args),{code:'FILE_IMPORT_ROLE_FORBIDDEN'});
    f.service.analysisStageIdentity=async()=>({kind:'analysis',ownerSessionId:'another-owner'});
    await assert.rejects(f.call(name,args),{code:'FILE_IMPORT_ROLE_FORBIDDEN'});
    f.service.analysisStageIdentity=async()=>({kind:'analysis',ownerSessionId:owner.id});
  }
  assert.deepEqual(f.calls,[]);assert.deepEqual(f.notebookCalls,[]);
});

test('model parameters cannot override scope or introduce SQL, rows, paths, credentials, overwrite or append',async t=>{
  const f=await fixture(t);
  for(const key of ['projectId','workspaceId','sessionId','ownerSessionId','analysisAuthority','documentId','database','sql','rows','path','credentials','overwrite','append','mode'])await assert.rejects(f.call(names[1],{...input,[key]:'invented'}),{code:'INVALID_FILE_IMPORT'});
  for(const options of [{...input.options,missingFormula:'blank'},{...input.options,sql:'create table anything'}, {columnTypes:[{column:1,type:'text'},{column:1,type:'number'}]},{sheet:'bad\0sheet'}])await assert.rejects(f.call(names[1],{...input,options}),{code:'INVALID_FILE_IMPORT'});
  for(const value of [{fileId:'attachment_sha'}, {sha256:'short'},{connectionId:'builtin-postgres'},{expectedConnectionRevision:0},{schema:' business'},{tableName:'表'.repeat(22)},{tableName:'bad\0name'},{operationId:'a'.repeat(129)},{operationId:'导入文件'},{operationId:'bad id'}])await assert.rejects(f.call(names[1],{...input,...value}),{code:'INVALID_FILE_IMPORT'});
  for(const name of ['Sales','业务库','postgres','template0','pg_internal','bad-name'])await assert.rejects(f.call(names[2],{...createInput,databaseName:name}),{code:'INVALID_FILE_IMPORT'});
  assert.deepEqual(f.calls,[]);
});

test('unknown result and confirmed commit with catalog warning remain exact receipts; tool never retries or renames',async t=>{
  const f=await fixture(t),unknown={status:'unknown',committed:null,operationId:input.operationId,nextAction:'retry_same_operation'};
  f.setReceipt(unknown);assert.deepEqual(await f.call(names[1],input),unknown);assert.equal(f.calls.length,1);
  const recovered={status:'succeeded',committed:true,verified:true,idempotent:true,operationId:input.operationId,rowCount:103,columnCount:3,catalogRefreshWarning:{code:'REFRESH_FAILED',message:'Refresh unavailable'}};
  f.setReceipt(recovered);assert.deepEqual(await f.call(names[1],input),recovered);assert.equal(f.calls.length,2);
  assert.deepEqual(f.calls[0].args[1],f.calls[1].args[1]);
  f.service.shared.importProjectFileToDatabase=async()=>{throw Object.assign(Error('Unknown after submission'),{code:'FILE_IMPORT_UNKNOWN'});};
  await assert.rejects(f.call(names[1],input),{code:'FILE_IMPORT_UNKNOWN'});assert.equal(f.calls.length,2);
});

test('authenticated browser RPC cannot claim coordinator authority through JSON, and cancelled calls do not dispatch',async t=>{
  const f=await fixture(t),api=createBrieferHttp({service:f.service,reject:()=>null,assets:'.'}),server=createServer(api.handle);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  for(const [method,args] of [['file.import_targets',{}],['file.import_database',input],['file.create_database',createInput]]){
    const res=await fetch(`http://127.0.0.1:${server.address().port}/api/briefer/v1/rpc`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,args:{...args,projectId:project.id,sessionId:owner.id},analysisAuthority:'coordinator'})});
    assert.equal(res.status,403);assert.equal((await res.json()).error.code,'FILE_IMPORT_ROLE_FORBIDDEN');
  }
  const controller=new AbortController();controller.abort();
  await assert.rejects(f.service.call('file.import_database',{...input,projectId:project.id,sessionId:owner.id},{analysisAuthority:analysisWorkflowAuthority,signal:controller.signal}),{name:'AbortError'});
  assert.deepEqual(f.calls,[]);
});

test('real DSH defineTool/ToolRuntime exposes supported options and uses trusted selected preset identity',async t=>{
  const f=await fixture(t),require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
  const load=name=>import(pathToFileURL(require.resolve(name)).href);
  const {defineTool,ToolRuntime}=await load('@deepseek-ai/dsh-tools');
  const {Context}=await load('@deepseek-ai/cordis');
  const {SystemPrompt}=await load('@deepseek-ai/dsh-system-prompt'),{createScope}=await load('@deepseek-ai/dsh-scope');
  const {SessionStore}=await load('@deepseek-ai/dsh-session'),{SessionProjectionRegistry}=await load('@deepseek-ai/dsh-session-projection');
  const {AgentPresetRegistry,agentPresetProjectionDefinition}=await load('@deepseek-ai/dsh-agent-preset-registry');
  const {SkillRegistry,renderSkillContent}=await load('@deepseek-ai/dsh-skill'),{apply:installNativeSkillTool}=await load('@deepseek-ai/dsh-tool-skill');
  const ctx=new Context();new SystemPrompt(ctx,{includeHarnessIdentity:false,includeRuntimeContext:false});
  const sessions=new SessionStore(ctx),sessionProjections=new SessionProjectionRegistry(ctx);sessionProjections.register(agentPresetProjectionDefinition);
  const runtime=new ToolRuntime(ctx);new SkillRegistry(ctx);await registerNotebookSkills(ctx,{root:project.workspace});installNativeSkillTool(ctx);
  for(const tool of createBrieferTools({service:f.service,project:async()=>project,defineTool}))runtime.register(tool);
  installNotebookSkillGuard(ctx,{definitions:await readNotebookSkills(project.workspace),renderSkillContent});
  const agent={id:owner.id,session:sessions.create(owner.id,{meta:{cwd:project.workspace,agentPreset:'standard'}})};agent.ctx=createScope(ctx,agent).ctx;
  await AgentPresetRegistry.prototype.select.call({owner:{sessionProjections},switches:new Map(),recompose:async(_ctx,id)=>({id})},agent,'data-analyst');
  assert.equal(agent.session.header.agentPreset,'standard');
  const beforeSkill=await runtime.execute({agent,name:names[1],arguments:input,callId:'before-skill',signal:new AbortController().signal});
  assert.equal(beforeSkill.isError,true);assert.match(beforeSkill.error.message,/NOTEBOOK_SKILL_REQUIRED.*notebook-file-import/);assert.deepEqual(f.calls,[]);
  const loaded=await runtime.execute({agent,name:'skill',arguments:{name:'notebook-file-import'},callId:'load-import-skill',signal:new AbortController().signal});assert.equal(loaded.isError,false,JSON.stringify(loaded));
  for(const [name,args] of [[names[0],{}],[names[1],input],[names[2],createInput]]){
    const result=await runtime.execute({agent,name,arguments:args,callId:name,signal:new AbortController().signal});
    assert.equal(result.isError,false,JSON.stringify(result));
  }
  const def=definitions.find(spec=>spec.name===names[1]);
  assert.deepEqual(Object.keys(def.parameters.options.properties).sort(),['columnTypes','headerRow','sheet']);
  assert.equal(def.parameters.connectionId.required,true);assert.ok(!Object.hasOwn(def.parameters,'projectId'));
  assert.equal(f.calls.length,3);assert.deepEqual(f.notebookCalls,[]);
  assert.equal(f.tools.find(tool=>tool.name===names[1]).timeoutMs,180000);
  assert.doesNotThrow(()=>validate('file.import_database',input));
});
