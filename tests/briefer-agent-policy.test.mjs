import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {definitions,readMethods} from '../briefer-integration/contracts/index.mjs';
import {brieferCoordinatorTools} from '../briefer-integration/dsh-adapter/agent-policy.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {analysisWorkflowAuthority} from '../briefer-integration/service/semantic-requests.mjs';
import {roleTools} from '../dsh-web/profiles/web/local-plugins/analysis-agents/index.js';

test('only the trusted root coordinator can finalize delivery and finalization is not parallel-safe',async()=>{
  const calls=[];
  const service={call:async(method,args,options)=>{calls.push({method,args,options});return {passed:true};}};
  const tools=createBrieferTools({service,project:async()=>({id:'project'}),defaultWorkspace:'workspace',defineTool:spec=>spec});
  const verify=tools.find(tool=>tool.name==='briefer_verify_analysis');
  const args={documentId:'11111111-1111-4111-a111-111111111111'};
  assert.equal(verify.isConcurrencySafe(),false);
  assert.ok(!roleTools.workflow.includes(verify.name));
  assert.ok(!roleTools.briefer.includes(verify.name));
  for(const header of [undefined,{id:'child',agentPreset:'notebook-workflow'},{id:'child',agentPreset:'briefer-analyst'},{id:'child',agentPreset:'data-analyst',parentSession:'owner'},{id:'child',agentPreset:'data-analyst',origin:'subagent'}]){
    await assert.rejects(verify.execute({...args,role:'coordinator'},{agent:{session:{header}}}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  }
  assert.equal(calls.length,0);
  assert.deepEqual(await verify.execute(args,{agent:{session:{header:{id:'owner',agentPreset:'data-analyst'}}}}),{passed:true});
  assert.equal(calls.length,1);
  assert.equal(calls[0].method,'analysis.verify');
  assert.equal(calls[0].args.sessionId,'owner');
  assert.equal(calls[0].options.analysisAuthority,analysisWorkflowAuthority);
});

test('deterministic alarm exports belong to the coordinator without expanding Notebook or GW specialists', () => {
  for (const name of ['analysis_generate_alarm_report','analysis_list_alarm_reports']) {
    assert.ok(roleTools.analyst.includes(name), `Coordinator must directly expose ${name}`);
    for (const role of ['briefer','workflow','visualizer']) assert.ok(!roleTools[role].includes(name), `${role} must not inherit dedicated report export`);
  }
});

test('coordinator can verify runs while mutations and execution are available only to the Briefer specialist',async()=>{
  const child=JSON.parse(await readFile(new URL('../briefer-integration/dsh-adapter/subagent-tools.json',import.meta.url),'utf8'));
  assert.deepEqual(roleTools.briefer,child,'Standalone specialist must retain its notebook permissions');
  assert.deepEqual(roleTools.workflow,child,'Notebook and compatibility presets share the same specialist');
  const review=readMethods;
  for(const {name,method,role} of definitions){
    assert.equal(child.includes(name),role!=='coordinator',`Briefer specialist scope: ${name}`);
    assert.equal(brieferCoordinatorTools.includes(name),review.has(method)||role==='coordinator',`Coordinator scope: ${name}`);
    assert.equal(roleTools.analyst.includes(name),review.has(method)||role==='coordinator',`Installed coordinator scope: ${name}`);
    assert.ok(!roleTools.visualizer.includes(name),`GW must not operate Briefer: ${name}`);
  }
  for(const name of ['briefer_analyze','gw_visualize','notebook_workflow']){
    assert.ok(roleTools.analyst.includes(name));
    assert.ok(!child.includes(name));
    assert.ok(!roleTools.visualizer.includes(name));
  }
  for(const name of ['analysis_create_chart','analysis_update_chart','analysis_import','analysis_export','shell','browser'])assert.ok(!child.includes(name));
  assert.equal(new Set(child).size,child.length);
  const yaml=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url))('js-yaml');
  // The native settings writer may wrap !!js scalars. Parse YAML without executing expressions.
  const schema=yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js',{kind:'scalar',construct:expression=>({expression})}));
  const composition=yaml.load(await readFile(new URL('../dsh-web/profiles/web/cordis.patch.yml',import.meta.url),'utf8'),{schema});
  const presets=composition.flatMap(row=>row.insert??[]);
  const analyst=presets.find(row=>row.id==='preset-data-analyst');
  const specialist=presets.find(row=>row.id==='preset-briefer-analyst');
  const workflow=presets.find(row=>row.id==='preset-notebook-workflow');
  const delegation=analyst.config.plugins.find(row=>row.config?.toolName==='briefer_analyze');
  assert.equal(delegation.name,'@deepseek-ai/dsh-tool-subagent','Coordinator must register native Briefer delegation');
  assert.match(delegation.config.persona.expression,/subagent-persona\.md/);
  assert.match(delegation.config.toolFilter.allow.expression,/subagent-tools\.json/);
  assert.equal(specialist.config.plugins.find(row=>row.id==='persona').config.prefix.expression,delegation.config.persona.expression,'Both entries must reference the same specialist persona');
  assert.equal(specialist.config.plugins.find(row=>row.id==='analysis-role').config.role,'briefer');
  const nativeWorkflow=analyst.config.plugins.find(row=>row.config?.toolName==='notebook_workflow');
  assert.equal(workflow.name,'@deepseek-ai/dsh-agent-preset');
  assert.equal(nativeWorkflow.name,'@deepseek-ai/dsh-tool-subagent');
  assert.equal(nativeWorkflow.config.provider,'spawn');
  assert.equal(nativeWorkflow.config.backgroundMode,'one-shot');
  assert.equal(nativeWorkflow.config.enableRunInBackground,false);
  assert.equal(nativeWorkflow.config.maxDepth,1);
  assert.equal(nativeWorkflow.config.persona.expression,delegation.config.persona.expression);
  assert.equal(nativeWorkflow.config.toolFilter.allow.expression,delegation.config.toolFilter.allow.expression);
  assert.equal(workflow.config.plugins.find(row=>row.id==='persona').config.prefix.expression,delegation.config.persona.expression);
  assert.equal(workflow.config.plugins.find(row=>row.id==='analysis-role').config.role,'workflow');
  assert.ok(workflow.config.plugins.every(row=>row.name!=='@deepseek-ai/dsh-tool-subagent'),'Specialist must not gain delegation');
});
