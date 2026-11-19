import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {outputIsCurrent} from '../integrations/briefer-extensions/local-lineage.js';
const source=await readFile(new URL('../integrations/briefer-extensions/local-analysis.js',import.meta.url),'utf8');
const select=(start,end)=>{const a=source.indexOf(start),b=source.indexOf(end,a+start.length);assert.ok(a>=0&&b>a);return source.slice(a,b);};
const guards=select('function version(', '// Never replay a persisted queue');
const body=select("    if (method === 'outputs.register')", "    if (method === 'gw.write')");
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const hash=text=>createHash('sha256').update(text).digest('hex');
const canonicalJSON=value=>JSON.stringify((function normalize(v){return Array.isArray(v)?v.map(normalize):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,normalize(v[k])])):v;})(value));
function fixture({onRead=()=>{},onPut=()=>{},failPersist=false}={}){
  const state={revision:'r1',reads:0,puts:0,persists:0,registered:null},active=new Map(),operations=new Map();
  const block={attrs:{renderer:'gw',gw:{input:{outputName:'data'},spec:{metric:'amount',aggregation:'sum'}},output:{outputId:'source-output'}},getAttribute(key){return this.attrs[key];}};
  const blocks=new Map([['gw',block]]),doc={blocks,ydoc:{getMap:()=>operations}};
  const args={documentId:'doc',blockId:'gw',expectedRevision:'r1',sourceOutputId:'source-output',outputName:'registered',rows:[{amount:32}],columns:[{key:'amount',type:'number'}],operationId:'operation'};
  const sourceOutput={outputId:'source-output',runId:'source-run'};
  const readDoc=()=>({revision:state.revision,blocks:[{id:'gw',language:'gw',gw:structuredClone(blocks.get('gw')?.getAttribute('gw'))}]});
  const check=(ok,code,message)=>{if(!ok)throw Object.assign(new Error(message),{code});};
  const deps={method:'outputs.register',doc,document:{title:'test'},workspaceId:'workspace',active,readDoc,check,hash,canonicalJSON,clone:structuredClone,
    outputs:()=>({read:async()=>{state.reads++;await onRead({state,block,blocks,active,sourceOutput});return sourceOutput;},put:async(scope,frame)=>{state.puts++;state.registered={...structuredClone(scope),...structuredClone(frame),outputId:'registered-output'};await onPut({state,block,blocks,active});return state.registered;}}),
    outputSummary:({rows,...value})=>value,outputIsCurrent,executionStates:()=>new Map(),
    persistor:{persist:async()=>{state.persists++;if(failPersist&&state.persists===1)throw new Error('Injected disk failure');}},
  };
  const invoke=new AsyncFunction(...Object.keys(deps),'args',guards+body);
  return {state,block,args,sourceOutput,invoke:input=>invoke(...Object.values(deps),input??args)};
}
test('register rejects configuration changed during source read before any snapshot is written',async()=>{
  const f=fixture({onRead:async({state,block})=>{block.attrs.gw.spec.aggregation='avg';state.revision='changed';}});
  await assert.rejects(f.invoke(),{code:'VERSION_CONFLICT'});assert.equal(f.state.puts,0);assert.equal(f.state.persists,0);
});
test('register rejects source output switched during source read even when content revision is unchanged',async()=>{
  const f=fixture({onRead:async({block})=>{block.attrs.output.outputId='new-source';}});
  await assert.rejects(f.invoke(),{code:'OUTPUT_SCOPE'});assert.equal(f.state.puts,0);
});
test('register rejects a queue becoming active while source read awaits',async()=>{
  const f=fixture({onRead:async({active})=>{active.set('run',{run:{documentId:'doc'}});}});
  await assert.rejects(f.invoke(),{code:'EXECUTION_BUSY'});assert.equal(f.state.puts,0);
});
test('register re-resolves a block replaced during source read instead of following a detached object',async()=>{
  const f=fixture({onRead:async({blocks})=>{blocks.set('gw',{getAttribute:key=>key==='renderer'?'markdown':undefined});}});
  await assert.rejects(f.invoke(),{code:'OUTPUT_SCOPE'});assert.equal(f.state.puts,0);
});
test('register retains the checked config fingerprint if config changes while immutable output is saved',async()=>{
  const f=fixture({onPut:async({state,block})=>{block.attrs.gw.spec.aggregation='avg';state.revision='new-config';}});
  const originalHash=hash(canonicalJSON(f.block.attrs.gw)),result=await f.invoke();
  assert.equal(result.sourceFingerprint,originalHash);assert.notEqual(result.sourceFingerprint,hash(canonicalJSON(f.block.attrs.gw)));
  assert.equal(result.sourceRevision,'r1');assert.equal(result.currentRevision,'new-config');assert.equal(result.documentChanged,true);assert.equal(result.stale,true);
});
test('layout-only change is reported separately and does not invent a new output freshness rule',async()=>{
  const original=await fixture().invoke();
  const f=fixture({onPut:async({state})=>{state.revision='layout-only';}}),result=await f.invoke();
  assert.equal(result.documentChanged,true);assert.equal(result.currentRevision,'layout-only');
  assert.equal(result.sourceFingerprint,original.sourceFingerprint);assert.equal(result.stale,original.stale);
  // The legacy registration route carries no verified execution ownership. Keep
  // existing outputIsCurrent semantics instead of promoting it into evidence.
  assert.equal(original.stale,true);
});
test('persist retry reuses the immutable snapshot and rejects changed operation arguments',async()=>{
  const f=fixture({failPersist:true});await assert.rejects(f.invoke(),/Injected disk failure/);
  const result=await f.invoke();assert.equal(result.duplicate,true);assert.equal(f.state.puts,1);assert.equal(f.state.reads,1);assert.equal(f.state.persists,2);
  await assert.rejects(f.invoke({...f.args,outputName:'another'}),{code:'OPERATION_ID_REUSED'});assert.equal(f.state.puts,1);
});
test('source-read failure cannot write or cache a registered output',async()=>{
  const f=fixture({onRead:async()=>{throw new Error('Read unavailable');}});
  await assert.rejects(f.invoke(),/Read unavailable/);assert.equal(f.state.puts,0);assert.equal(f.state.persists,0);
});
