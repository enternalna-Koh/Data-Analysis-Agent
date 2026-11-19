import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {executionSessionHeader} from '../integrations/native-agent-identity.mjs';
import {getRole,semanticDelegationTools} from '../semantic-modeling/dsh-adapter/agent-policy.mjs';
import {modelingRole} from '../semantic-modeling/dsh-adapter/builder-policy.mjs';
import {createNativeSessionHeaderReader,createSemanticScope,createEditorContexts} from '../semantic-modeling/dsh-adapter/context.mjs';
import {createSemanticTools} from '../semantic-modeling/dsh-adapter/tools.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {SemanticRequests,analysisWorkflowAuthority} from '../briefer-integration/service/semantic-requests.mjs';
import {createAnalysisTurnProjection,createAnalysisTurnResolver} from '../briefer-integration/dsh-adapter/analysis-turn.mjs';

const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const load=name=>import(pathToFileURL(require.resolve(name)).href);
const {Context}=await load('@deepseek-ai/cordis');
const {SessionStore}=await load('@deepseek-ai/dsh-session');
const {SessionProjectionRegistry}=await load('@deepseek-ai/dsh-session-projection');
const {AgentPresetRegistry,agentPresetProjectionDefinition}=await load('@deepseek-ai/dsh-agent-preset-registry');
const {childSessionMeta}=await load('@deepseek-ai/dsh-subagent');
const {createScope}=await load('@deepseek-ai/dsh-scope');
const {z}=await load('zod');
const cwd=resolve('.'),documentId='11111111-1111-4111-a111-111111111111';
function fixture(){
  const ctx=new Context(),sessions=new SessionStore(ctx),sessionProjections=new SessionProjectionRegistry(ctx);
  sessionProjections.register(agentPresetProjectionDefinition);
  sessionProjections.register(createAnalysisTurnProjection(z));
  const registry={owner:{sessionProjections},switches:new Map(),recompose:async(_ctx,id)=>({id})};
  const actor=(session,names=[])=>({id:session.id,session,ctx:{sessionProjections,tools:{get:name=>names.includes(name)?{}:undefined},get:name=>name==='sessionProjections'?sessionProjections:name==='agentPresets'?{composedPreset:()=>sessionProjections.stateOf(session,'agentPreset')}:undefined}});
  const create=(id='owner',preset='standard',names=Object.values(semanticDelegationTools))=>actor(sessions.create(id,{meta:{cwd,agentPreset:preset}}),names);
  // Execute the installed SDK's actual selection method. Only composition
  // loading is replaced; SessionStore, append, and projection are the real SDK.
  const select=(agent,id)=>AgentPresetRegistry.prototype.select.call(registry,agent,id);
  const child=(parent,names,depth=1)=>actor(sessions.create(`child-${sessions.list().length}`,{meta:childSessionMeta(parent,depth,false)}),names);
  return {ctx,sessions,sessionProjections,create,select,child};
}

test('native SessionStore + preset select leaves standard header but grants only the composed main role',async()=>{
  const f=fixture(),agent=f.create();await f.select(agent,'data-analyst');
  assert.equal(agent.session.header.agentPreset,'standard');assert.ok(Object.isFrozen(agent.session.header));
  assert.equal(executionSessionHeader({agent}).agentPreset,'data-analyst');assert.equal(getRole({agent}),'semantic-coordinator');
  const calls=[],stages=[],service={checkAnalysisStage:async(...args)=>stages.push(args),call:async(...args)=>{calls.push(args);return {passed:true};}};
  const tools=createBrieferTools({service,project:async()=>({id:'project',workspace:cwd}),defaultWorkspace:cwd,defineTool:x=>x});
  await tools.find(t=>t.name==='briefer_prepare_semantic').execute({documentId,sourceBlockId:documentId,request:'按国家比较销售额',source:{connectionId:'conn',schema:'public',table:'orders'},operationId:'prepare'}, {agent});
  await tools.find(t=>t.name==='briefer_verify_analysis').execute({documentId},{agent});
  assert.equal(calls.length,2);assert.equal(calls[0][2].analysisAuthority,analysisWorkflowAuthority);assert.equal(calls[0][1].sessionId,agent.id);
  assert.deepEqual(stages.map(row=>row[0]),['semantic.prepare','analysis.verify']);
  await assert.rejects(tools.find(t=>t.name==='briefer_write_block').execute({documentId,expectedRevision:'a'.repeat(64),language:'markdown',source:'中间长篇叙述',presentation:{role:'preparation',purpose:'解释中间过程'},operationId:'note'}, {agent}),{code:'ANALYSIS_INTERMEDIATE_NARRATIVE'});
  service.checkAnalysisStage=async()=>{throw Object.assign(new Error('model missing'),{code:'SEMANTIC_MODEL_REQUIRED'});};
  await assert.rejects(tools.find(t=>t.name==='briefer_write_block').execute({documentId,expectedRevision:'a'.repeat(64),language:'sql',source:'select 1',dataSourceId:'conn',operationId:'sql'}, {agent}),{code:'SEMANTIC_MODEL_REQUIRED'});
  assert.equal(calls.length,2,'stage failure cannot execute SQL via stale creation identity');
});

test('official child metadata inherits selected preset but main privileges and deeper delegation remain forbidden',async()=>{
  const f=fixture(),owner=f.create();await f.select(owner,'data-analyst');
  for(const [anchor,role] of [['semantic_record_analysis','semantic-analyst'],['semantic_workflow','semantic-modeler'],['semantic_record_review','semantic-reviewer']]){
    const child=f.child(owner,[anchor]);assert.equal(child.session.header.agentPreset,'data-analyst');assert.equal(getRole({agent:child}),role);
    const verify=createBrieferTools({service:{call:()=>assert.fail('child must not reach backend')},project:async()=>({id:'project'}),defineTool:x=>x}).find(t=>t.name==='briefer_verify_analysis');
    await assert.rejects(verify.execute({documentId},{agent:child}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  }
  assert.throws(()=>getRole({agent:f.child(owner,['semantic_workflow'],2)}),{code:'SEMANTIC_ROLE_REQUIRED'});
  assert.throws(()=>getRole({agent:f.child(owner,['semantic_workflow','semantic_record_review'])}),{code:'SEMANTIC_ROLE_REQUIRED'});
});

test('a real Cordis agent scope reads the registered preset projection through its public optional-service lookup',async()=>{
  const f=fixture(),owner=f.create();await f.select(owner,'data-analyst');
  const scoped={id:owner.id,session:owner.session};scoped.ctx=createScope(f.ctx,scoped).ctx;
  assert.equal(owner.session.header.agentPreset,'standard');
  assert.equal(executionSessionHeader({agent:scoped}).agentPreset,'data-analyst');
});

test('changing a blank preset away revokes the old role; client fields and model arguments cannot grant it',async()=>{
  const f=fixture(),agent=f.create('legacy','data-analyst');await f.select(agent,'standard');
  agent.projectionValues={agentPreset:'data-analyst'};
  assert.equal(executionSessionHeader({agent,role:'data-analyst'}).agentPreset,'standard');
  assert.throws(()=>getRole({agent}),{code:'SEMANTIC_ROLE_REQUIRED'});
  const verify=createBrieferTools({service:{call:()=>assert.fail('must not reach backend')},project:async()=>({id:'project'}),defineTool:x=>x}).find(t=>t.name==='briefer_verify_analysis');
  await assert.rejects(verify.execute({documentId,role:'coordinator',agentPreset:'data-analyst'},{agent}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  await f.select(agent,'semantic-modeling-agent');assert.equal(modelingRole({agent}),'coordinator');
});

test('selected analysis owner and child reach the same real semantic scope and tool permissions',async()=>{
  const f=fixture(),owner=f.create();await f.select(owner,'data-analyst');const child=f.child(owner,['semantic_record_analysis']);
  const store=new SemanticRequests('unused-memory-only'),workspaceId='project',semanticProjectId='smp';
  const source={kind:'connection',connectionId:'conn',provider:'postgresql',database:'sales',connectionRevision:3};
  store.rows.set('r',{requestId:'r',projectId:workspaceId,ownerSessionId:owner.id,semanticProjectId,source});
  const reads=[],adapter={listSemanticProjects:async()=>[{id:semanticProjectId,workspaceId,source:{kind:'connection',connectionId:'conn'}}],listConnections:async()=>[{id:'conn',workspaceId,provider:'postgresql',revision:3}],getConnectionSchema:async()=>({connectionId:'conn',database:'sales'}),semanticWorkflow:async input=>{reads.push(input);return {connections:[]};}};
  const readSessionHeader=createNativeSessionHeaderReader({...f,sessionPersistence:{stat:()=>assert.fail('live store already has identity')}});
  const scopeForHeader=createSemanticScope({adapter,project:async()=>({id:workspaceId}),readSessionHeader,resolveAnalysisScope:input=>store.resolveScope({...input,readSessionHeader})});
  const tools=createSemanticTools({adapter,contexts:createEditorContexts(),scopeForHeader,defineTool:x=>x});
  await tools.find(t=>t.name==='semantic_discover').execute({}, {agent:owner});
  await tools.find(t=>t.name==='semantic_discover').execute({}, {agent:child});
  assert.equal(reads.length,2);assert.deepEqual(reads[0].analysisSourceBinding,source);assert.deepEqual(reads[1].analysisSourceBinding,source);
  await assert.rejects(tools.find(t=>t.name==='semantic_workflow').execute({action:'propose'},{agent:owner}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  assert.equal(reads.length,2);
});

test('cold projection and public persisted selection replay preserve current identity and dispose leases',async()=>{
  const f=fixture(),owner=f.create();await f.select(owner,'data-analyst');let disposed=0;
  const read=createNativeSessionHeaderReader({sessions:{get:()=>undefined},sessionQuery:{observeSession:async id=>{assert.equal(id,owner.id);return {header:owner.session.header,projections:f.sessionProjections.snapshot(owner.session),[Symbol.dispose](){disposed++;}};}}});
  assert.equal((await read(owner.id)).agentPreset,'data-analyst');assert.equal(disposed,1);
  let closed=0;const persisted=createNativeSessionHeaderReader({sessions:{get:()=>undefined},sessionPersistence:{stat:async()=>({header:owner.session.header}),open:async()=>({read:async()=>({events:owner.session.snapshotEvents()}),close:async()=>{closed++;}})}});
  assert.equal((await persisted(owner.id)).agentPreset,'data-analyst');assert.equal(closed,1);
});

test('current-request timing uses the same selected owner identity live and after cold observation',async()=>{
  const f=fixture(),owner=f.create();await f.select(owner,'data-analyst');
  const message={id:'m',role:'user',source:{kind:'user',rpcId:'rpc'},content:[{type:'text',text:'按国家比较销售额'}]};
  owner.session.append('agent/inbox/spliced',{target:'next-turn',start:0,inserted:[message]});
  owner.session.append('turn/start',{turn:1});owner.session.append('user/message',message,{surfaceOp:'append'});
  let live=true;const runtime={sessions:{get:()=>live?owner.session:undefined},sessionProjections:f.sessionProjections,agents:{get:()=>({...owner,status:'running'})},sessionQuery:{observeSession:async()=>({header:owner.session.header,projections:f.sessionProjections.snapshot(owner.session),[Symbol.dispose](){}})}};
  const read=createAnalysisTurnResolver(runtime,async()=>owner.id),project={id:'project',workspace:cwd};
  const first=await read(project,owner.id);assert.equal(first.state,'processing');assert.equal(first.rpcId,'rpc');assert.ok(first.acceptedAt);
  live=false;const cold=await read(project,'child');assert.equal(cold.turnKey,first.turnKey);assert.equal(cold.acceptedAt,first.acceptedAt);
});
