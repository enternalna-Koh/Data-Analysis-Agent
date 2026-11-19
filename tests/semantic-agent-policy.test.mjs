import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parse} from 'yaml';
import {getRole,semanticRoleIds,semanticRoleTools,semanticRoleAnchors,semanticDelegationTools} from '../semantic-modeling/dsh-adapter/agent-policy.mjs';
import {candidateSchema} from '../semantic-modeling/dsh-adapter/tools.mjs';
import {validateCandidate} from '../data-platform/semantic/definition.mjs';

test('every semantic role distinguishes durable business rules from observed validation evidence',()=>{
  const roles=['semantic-modeler','semantic-analyst','semantic-reviewer','semantic-coordinator','semantic-model-builder','semantic-modeling-agent'];
  const paths=[...roles.map(role=>`integrations/agent-presets/${role}/persona.md`),...['skill.md','analysis.md','review.md','team.md'].map(name=>`integrations/dsh-plugins/semantic-modeling/${name}`)];
  for(const path of paths){
    const text=readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
    assert.match(text,/businessDefinitions 只写稳定业务定义、计算规则和适用约束/,path);
    assert.match(text,/关联未匹配的明细按约定保留为未知或排除/,path);
    assert.match(text,/不补零销量组合/,path);
    assert.match(text,/当前 quantity 恒为 1、字段无 NULL、无未匹配或孤儿/,path);
    assert.match(text,/当前事实、分布、缺失率及对账结论只放 analysisReport\/validation\/evidence，不放 description 或 businessDefinitions/,path);
    assert.match(text,/不能按有没有数字机械删减/,path);
    assert.match(text,/夜班截至次日 8 点/,path);
    assert.match(text,/真实校验问题仍须处理并核验/,path);
  }
});

test('reviewer requests actual evidence and correction without turning observations into business definitions',()=>{
  for(const path of ['integrations/agent-presets/semantic-reviewer/persona.md','integrations/dsh-plugins/semantic-modeling/review.md']){
    const text=readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
    assert.match(text,/审核不得要求将数据质量证据或统计通过项补入 businessDefinitions/,path);
    assert.match(text,/缺少证据时要求责任岗位补齐独立报告和实际检查/,path);
    assert.match(text,/发现错误时要求实际修正后重新验证/,path);
  }
});

test('semantic skill runtime mirrors match authoritative documentation rules exactly',()=>{
  for(const name of ['skill.md','analysis.md','review.md','team.md']){
    const source=readFileSync(new URL(`../integrations/dsh-plugins/semantic-modeling/${name}`,import.meta.url),'utf8');
    const mirror=readFileSync(new URL(`../dsh-web/profiles/web/local-plugins/semantic-modeling/${name}`,import.meta.url),'utf8');
    assert.equal(mirror,source,name);
  }
});

test('semantic roles independently check dimensions and values before repeating metric relationships',()=>{
  const roles=['semantic-modeler','semantic-analyst','semantic-reviewer','semantic-coordinator','semantic-model-builder','semantic-modeling-agent'];
  const paths=[...roles.map(role=>`integrations/agent-presets/${role}/persona.md`),...['skill.md','analysis.md','review.md','team.md'].map(name=>`integrations/dsh-plugins/semantic-modeling/${name}`)];
  for(const path of paths){
    const text=readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
    assert.match(text,/独立核对字段业务含义、单位、计算公式、分母、数据范围和实际值/,path);
    assert.match(text,/不能照抄上游报告或回执结论/,path);
    assert.match(text,/不同量纲指标（如金额与份数）不得因数字相近解释业务关系/,path);
    assert.match(text,/quantity 恒为 1 仅能推出同范围销量等于明细行数，销售额还取决于单价/,path);
    assert.match(text,/汇总对账“一致”仅限相同业务指标、单位和范围/,path);
    assert.match(text,/没有必要或证据不足就不添加此类关系推断/,path);
  }
});

test('candidate guidance matches the strict tool contract and never admits even null target identity',()=>{
  const text=readFileSync(new URL('../integrations/dsh-plugins/semantic-modeling/skill.md',import.meta.url),'utf8');
  const documented=text.match(/candidate 顶层仅允许 `\{([^}]+)\}`/)[1].split(',');
  assert.deepEqual(documented.sort(),Object.keys(candidateSchema.properties).sort());
  assert.match(text,/即使值为 null 也不合法/);assert.match(text,/已有目标以 run\.publishTarget 固定/);
  const candidate={name:'销售额',description:'原值金额',base:{schema:'public',table:'sales',alias:'s'},grain:['id'],dimensions:[],measures:[{name:'销售额',aggregate:'sum',expression:{table:'s',column:'amount'},description:'金额原值'}],questions:[]};
  const catalog={database:'test',schemas:[{name:'public',tables:[{name:'sales',columns:[{name:'id',type:'integer'},{name:'amount',type:'numeric'}]}]}]};
  assert.doesNotThrow(()=>validateCandidate(candidate,catalog));
  for(const key of ['modelId','expectedVersion','runId','revision','publishTarget','analysisHash']){
    assert.ok(!Object.hasOwn(candidateSchema.properties,key),key);
    assert.throws(()=>validateCandidate({...candidate,[key]:null},catalog),e=>e.status===400&&e.message.includes(`"${key}"`),key);
  }
});

test('semantic preparation stays question-scoped without removing distinct, NULL or full validation obligations',()=>{
  for(const [role,skill,scope] of [['analyst','analysis.md',/不预做用户最终排名/],['modeler','skill.md',/不要为可选下钻或假想未来问题扩大分组/],['reviewer','review.md',/不逐项复制各组数值/]]){
    for(const path of [`integrations/agent-presets/semantic-${role}/persona.md`,`integrations/dsh-plugins/semantic-modeling/${skill}`]){
      const text=readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
      assert.match(text,scope,path);assert.match(text,/NULL/,path);assert.match(text,/distinct|去重计数/,path);assert.match(text,/实体键|实体\/事实粒度/,path);assert.match(text,/全量|完整核对/,path);
    }
  }
});

function execution(role,{child=false,preset=child?'semantic-coordinator':role,names=semanticRoleTools[role],depth=1}={}){
  const agent={session:{header:{id:'session-test',cwd:'D:/work',agentPreset:preset,...(child?{origin:'subagent',parentSession:'parent',delegationDepth:depth}:{})}},ctx:{}};
  agent.ctx.tools={get(name,scope){assert.equal(scope,agent,'role identity must inspect the actual native agent scope');return names.includes(name)?{name}:undefined;}};
  return {agent};
}

test('four official presets have mutually exclusive role capabilities and a readonly coordinator',()=>{
  for(const role of semanticRoleIds){assert.equal(getRole(execution(role)),role);assert.equal(new Set(semanticRoleTools[role]).size,semanticRoleTools[role].length);}
  const coordinator=semanticRoleTools['semantic-coordinator'];
  assert.deepEqual(Object.values(semanticDelegationTools).filter(t=>coordinator.includes(t)).sort(),['semantic_analyze','semantic_build','semantic_review']);
  for(const anchor of Object.values(semanticRoleAnchors))assert.ok(!coordinator.includes(anchor));
  assert.ok(!coordinator.includes('semantic_save_model'));assert.ok(!coordinator.includes('semantic_query_source'));
  assert.ok(!semanticRoleTools['semantic-reviewer'].includes('semantic_save_model'));assert.ok(!semanticRoleTools['semantic-reviewer'].includes('semantic_workflow'));
  assert.ok(!semanticRoleTools['semantic-analyst'].includes('semantic_workflow'));
});

test('snapshot reads reuse official role tools without granting remote writes or broader delegation',()=>{
  for(const role of semanticRoleIds){
    assert.ok(semanticRoleTools[role].includes('semantic_get_model'),role);
    assert.ok(semanticRoleTools[role].includes('semantic_query_model'),role);
  }
  for(const role of ['semantic-analyst','semantic-reviewer'])assert.ok(semanticRoleTools[role].includes('semantic_query_source'),role);
  for(const role of ['semantic-coordinator','semantic-modeler'])assert.ok(!semanticRoleTools[role].includes('semantic_query_source'),role);
  assert.ok(!semanticRoleTools['semantic-reviewer'].includes('semantic_start_analysis'));
});

test('official spawn children derive role from host registry masks, never from inherited preset or prompt labels',()=>{
  for(const role of Object.keys(semanticRoleAnchors)){
    const exec=execution(role,{child:true});exec.args={role:'semantic-coordinator',actor:{role:'semantic-reviewer'}};
    assert.equal(getRole(exec),role);
  }
  const all=Object.values(semanticRoleTools).flat();
  assert.throws(()=>getRole(execution('semantic-reviewer',{child:true,names:all})),e=>e.code==='SEMANTIC_ROLE_REQUIRED');
  assert.equal(getRole(execution('semantic-reviewer',{child:true,preset:'data-analyst'})),'semantic-reviewer');
  assert.equal(getRole(execution('semantic-coordinator',{preset:'data-analyst'})),'semantic-coordinator');
  assert.throws(()=>getRole(execution('semantic-reviewer',{child:true,preset:'data-analyst',names:all})),e=>e.code==='SEMANTIC_ROLE_REQUIRED');
  assert.throws(()=>getRole(execution('semantic-reviewer',{child:true,preset:'data-analyst',depth:2})),e=>e.code==='SEMANTIC_ROLE_REQUIRED');
  assert.throws(()=>getRole(execution('semantic-reviewer',{child:true,preset:'standard'})),e=>e.code==='SEMANTIC_ROLE_REQUIRED');
  assert.throws(()=>getRole(execution('semantic-reviewer',{child:true,depth:2})),e=>e.code==='SEMANTIC_ROLE_REQUIRED');
  assert.throws(()=>getRole(execution('semantic-reviewer',{preset:'semantic-modeler'})),e=>e.code==='SEMANTIC_ROLE_REQUIRED');
  assert.throws(()=>getRole({agent:{session:{header:{agentPreset:'semantic-reviewer'}}}}),e=>e.code==='SEMANTIC_ROLE_REQUIRED');
});

test('native coordinator delegates only official one-shot depth-one specialists with shared persona and masks',()=>{
  const text=readFileSync(new URL('../dsh-web/profiles/web/cordis.patch.yml',import.meta.url),'utf8');
  const profile=parse(text,{customTags:[{tag:'tag:yaml.org,2002:js',resolve:value=>value}]});
  const presets=profile.flatMap(entry=>entry.insert??[]).filter(row=>row.name==='@deepseek-ai/dsh-agent-preset');
  for(const role of semanticRoleIds){
    const preset=presets.find(row=>row.config.id===role);assert.ok(preset,role);
    const persona=preset.config.plugins.find(p=>p.name==='@deepseek-ai/dsh-persona');assert.ok(persona.config.prefix.includes(`/agent-presets/${role}/persona.md`));
    assert.equal(preset.config.plugins.find(p=>p.id==='analysis-role').config.role,role);
    const delegates=preset.config.plugins.filter(p=>p.name==='@deepseek-ai/dsh-tool-subagent');
    if(role!=='semantic-coordinator'){assert.equal(delegates.length,0);continue;}
    assert.equal(delegates.length,3);
    for(const [specialist,name] of Object.entries(semanticDelegationTools)){
      const delegation=delegates.find(p=>p.config.toolName===name);assert.ok(delegation,name);
      assert.equal(delegation.config.provider,'spawn');assert.equal(delegation.config.backgroundMode,'one-shot');assert.equal(delegation.config.enableRunInBackground,false);assert.equal(delegation.config.maxDepth,1);
      assert.ok(delegation.config.persona.includes(`/agent-presets/${specialist}/persona.md`));
      assert.ok(delegation.config.toolFilter.allow.includes(`/agent-presets/${specialist}/tools.json`));
    }
  }
});
