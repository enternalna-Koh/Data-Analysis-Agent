import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {definitions} from '../briefer-integration/contracts/index.mjs';
import {validatePivot} from '../briefer-integration/contracts/pivot.mjs';
import {pivotSnapshot} from '../graphic-analysis/gw-adapter/tables/pivot-model.mjs';
import {pivotAsTable} from '../packages/table-sdk/modules/pivot/model.mjs';
import {createGwConfig} from '../briefer-integration/service/notebook-workflow.mjs';

// Compile the actual source in memory; do not rebuild the running host bundle.
const gw=resolve(import.meta.dirname,'../graphic-walker'),src=join(gw,'packages/graphic-walker/src'),require=createRequire(join(gw,'package.json'));
const built=await require('esbuild').build({stdin:{contents:`export {queryPivotTable} from './components/pivotTable/query';export {buildPivotTable} from './workers/buildPivotTable';export {fromSnapshot,exportFullRaw} from './models/visSpecHistory';export {query,createPivot,describePivot,pivotData,readHistory,validateHistory} from '../../../../graphic-analysis/gw-adapter/integration/server';`,resolveDir:src,loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',target:'node24',alias:{'@':src},nodePaths:[join(gw,'node_modules')],external:['*?worker&inline'],logLevel:'silent'});
const module={exports:{}};new Function('require','module','exports',built.outputFiles[0].text)(require,module,module.exports);
const {queryPivotTable,buildPivotTable,query,createPivot,describePivot,pivotData,fromSnapshot,exportFullRaw}=module.exports;
const dimension=fid=>({fid,name:fid,analyticType:'dimension',semanticType:'nominal'});
const measure=fid=>({fid,name:fid,analyticType:'measure',semanticType:'quantitative',aggName:'sum'});
const fields=[dimension('country'),dimension('continent'),dimension('genre'),measure('sales'),measure('invoices')];
const source=[{country:'USA',sales:523.06},{country:'Canada',sales:303.96},{country:'France',sales:195.10},{country:'Brazil',sales:190.10},{country:'Germany',sales:156.48},{country:'Argentina',sales:37.62}];
const design={rows:['country'],columns:[],metrics:[{field:'sales',aggregate:'sum'}]};
const make=pivot=>createPivot({...design,...pivot},fields,'test-pivot').chart;
const display=(chart,rows)=>queryPivotTable({computation:payload=>query(rows,JSON.parse(JSON.stringify(payload))),fields,rows:chart.encodings.rows,columns:chart.encodings.columns,filters:chart.encodings.filters,defaultAggregated:true,limit:-1,showTableSummary:true,collapsedPaths:[]},async(...args)=>buildPivotTable(...args));
const visible=tree=>tree.children.filter(node=>node.kind==='value').map(node=>node.value);

test('descending input is numeric evidence only; the real GW and SDK display default dimension order',async()=>{
  const chart=make(),evidence=await pivotData(source,chart,{offset:0,limit:20}),model=await display(chart,source);
  assert.equal(evidence.leaf.rows[0].country,'USA');assert.equal(visible(model.leftTree)[0],'Argentina');
  assert.deepEqual(evidence.leafOrder,{kind:'aggregation-evidence-order',isDisplayOrder:false,rankingEvidence:false,sortApplied:false});
  assert.equal(evidence.design.sorting.effective.basis,'dimension-values');assert.equal(evidence.design.sorting.effective.direction,'ascending');
  assert.equal(evidence.design.sorting.renderedOrderVerified,false);assert.equal(evidence.design.sorting.evidence,'inferred-from-saved-configuration');
  const {snapshot}=pivotSnapshot({model,rows:chart.encodings.rows,columns:chart.encodings.columns,enableCollapse:true,formatDimension:node=>node.kind==='summary'?'total':String(node.value),measureLabel:field=>field.name,cellValue:(row,field)=>String(row[field.fid+'_sum']??'')});
  assert.equal(pivotAsTable(snapshot).rows[1].r0,'Argentina','The display adapter preserves the core tree; it does not rank input rows');
  assert.match(evidence.note,/不核验浏览器展示排序/);
});

test('existing core metric sort is reported from saved config but leaf still does not prove rendered order',async()=>{
  const chart=make();chart.encodings.rows[0].sort='descending';
  const shuffled=[source[3],source[5],source[2],source[1],source[0],source[4]];
  const evidence=await pivotData(shuffled,chart,{offset:0,limit:20}),model=await display(chart,shuffled),sort=evidence.design.sorting;
  assert.equal(evidence.leaf.rows[0].country,'Brazil');assert.equal(visible(model.leftTree)[0],'USA');
  assert.deepEqual(sort.configuredFields.rows,[{field:'country',sort:'descending'}]);
  assert.equal(sort.effective.axis,'row');assert.equal(sort.effective.direction,'descending');assert.equal(sort.effective.metric.key,'sales_sum');
  assert.equal(sort.effective.basis,'opposite-axis-first-metric');assert.equal(sort.renderedOrderVerified,false);assert.equal(evidence.leafOrder.rankingEvidence,false);
});

test('metric-axis rows uses the actual column-sort selection',async()=>{
  const chart=make({rows:[],columns:['country'],metricAxis:'rows'});chart.encodings.columns[0].sort='descending';
  const sort=describePivot(chart).sorting,model=await display(chart,[...source].reverse());
  assert.equal(sort.effective.axis,'column');assert.equal(sort.effective.metric.field,'sales');assert.equal(visible(model.topTree)[0],'USA');
});

test('cross-axis sorting documents first visible path rather than claiming grand-total ranking',async()=>{
  const chart=make({columns:['genre'],metrics:[{field:'sales',aggregate:'sum'},{field:'invoices',aggregate:'sum'}]});chart.encodings.rows[0].sort='descending';
  const data=[{country:'USA',genre:'Jazz',sales:10,invoices:1},{country:'USA',genre:'Rock',sales:100,invoices:1},{country:'Canada',genre:'Jazz',sales:20,invoices:1},{country:'Canada',genre:'Rock',sales:1,invoices:1}];
  const sort=describePivot(chart).sorting,model=await display(chart,data);
  assert.deepEqual(visible(model.leftTree),['Canada','USA'],'First visible Jazz values sort differently from total sales');
  assert.equal(sort.effective.metric.field,'sales');assert.equal(sort.effective.oppositeAxisReference,'first-visible-dimension-path');
  assert.equal(sort.limitations.browserCollapseStateObserved,false);assert.equal(sort.effective.levels,'last-dimension-within-each-parent');
  const nested=make({rows:['continent','country']});nested.encodings.rows[1].sort='descending';
  assert.equal(describePivot(nested).sorting.effective.dimensionField,'country');assert.equal(describePivot(nested).sorting.limitations.outerLevels,'ascending-dimension-values');
});

test('raw stored sorts do not imply an effective sort when both shelves contain measures',()=>{
  const chart=make();chart.encodings.rows.push({...fields.find(field=>field.fid==='invoices'),sort:'descending'});chart.encodings.rows[0].sort='descending';
  const sort=describePivot(chart).sorting;
  assert.equal(sort.configuredFields.rows[0].sort,'descending');assert.equal(sort.effective.axis,'both');assert.equal(sort.effective.basis,'dimension-values');assert.equal(sort.effective.direction,'ascending');
});

test('write contract accepts only explicit, unambiguous metric sorting and explicit clearing',()=>{
  assert.throws(()=>validatePivot({...design,sort:'descending'}),{code:'INVALID_PIVOT'});
  validatePivot({...design,sort:{axis:'rows',direction:'descending'}});
  validatePivot({...design,rows:[],columns:['country'],metricAxis:'rows',sort:{axis:'columns',direction:'ascending'}});
  validatePivot({...design,sort:{direction:'none'}});
  for(const invalid of [
    {...design,sort:{direction:'descending'}},
    {...design,sort:{axis:'rows',direction:'none'}},
    {...design,sort:{axis:'rows',direction:'descending',field:'invoices'}},
    {...design,sort:{axis:'rows',direction:'descending',secondary:'country'}},
    {...design,rows:['continent','country'],sort:{axis:'rows',direction:'descending'}},
    {...design,columns:['genre'],sort:{axis:'rows',direction:'descending'}},
    {...design,metricAxis:'rows',sort:{axis:'rows',direction:'descending'}},
  ])assert.throws(()=>validatePivot(invalid),{code:'INVALID_PIVOT'});
  const made=createPivot(design,fields,'test-pivot'),sort=describePivot(made.chart).sorting;
  assert.equal(sort.limitations.writePivotCanSetSort,true);assert.equal(sort.limitations.writePivotUpdateClearsFieldSort,false);
  made.chart.encodings.rows[0].sort='descending';
  const updated=createPivot({...design,numberFormat:',.2f'},fields,'test-pivot',exportFullRaw(fromSnapshot(made.chart)));
  assert.equal(updated.chart.encodings.rows[0].sort,'descending');assert.equal(describePivot(updated.chart).sorting.effective.basis,'opposite-axis-first-metric');
  assert.match(definitions.find(tool=>tool.name==='briefer_read_pivot').description,/不得据此声称 UI 已按指标排序/);
});

test('authored row/column metric sort reaches the real core tree; Top N membership stays upstream',async()=>{
  const topFive=source.slice(0,5),descending=topFive.map(row=>row.country),ascending=descending.toReversed();
  for(const axis of ['rows','columns'])for(const direction of ['ascending','descending']){
    const config=axis==='rows'?design:{...design,rows:[],columns:['country'],metricAxis:'rows'};
    const chart=make({...config,sort:{axis,direction}}),model=await display(chart,topFive.toReversed());
    assert.deepEqual(visible(axis==='rows'?model.leftTree:model.topTree),direction==='descending'?descending:ascending);
    assert.equal(chart.config.limit,-1,'sorting must never add an implicit Top N or omit members');
    const evidence=await pivotData(topFive,chart,{offset:0,limit:20});
    assert.equal(evidence.leaf.rowCount,5);assert.equal(evidence.design.sorting.effective.direction,direction);
    assert.equal(evidence.leafOrder.isDisplayOrder,false);assert.equal(evidence.design.sorting.renderedOrderVerified,false);
  }
});

test('public Notebook authoring and history validation preserve sorted updates and unchanged fixed input',async()=>{
  const args={documentId:'11111111-1111-4111-a111-111111111111',operationId:'sorted-pivot',input:{producerBlockId:'22222222-2222-4222-a222-222222222222',outputName:'facts',binding:'upstream'},pivot:{...design,sort:{axis:'rows',direction:'descending'}}};
  const created=createGwConfig(module.exports,args,fields),changed={...args,operationId:'style',pivot:{...design,numberFormat:',.2f'}};
  const updated=createGwConfig(module.exports,changed,fields,created),chart=module.exports.readHistory(updated.spec.histories[0]);
  assert.deepEqual(updated.input,args.input);assert.deepEqual(createGwConfig(module.exports,changed,fields,updated),updated);
  assert.deepEqual(visible((await display(chart,source)).leftTree),source.map(row=>row.country));
  assert.equal(describePivot(chart).sorting.effective.direction,'descending');
});

test('only the opposite first metric ranks; ties have no invented secondary-order guarantee',async()=>{
  const chart=make({metrics:[{field:'invoices',aggregate:'sum'},{field:'sales',aggregate:'sum'}],sort:{axis:'rows',direction:'descending'}});
  const data=[{country:'Zeta',invoices:1,sales:100},{country:'Alpha',invoices:4,sales:1},{country:'Beta',invoices:4,sales:10},{country:'Eta',invoices:2,sales:20}];
  const order=visible((await display(chart,data)).leftTree),byCountry=new Map(data.map(row=>[row.country,row.invoices]));
  assert.deepEqual(order.map(country=>byCountry.get(country)),[4,4,2,1]);assert.deepEqual(new Set(order.slice(0,2)),new Set(['Alpha','Beta']));
  assert.equal(describePivot(chart).sorting.effective.metric.field,'invoices');
  assert.equal(describePivot(chart).sorting.limitations.tieBreak,'core-defined-no-secondary-key-contract');
});

test('valid omitted manual sort is preserved with idempotent history; explicit clear restores dimension order',async()=>{
  const chart=make();chart.encodings.rows[0].sort='descending';
  const original=exportFullRaw(fromSnapshot(chart)),update={...design,numberFormat:',.2f'};
  const first=createPivot(update,fields,'test-pivot',original),second=createPivot(update,fields,'test-pivot',first.history);
  assert.equal(second.history,first.history);assert.deepEqual(visible((await display(first.chart,source)).leftTree),source.map(row=>row.country));
  assert.equal(chart.encodings.rows[0].sort,'descending','input history/chart must not be mutated');
  const clear={...design,sort:{direction:'none'}},cleared=createPivot(clear,fields,'test-pivot',first.history);
  assert.equal(cleared.chart.encodings.rows[0].sort,undefined);assert.equal(visible((await display(cleared.chart,source)).leftTree)[0],'Argentina');
  assert.equal(createPivot(clear,fields,'test-pivot',cleared.history).history,cleared.history);
});

test('omitted sort never silently changes its metric or drops unsupported manual sorting',()=>{
  const made=createPivot({...design,sort:{axis:'rows',direction:'descending'}},fields,'test-pivot');
  for(const changed of [
    {...design,rows:['genre']},
    {...design,metrics:[{field:'sales',aggregate:'mean'}]},
    {...design,metrics:[{field:'invoices',aggregate:'sum'},{field:'sales',aggregate:'sum'}]},
    {...design,rows:[],columns:['country'],metricAxis:'rows'},
    {...design,rows:['continent','country']},
    {...design,columns:['genre']},
  ])assert.throws(()=>createPivot(changed,fields,'test-pivot',made.history),/无法安全保留已有透视排序/);
  const cross=make({columns:['genre']});cross.encodings.rows[0].sort='descending';
  const crossHistory=exportFullRaw(fromSnapshot(cross));
  assert.throws(()=>createPivot({...design,columns:['genre'],numberFormat:',.2f'},fields,'test-pivot',crossHistory),/无法安全保留/);
  const clear=createPivot({...design,columns:['genre'],sort:{direction:'none'}},fields,'test-pivot',crossHistory);
  assert.equal(clear.chart.encodings.rows[0].sort,undefined);
  // A new explicit sort can deliberately choose another valid first metric.
  const changed=createPivot({...design,metrics:[{field:'invoices',aggregate:'sum'}],sort:{axis:'rows',direction:'ascending'}},fields,'test-pivot',made.history);
  assert.equal(describePivot(changed.chart).sorting.effective.metric.field,'invoices');
  assert.throws(()=>make({rows:[],columns:['country'],sort:{axis:'columns',direction:'descending'}}),/对侧轴/);
  const columns=createPivot({...design,rows:[],columns:['country'],metricAxis:'rows',sort:{axis:'columns',direction:'descending'}},fields,'test-pivot');
  const inherited=createPivot({...design,rows:[],columns:['country'],sort:{axis:'columns',direction:'ascending'}},fields,'test-pivot',columns.history);
  assert.equal(describePivot(inherited.chart).sorting.effective.direction,'ascending','an update may inherit its saved metricAxis');
});

test('evidence pagination retains aggregate values and makes no display ranking claim',async()=>{
  const chart=make(),all=await pivotData(source,chart,{offset:0,limit:20}),page=await pivotData(source,chart,{offset:2,limit:2}),empty=await pivotData([],chart,{offset:0,limit:20});
  assert.deepEqual(page.leaf.rows,all.leaf.rows.slice(2,4));assert.deepEqual(page.grandTotal,all.grandTotal);assert.equal(page.leaf.hasMore,true);
  assert.deepEqual(empty.leaf.rows,[]);assert.equal(empty.leafOrder.isDisplayOrder,false);assert.equal(empty.design.sorting.renderedOrderVerified,false);
});
