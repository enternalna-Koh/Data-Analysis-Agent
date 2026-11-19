import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {brieferSpecialistTools,brieferCoordinatorTools} from '../briefer-integration/dsh-adapter/agent-policy.mjs';
import {definitions,validate,check} from '../briefer-integration/contracts/index.mjs';
import {roleTools} from '../dsh-web/profiles/web/local-plugins/analysis-agents/index.js';
import {notebookSkillPrerequisites} from '../briefer-integration/dsh-adapter/skill-guard.mjs';

const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const {defineTool}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tools')).href);
const documentId='11111111-1111-4111-a111-111111111111',otherId='22222222-2222-4222-a222-222222222222';
const project={id:'p1',name:'rename fixture',workspace:resolve('.')};
const header={id:'owner',cwd:project.workspace,agentPreset:'notebook-workflow'};
const toolName='briefer_rename_document';
const hash=value=>createHash('sha256').update(value).digest('hex');

// Exercise the existing native server's actual rename/version/idempotency code.
// Only Briefer's database and Yjs persistence boundaries are replaced.
const source=await readFile(new URL('../integrations/briefer-extensions/local-analysis.js',import.meta.url),'utf8');
const select=(start,end)=>{const a=source.indexOf(start),b=source.indexOf(end,a+start.length);assert.ok(a>=0&&b>a);return source.slice(a,b);};
const guards=select('function version(', '// Never replay a persisted queue');
const branch=select("    if (method === 'write' || method === 'rename')", "    if (method === 'run')");
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function fixture(t){
  const folder=await mkdtemp(join(tmpdir(),'notebook-rename-'));t.after(()=>rm(folder,{recursive:true,force:true}));
  const blocks=[{id:otherId,language:'sql',source:'SELECT 1',title:'原表',outputName:'original'}];
  const outputs=[{outputId:'fixed-existing',runId:'completed-run',rowCount:3208}];
  const document={title:'未命名分析'},operations=new Map(),active=new Map(),calls=[];
  const state={databaseWrites:0,persists:0,nativeTitle:document.title,failDatabase:false,failPersistOnce:false};
  const doc={ydoc:{getMap:()=>operations},blocks};
  const readDoc=()=>({documentId,title:document.title,revision:hash(JSON.stringify([document.title,state.nativeTitle,blocks])),saveStatus:'draft',blocks:structuredClone(blocks),outputs:structuredClone(outputs)});
  const deps={method:'rename',doc,document,active,readDoc,hash,clone:structuredClone,check,
    setNativeTitle:(_doc,title)=>{state.nativeTitle=title;},setDirty:()=>{},
    prisma:()=>({document:{update:async()=>{if(state.failDatabase)throw Error('Injected database failure');state.databaseWrites++;}}}),
    persistor:{persist:async()=>{state.persists++;if(state.failPersistOnce){state.failPersistOnce=false;throw Error('Injected persistence failure');}}},
  };
  const execute=new AsyncFunction(...Object.keys(deps),'args',`${guards}\n${branch}\nthrow new Error('Rename branch did not execute');`);
  const adapter={call:async(method,args)=>{
    calls.push({method,args});
    assert.equal(args.projectId,project.id);assert.equal(args.documentId,documentId);
    if(method==='read')return readDoc();
    if(method==='rename')return execute(...Object.values(deps),args);
    assert.fail(`Unexpected Notebook operation: ${method}`);
  }};
  const service=new BrieferService({adapter,analysis:{call:async()=>[project,{id:'p2',name:'other'}]},draftPath:join(folder,'drafts.json'),prepareTimeoutMs:30,sessionOwner:async(_project,id)=>id==='child'?'owner':id});
  await service.initialize();t.after(()=>service.dispose());
  service.notebooks.rows.set('owner',{projectId:project.id,sessionId:'owner',documentId});
  for(const method of ['checkAnalysisStage','beginAnalysisTiming','recordToolTiming'])service[method]=async()=>assert.fail(`Renaming must not start analysis: ${method}`);
  const tools=createBrieferTools({defineTool,service,project:async cwd=>{assert.equal(cwd,project.workspace);return project;},defaultWorkspace:project.workspace});
  const tool=tools.find(t=>t.name===toolName);
  const actor=(h=header,allowed=brieferSpecialistTools,currentPreset)=>({session:{header:h},ctx:{tools:{get:name=>allowed.includes(name)?{}:undefined},sessionProjections:currentPreset===undefined?undefined:{stateOf:()=>currentPreset}}});
  const call=(args,agent=actor())=>tool.execute(args,{agent,signal:new AbortController().signal});
  const args={documentId,title:'EDS 报警数据分析（9.1）',expectedRevision:readDoc().revision,operationId:'rename-current-notebook'};
  return {service,tool,call,actor,args,readDoc,document,blocks,outputs,state,calls,active};
}

test('rename contract belongs only to Notebook experts and requires one complete guarded mutation',async t=>{
  const f=await fixture(t),spec=definitions.find(d=>d.name===toolName);
  assert.equal(spec.method,'rename');assert.equal(spec.role,'notebook');
  assert.deepEqual(new Set(f.tool.parameters.required),new Set(['documentId','title','expectedRevision','operationId']));
  assert.equal(f.tool.isConcurrencySafe(),false);
  assert.deepEqual(notebookSkillPrerequisites(toolName),['notebook-workflow']);
  assert.ok(brieferSpecialistTools.includes(toolName));assert.ok(!brieferCoordinatorTools.includes(toolName));
  for(const [role,names] of Object.entries(roleTools))assert.equal(names.includes(toolName),['briefer','workflow'].includes(role),role);
  for(const field of ['documentId','title','expectedRevision','operationId']){const args={...f.args};delete args[field];assert.throws(()=>validate('rename',args));}
  for(const title of ['', '   ', 'a'.repeat(201)])assert.throws(()=>validate('rename',{...f.args,title}),{code:'INVALID_TITLE'});
});

test('real tool → service → native rename preserves content and outputs without creating or rerunning',async t=>{
  const f=await fixture(t),before={blocks:structuredClone(f.blocks),outputs:structuredClone(f.outputs)};
  const result=await f.call(f.args);
  assert.equal(result.documentId,documentId);assert.equal(result.title,f.args.title);assert.equal(f.state.nativeTitle,f.args.title);
  assert.notEqual(result.revision,f.args.expectedRevision);assert.equal(result.revision,f.readDoc().revision);
  assert.deepEqual({blocks:f.blocks,outputs:f.outputs},before);assert.deepEqual(f.calls.map(row=>row.method),['rename']);
  assert.equal(f.calls[0].args.sessionId,undefined,'service resolves the owner before calling the native backend');
  assert.equal('blocks' in result,false,'metadata receipt must not resend notebook code/results');
  const repeated=await f.call(f.args);assert.equal(repeated.duplicate,true);assert.equal(repeated.revision,result.revision);
  assert.equal(f.state.databaseWrites,1);assert.equal(f.state.persists,2);
  await assert.rejects(f.call({...f.args,title:'different request'}),{code:'OPERATION_ID_REUSED'});
  await assert.rejects(f.call({...f.args,title:'outdated edit',operationId:'another-operation'}),{code:'VERSION_CONFLICT'});
  assert.equal(f.document.title,f.args.title);assert.equal(f.state.databaseWrites,1);
});

test('host identity and native masks distinguish inherited Notebook children from main/semantic agents',async t=>{
  const f=await fixture(t);
  for(const h of [null,{...header,agentPreset:'data-analyst'},{...header,agentPreset:'semantic-modeler'},{...header,id:null},{...header,origin:'subagent',parentSession:'owner',agentPreset:'data-analyst',delegationDepth:2}])await assert.rejects(f.call(f.args,f.actor(h)),{code:'NOTEBOOK_ROLE_FORBIDDEN'});
  await assert.rejects(f.call(f.args,f.actor({...header,agentPreset:'data-analyst',origin:'subagent',parentSession:'owner',delegationDepth:1},['semantic_workflow'])),{code:'NOTEBOOK_ROLE_FORBIDDEN'});
  await assert.rejects(f.call(f.args,f.actor(header,[...brieferSpecialistTools,'notebook_workflow'])),{code:'NOTEBOOK_ROLE_FORBIDDEN'});
  await assert.rejects(f.call(f.args,f.actor(header,brieferSpecialistTools,'standard')),{code:'NOTEBOOK_ROLE_FORBIDDEN'});
  assert.equal(f.calls.length,0);
  const child=f.actor({...header,id:'child',agentPreset:'data-analyst',origin:'subagent',parentSession:'owner',delegationDepth:1});
  assert.equal((await f.call(f.args,child)).title,f.args.title);
  assert.equal((await f.call(f.args,f.actor({...header,agentPreset:'standard'},brieferSpecialistTools,'notebook-workflow'))).duplicate,true);
});

test('failed saves are not reported successful or retried blindly; recorded operations can recover',async t=>{
  const f=await fixture(t),original=structuredClone(f.blocks);
  f.state.failDatabase=true;
  await assert.rejects(f.call(f.args),/Injected database failure/);
  assert.equal(f.calls.length,1);assert.equal(f.state.nativeTitle,f.args.title,'existing native path may partially update before database failure');
  assert.equal(f.document.title,'未命名分析');assert.deepEqual(f.blocks,original);
  f.state.failDatabase=false;
  await assert.rejects(f.call(f.args),{code:'VERSION_CONFLICT'});
  assert.equal(f.state.databaseWrites,0,'never hide a partially committed failure by adopting a new revision');
  const recovery={...f.args,expectedRevision:f.readDoc().revision,operationId:'reviewed-new-attempt'};
  f.state.failPersistOnce=true;
  await assert.rejects(f.call(recovery),/Injected persistence failure/);
  assert.equal(f.state.databaseWrites,1);
  const result=await f.call(recovery);assert.equal(result.duplicate,true);assert.equal(result.title,f.args.title);
  assert.equal(f.state.databaseWrites,1);assert.deepEqual(f.blocks,original);
});

test('scope comes from host and unbound/wrong-session documents cannot be adopted through rename',async t=>{
  const f=await fixture(t);
  for(const key of ['projectId','sessionId','viewId','viewToken','role','source','autoRun','requireSessionNotebook'])await assert.rejects(f.call({...f.args,[key]:'forged'}));
  await assert.rejects(f.call({...f.args,documentId:otherId}),{code:'SESSION_NOTEBOOK_CONFLICT'});
  await assert.rejects(f.call(f.args,f.actor({...header,id:'unbound'})),{code:'SESSION_NOTEBOOK_REQUIRED'});
  await assert.rejects(f.service.call('rename',{...f.args,projectId:'p2',sessionId:'owner'},{requireSessionNotebook:true}),{code:'SESSION_PROJECT_MISMATCH'});
  assert.equal(f.service.notebooks.rows.size,1);assert.equal(f.calls.length,0);
});

test('offline drafts and active execution reject rename without changing title or content',async t=>{
  const f=await fixture(t),before=f.readDoc();
  const view=await f.service.call('view.register',{projectId:project.id,sessionId:'owner',documentId});
  await f.service.call('view.report',{projectId:project.id,...view,documentId,dirty:true});
  await f.service.call('view.close',{projectId:project.id,...view});
  await assert.rejects(f.call(f.args),{code:'DRAFT_CONFLICT'});
  assert.equal(f.calls.length,0);assert.deepEqual(f.readDoc(),before);
  const lease=await f.service.call('view.register',{projectId:project.id,sessionId:'owner',documentId,viewId:view.viewId});
  await f.service.call('view.report',{projectId:project.id,...lease,documentId,dirty:false});
  await f.service.call('view.close',{projectId:project.id,...lease});
  f.active.set('running',{run:{documentId}});
  await assert.rejects(f.call(f.args),{code:'EXECUTION_BUSY'});
  assert.equal(f.state.databaseWrites,0);assert.deepEqual(f.readDoc(),before);
});
