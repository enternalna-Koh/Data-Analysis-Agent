import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import vm from 'node:vm';

const root=resolve(import.meta.dirname,'..');
const gwRequire=createRequire(resolve(root,'graphic-walker/package.json'));
const {build}=gwRequire('esbuild');
async function loadUI(file){
  const built=await build({entryPoints:[resolve(root,'briefer-integration/native-ui',file)],bundle:true,write:false,format:'cjs',platform:'node',jsx:'transform',plugins:[{name:'ui-test-boundaries',setup(builder){
    builder.onResolve({filter:/^react$/},()=>({path:gwRequire.resolve('react')}));
    builder.onResolve({filter:/^briefer-original:.*$|^\.\/(runtime|metric-insertion)$/},args=>({path:args.path,namespace:'stub'}));
    builder.onLoad({filter:/.*/,namespace:'stub'},args=>({contents:args.path==='react'?'export default {}; export function useState(){}; export function useEffect(){};':args.path==='./runtime'?'export const runtime={};':args.path==='./metric-insertion'?'export function outputsBeforeInsertion(){throw new Error("Insertion UI is outside this pure freshness test")};':'export default function NativeBlock(){};',loader:'js'}));
  }}]});
  const module={exports:{}};
  vm.runInNewContext(built.outputFiles[0].text,{module,exports:module.exports,console,Set,Map,setTimeout,clearTimeout,setInterval,clearInterval,process:{env:{NODE_ENV:'production'}}});
  return module.exports;
}
const {getCodeExecutionNotice}=await loadUI('code-block.tsx');
const {selectInlineOutput}=await loadUI('outputs.tsx');
const current={outputId:'latest',producerBlockId:'cell-a',name:'monthly',completeness:'complete',stale:false,outputOwnershipHint:'explicit-python'};
const historical={...current,outputId:'older',stale:true};
const attrs={id:'cell-a',notebookOutputs:[{outputId:'latest'}],notebookExecution:{executionId:'exec-latest',status:'succeeded',staleInputs:false}};
const catalog={outputs:[current,historical],loaded:true,checking:false,error:''};

test('history does not make the current cell output look stale',()=>{
  assert.equal(getCodeExecutionNotice(attrs,catalog).kind,'current');
  assert.equal(getCodeExecutionNotice(attrs,{...catalog,outputs:[{...current,stale:true},historical]}).kind,'stale');
});
test('failed/cancelled/running execution never advertises retained results as current',()=>{
  for(const status of ['failed','cancelled','running']){
    const notice=getCodeExecutionNotice({...attrs,notebookExecution:{...attrs.notebookExecution,status}},catalog);
    assert.equal(notice.kind,status);
    assert.match(notice.text,/上次表格结果/);
  }
});
test('dirty inputs and incomplete freshness evidence do not claim current results',()=>{
  assert.equal(getCodeExecutionNotice({...attrs,notebookExecution:{...attrs.notebookExecution,staleInputs:true}},catalog).kind,'stale');
  assert.equal(getCodeExecutionNotice(attrs,{...catalog,checking:true}).kind,'checking');
  assert.equal(getCodeExecutionNotice(attrs,{...catalog,outputs:[]}).kind,'unknown');
  assert.equal(getCodeExecutionNotice(attrs,{...catalog,error:'offline'}).kind,'unknown');
  assert.equal(getCodeExecutionNotice({...attrs,notebookOutputs:[]},catalog),null);
});
test('inline chart excludes stale results and unrelated producers',()=>{
  assert.equal(selectInlineOutput([historical,{...current,outputId:'unrelated',producerBlockId:'cell-b'},current],'cell-a').outputId,'latest');
  assert.throws(()=>selectInlineOutput([historical],'cell-a'),/过期/);
  assert.throws(()=>selectInlineOutput([{...current,stale:undefined}],'cell-a'),/尚未验证/);
  assert.throws(()=>selectInlineOutput([{...current,completeness:'preview'}],'cell-a'),/完整表格/);
});
test('multiple current tables require an explicit input selection',()=>{
  assert.throws(()=>selectInlineOutput([current,{...current,outputId:'second',name:'customer'}],'cell-a'),/多个表格/);
});
test('implicit and legacy captures never claim confirmed producer ownership',()=>{
  for(const outputOwnershipHint of ['implicit-python','unverified',undefined]){
    const output={...current,outputOwnershipHint};
    assert.equal(getCodeExecutionNotice(attrs,{...catalog,outputs:[output]}).kind,'unknown');
    assert.throws(()=>selectInlineOutput([output],'cell-a'),/归属尚未验证/);
  }
  const sql={...current,outputOwnershipHint:'sql-result'};
  assert.equal(getCodeExecutionNotice(attrs,{...catalog,outputs:[sql]}).kind,'current');
  assert.equal(selectInlineOutput([{...current,outputId:'old-global',outputOwnershipHint:'implicit-python'},sql],'cell-a').outputId,'latest');
});
