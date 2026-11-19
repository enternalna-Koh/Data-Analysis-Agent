import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
const root=resolve(import.meta.dirname,'..'),gw=join(root,'graphic-walker'),src=join(gw,'packages/graphic-walker/src'),require=createRequire(join(gw,'package.json'));
const {build}=require('esbuild'),React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
const built=await build({stdin:{contents:`export {NotebookTableBrowser,NotebookDrillContext} from './graphic-analysis/gw-adapter/integration/notebook-table-browser';export {GwPivotTable} from './graphic-analysis/gw-adapter/tables/PivotTable';`,resolveDir:root,loader:'tsx'},bundle:true,write:false,platform:'node',format:'cjs',target:'node24',alias:{'@':src},nodePaths:[join(gw,'node_modules')],external:['react','react/*','react-dom','react-dom/*','*?worker&inline','*.css'],logLevel:'silent'});
const module={exports:{}};new Function('require','module','exports',built.outputFiles[0].text)(name=>name.endsWith('.css')?'':name.includes('?worker')?class{}:require(name),module,module.exports);
const {NotebookTableBrowser,NotebookDrillContext,GwPivotTable}=module.exports;
test('actual React controls expose page size, page jump, whole-result filter/sort without persistence callbacks',()=>{
  let queries=0;const html=renderToStaticMarkup(React.createElement(NotebookTableBrowser,{columns:[{key:'amount',label:'金额',type:'number'}],loadPage:async()=>{queries++;return {rows:[],total:0}},note:'固定快照'}));
  assert.match(html,/aria-label="每页行数"/);assert.match(html,/value="50" selected=""/);for(const n of [20,50,100,200])assert.match(html,new RegExp(`value="${n}"`));
  for(const label of ['筛选字段','筛选条件','筛选值','排序字段','跳转页码'])assert.ok(html.includes(`aria-label="${label}"`));
  assert.match(html,/固定快照/);assert.equal(queries,0,'SSR does not submit queries or mutations.');
});
test('actual pivot adapter renders body-drill guidance only when a trusted snapshot context exists',()=>{
  const field={fid:'amount',name:'金额',analyticType:'measure',semanticType:'quantitative',aggName:'sum'};
  const rootNode={kind:'root',uniqueKey:'root',height:0,path:[],children:[],isCollapsed:false};
  const model={leftTree:rootNode,topTree:rootNode,metric:[[{amount_sum:7}]],isEmpty:false};
  const props={model,rows:[],columns:[field],defaultAggregated:true,loading:false,appearance:'light',enableCollapse:false,onHeaderCollapse:()=>{throw new Error('No collapse in SSR')}};
  const ordinary=renderToStaticMarkup(React.createElement(GwPivotTable,props));assert.doesNotMatch(ordinary,/点击数值单元格/);
  const notebook=renderToStaticMarkup(React.createElement(NotebookDrillContext.Provider,{value:{fields:[field],filters:[],folds:[],limit:-1,computation:()=>{throw new Error('No query in SSR')}}},React.createElement(GwPivotTable,props)));
  assert.match(notebook,/点击数值单元格查看组成数据（当前输入快照）/);
  assert.match(notebook,/分页查看汇总/);
});
test('complete public GW Notebook entry and shared SDK compile in memory without deploying assets',async()=>{
  const results=await Promise.all([
    build({entryPoints:[join(root,'graphic-analysis/ui/notebook-mount.tsx')],bundle:true,write:false,platform:'browser',format:'esm',target:'es2022',alias:{'@':src},nodePaths:[join(gw,'node_modules')],external:['*?worker&inline'],loader:{'.css':'text','.png':'dataurl'},define:{'process.env.NODE_ENV':'"production"'},logLevel:'silent'}),
    build({entryPoints:[join(root,'packages/table-sdk/index.mjs')],bundle:true,write:false,platform:'browser',format:'esm',target:'es2022',define:{'process.env.NODE_ENV':'"production"'},logLevel:'silent'})
  ]);assert.ok(results.every(result=>result.outputFiles[0].text.length>100));
});
