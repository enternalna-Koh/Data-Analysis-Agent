import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {brieferCoordinatorTools} from '../briefer-integration/dsh-adapter/agent-policy.mjs';
import {capabilities} from '../briefer-integration/contracts/index.mjs';
const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const load=name=>import(pathToFileURL(require.resolve(name)).href);
const {Context}=await load('@deepseek-ai/cordis');
const {ToolRuntime,defineTool}=await load('@deepseek-ai/dsh-tools');
const {SystemPrompt}=await load('@deepseek-ai/dsh-system-prompt');
const {createScope}=await load('@deepseek-ai/dsh-scope');
const base={documentId:'11111111-1111-4111-a111-111111111111',expectedRevision:'a'.repeat(64),operationId:'sort-pivot',autoRun:false,input:{producerBlockId:'22222222-2222-4222-a222-222222222222',outputName:'sales',binding:'upstream'}};
const design={rows:['country'],columns:[],metrics:[{field:'sales',aggregate:'sum'}]};
function fixture(){
  const ctx=new Context();new SystemPrompt(ctx,{includeHarnessIdentity:false,includeRuntimeContext:false});
  const runtime=new ToolRuntime(ctx),calls=[],stages=[];
  const service={checkAnalysisStage:async(method,args)=>stages.push({method,args}),call:async(method,args)=>{calls.push({method,args});return{saved:true,revision:'b'.repeat(64)};}};
  for(const tool of createBrieferTools({defineTool,service,project:async()=>({id:'owned'}),defaultWorkspace:'D:/owned'}))runtime.register(tool);
  const agent={session:{header:{id:'specialist',cwd:'D:/owned',agentPreset:'notebook-workflow'}}};agent.ctx=createScope(ctx,agent).ctx;
  const execute=pivot=>runtime.execute({agent,name:'briefer_write_pivot',arguments:{...base,pivot},callId:crypto.randomUUID(),signal:new AbortController().signal});
  return{runtime,agent,calls,stages,execute};
}

test('official defineTool and registered schemas expose exactly the supported nested sort contract',()=>{
  const f=fixture(),tool=f.runtime.schemas(f.agent).find(t=>t.name==='briefer_write_pivot');
  const sort=tool.parameters.properties.pivot.properties.sort;
  assert.deepEqual(sort.required,['direction']);assert.equal(sort.additionalProperties,false);
  assert.deepEqual(sort.properties.axis.enum,['rows','columns']);assert.deepEqual(sort.properties.direction.enum,['ascending','descending','none']);
  assert.equal(sort.properties.secondary,undefined);assert.equal(sort.properties.field,undefined);
  assert.match(f.runtime.schemas(f.agent).find(t=>t.name==='briefer_read_pivot').description,/支持单层维度/);
  assert.equal(capabilities().pivot.sorting.secondaryKey,false);assert.deepEqual(capabilities().pivot.sorting.clear,{direction:'none'});
});

test('real ToolRuntime preserves explicit sort/clear and leaves omitted sort absent through normal dispatch',async()=>{
  const f=fixture();
  for(const sort of [{axis:'rows',direction:'descending'},{direction:'none'},undefined]){
    const pivot={...design,...(sort===undefined?{}:{sort})},result=await f.execute(pivot);
    assert.equal(result.isError,false,JSON.stringify(result));assert.deepEqual(f.calls.at(-1).args.pivot,pivot);
    assert.equal(Object.hasOwn(f.calls.at(-1).args.pivot,'sort'),sort!==undefined);
  }
  assert.equal(f.calls.length,3);assert.equal(f.stages.length,3);
  assert.ok(f.calls.every(row=>row.method==='gw.write'&&row.args.projectId==='owned'&&row.args.sessionId==='specialist'));
});

test('native shape/schema validation rejects unsupported sorting before service submission',async()=>{
  const f=fixture();
  for(const pivot of [
    {...design,sort:{axis:'rows',direction:'desc'}},
    {...design,sort:{axis:'rows',direction:'descending',secondary:'country'}},
    {...design,sort:{axis:'rows',direction:'none'}},
    {...design,sort:{direction:'descending'}},
    {...design,columns:['genre'],sort:{axis:'rows',direction:'descending'}},
    {...design,rows:['country','city'],sort:{axis:'rows',direction:'descending'}},
  ])assert.equal((await f.execute(pivot)).isError,true);
  assert.equal(f.calls.length,0);assert.equal(f.stages.length,0);
});

test('coordinator tool restrictions still exclude pivot authoring after schema expansion',async()=>{
  const f=fixture(),release=f.agent.ctx.tools.restrict({allow:brieferCoordinatorTools});
  try{
    assert.ok(!f.runtime.schemas(f.agent).some(t=>t.name==='briefer_write_pivot'));
    assert.equal((await f.execute({...design,sort:{axis:'rows',direction:'descending'}})).isError,true);assert.equal(f.calls.length,0);
  }finally{release();}
});
