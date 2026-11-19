import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { movePivotEntry, movePivotMetrics, notebookTableColumns, notebookViewKind, pivotEntries, selectNotebookView, toNotebookPivot } from '../graphic-analysis/gw-adapter/integration/notebook-pivot.mjs';
import {createNotebookSpecChannel,synchronizeNotebookEditor} from '../graphic-analysis/ui/notebook-spec-sync.mjs';

const root=resolve(import.meta.dirname,'..'), gw=join(root,'graphic-walker'), src=join(gw,'packages/graphic-walker/src');
const require=createRequire(join(gw,'package.json')), temporary=await mkdtemp(join(tmpdir(),'notebook-pivot-'));
after(()=>rm(temporary,{recursive:true,force:true}));
await require('esbuild').build({stdin:{contents:`
  export {VizSpecStore} from './store/visualSpecStore';
  export {queryPivotTable} from './components/pivotTable/query';
  export {buildPivotTable} from './workers/buildPivotTable';
  export {query,createPivot,pivotData} from '../../../../graphic-analysis/gw-adapter/integration/server';
  export {getMeaAggKey} from './utils';
  export {getViewEncodingFields} from './store/storeStateLib';
  export {specToWorkflow} from './utils/workflow';
`,resolveDir:src,loader:'ts'},outfile:join(temporary,'runtime.cjs'),bundle:true,platform:'node',format:'cjs',target:'node24',alias:{'@':src},nodePaths:[join(gw,'node_modules')],external:['*?worker&inline'],logLevel:'silent'});
const {VizSpecStore,queryPivotTable,buildPivotTable,query,getMeaAggKey,createPivot,pivotData,getViewEncodingFields,specToWorkflow}=require(join(temporary,'runtime.cjs'));
// GW emits a documented editor event; no DOM or rendering is used in these state/query tests.
globalThis.document ??= new EventTarget();
const dim=fid=>({fid,name:fid,analyticType:'dimension',semanticType:'nominal'});
const mea=fid=>({fid,name:fid,analyticType:'measure',semanticType:'quantitative',aggName:'sum'});
const fields=[dim('station'),dim('issue'),dim('line'),mea('seconds')];
function add(store,fid,axis){for(const pool of ['dimensions','measures']){const index=store.currentEncodings[pool].findIndex(f=>f.fid===fid);if(index>=0){store.moveField(pool,index,axis,store.currentEncodings[axis].length);return;}}throw Error(`Unknown ${fid}`);}
function initial(){const store=new VizSpecStore(fields);store.setVisualConfig('geoms',['bar']);add(store,'station','columns');add(store,'seconds','rows');store.setVisualConfig('limit',1);add(store,'line','filters');store.writeFilter(0,{type:'one of',value:['A','B']});return store;}

test('new pivot is a separate full-input view, retaining original chart history and filters',()=>{
  const s=initial(), original=s.exportAllCharts()[0], id=s.currentVis.visId;
  const pivotId=selectNotebookView(s,'pivot');
  assert.equal(s.visLength,2);assert.notEqual(pivotId,id);assert.equal(s.config.geoms[0],'table');
  assert.equal(s.config.limit,-1);assert.equal(s.config.defaultAggregated,true);
  assert.equal(s.exportAllCharts()[0],original);
  assert.deepEqual(s.currentEncodings.filters[0].rule,{type:'one of',value:['A','B']});
  assert.deepEqual(s.currentEncodings.rows.map(f=>f.fid),['station']);
  assert.deepEqual(s.currentEncodings.columns.map(f=>f.fid),['seconds']);
  assert.ok(s.canUndo,'The new pivot conversion must enter GW history');
});

test('saved raw table reopens as flat data, retains encoded column order and every duplicate record',async()=>{
  const s=new VizSpecStore([...fields,dim('Start time')]);
  s.setVisualConfig('geoms',['table']);s.setVisualConfig('defaultAggregated',false);s.setVisualConfig('limit',-1);
  for(const fid of ['station','seconds','Start time','issue','line'])add(s,fid,'columns');
  const restored=new VizSpecStore([...fields,dim('Start time')]);restored.importRaw(s.exportAllCharts());
  const chart=restored.currentVis;
  assert.equal(notebookViewKind(chart),'data','The saved config, not transient UI state, selects the flat table');
  const sourceOrder=['station','seconds','Start time','issue','line'];
  const columns=notebookTableColumns(getViewEncodingFields(chart.encodings,'table'),chart.config.defaultAggregated,getMeaAggKey,sourceOrder);
  assert.deepEqual(columns.map(c=>c.key),['station','seconds','Start time','issue','line'],'Measures must stay between the configured dimensions');
  const rows=Array.from({length:1681},()=>({station:'EDS',seconds:12.345,'Start time':'2026-09-02 00:00:00.123',issue:'重复异常',line:'L1'}));
  const actual=await query(rows,JSON.parse(JSON.stringify(specToWorkflow(chart))));
  assert.equal(actual.length,1681,'Identical records are separate raw rows, never group-by tuples');
  assert.equal(actual[0]['Start time'],'2026-09-02 00:00:00.123');
  assert.equal(actual[0].seconds,12.345);assert.equal(actual[0].seconds_sum,undefined);
});

test('explicit pivot creation from a raw table keeps the raw view and enables actual aggregation',()=>{
  const s=initial();s.setVisualConfig('geoms',['table']);s.setVisualConfig('defaultAggregated',false);
  const rawId=s.currentVis.visId,rawHistory=s.exportAllCharts()[0];
  const pivotId=selectNotebookView(s,'pivot');
  assert.notEqual(pivotId,rawId);assert.equal(notebookViewKind(s.currentVis),'pivot');
  assert.equal(s.exportAllCharts()[0],rawHistory);assert.equal(s.config.defaultAggregated,true);
  assert.equal(notebookViewKind(s.currentVis,true),'data','An aggregate pivot still supports its explicit flat preview');
});

test('Agent design round-trips through the real manual store and matches displayed nonadditive totals',async()=>{
 const source=[{station:'A',issue:'X',line:'L1',seconds:10},{station:'A',issue:'X',line:'L1',seconds:20},{station:'A',issue:'Y',line:'L2',seconds:90}];
 const made=createPivot({rows:['station','issue'],columns:['line'],metrics:[{field:'seconds',aggregate:'mean'},{field:'gw_count_fid',aggregate:'sum'}],showTotals:true,allowCollapse:false,numberFormat:',.2f'},fields,'agent-pivot');
 const store=new VizSpecStore(fields);store.importRaw([made.history]);
 assert.equal(store.layout.notebookPivot.allowCollapse,false);
 store.setVisualLayout('notebookPivot',{allowCollapse:true});
 const restored=new VizSpecStore(fields);restored.importRaw(store.exportAllCharts());
 assert.equal(restored.layout.notebookPivot.allowCollapse,true);
 const chart=restored.exportCode()[0],evidence=await pivotData(source,chart,{offset:0,limit:100});
 const displayed=await queryPivotTable({computation:payload=>query(source,JSON.parse(JSON.stringify(payload))),fields:restored.allFields,rows:restored.rows,columns:restored.columns,filters:restored.viewFilters,defaultAggregated:true,limit:-1,showTableSummary:true,collapsedPaths:[]},async(...args)=>buildPivotTable(...args));
 assert.deepEqual(displayed.metric[0][0],evidence.grandTotal[0]);
 assert.equal(displayed.metric[0][0].seconds_mean,40,'Grand mean must not be the mean of leaf means (52.5)');
});

test('type toggling restores each independent view without relabeling a table as a chart',()=>{
  const s=initial(), originalId=s.currentVis.visId;
  const pivotId=selectNotebookView(s,'pivot');add(s,'issue','rows');
  s.setVisualLayout('showTableSummary',true);const pivotHistory=s.exportAllCharts()[1];
  assert.equal(selectNotebookView(s,'chart',{preferredId:originalId}),originalId);
  assert.equal(s.config.geoms[0],'bar');assert.equal(s.config.limit,1);
  assert.equal(selectNotebookView(s,'pivot',{preferredId:pivotId}),pivotId);
  assert.equal(s.exportAllCharts()[1],pivotHistory);assert.equal(s.visLength,2);
  const restored=new VizSpecStore(fields);restored.importRaw(s.exportAllCharts());restored.selectVisualization(1);
  assert.equal(restored.config.geoms[0],'table');assert.equal(restored.layout.showTableSummary,true);
  assert.deepEqual(restored.currentEncodings.rows.map(f=>f.fid),['station','issue']);
});

test('pivot-only documents can create a chart without modifying the original pivot',()=>{
  const s=initial();s.applyChart(toNotebookPivot(s.currentVis));const before=s.exportAllCharts()[0];
  selectNotebookView(s,'chart');assert.equal(s.visLength,2);assert.equal(s.config.geoms[0],'bar');
  assert.equal(s.exportAllCharts()[0],before);
});

test('a new pivot normalizes the system record-count metric without altering the old chart',()=>{
  const s=initial();add(s,'gw_count_fid','rows');s.setFieldAggregator('rows',1,'mean');
  const before=s.exportAllCharts()[0];selectNotebookView(s,'pivot');
  assert.equal(pivotEntries(s.currentEncodings,'metrics').find(e=>e.field.fid==='gw_count_fid').field.aggName,'sum');
  assert.equal(s.exportAllCharts()[0],before);
});

test('reordering filtered dimensions respects native indexes, metrics and undo',()=>{
  const s=initial();selectNotebookView(s,'pivot');add(s,'issue','rows');
  add(s,'line','rows');add(s,'gw_count_fid','rows');
  const before=s.exportCode()[1];
  assert.equal(movePivotEntry(s,'rows',2,-1),true);
  assert.deepEqual(pivotEntries(s.currentEncodings,'rows').map(e=>e.field.fid),['station','line','issue']);
  assert.equal(pivotEntries(s.currentEncodings,'metrics').find(e=>e.field.fid==='gw_count_fid').field.aggName,'sum');
  s.undo();assert.deepEqual(s.exportCode()[1],before);
  assert.equal(movePivotEntry(s,'rows',0,-1),false);
});

test('multiple metrics retain independent aggregations when moved and removed',()=>{
  const s=initial();selectNotebookView(s,'pivot');add(s,'seconds','columns');
  s.setFieldAggregator('columns',1,'mean');add(s,'gw_count_fid','columns');
  movePivotMetrics(s,'rows');
  assert.deepEqual(pivotEntries(s.currentEncodings,'metrics').map(e=>[e.field.fid,e.field.aggName,e.channel]),[['seconds','sum','rows'],['seconds','mean','rows'],['gw_count_fid','sum','rows']]);
  const mean=pivotEntries(s.currentEncodings,'metrics')[1];s.removeField(mean.channel,mean.index);
  assert.deepEqual(pivotEntries(s.currentEncodings,'metrics').map(e=>e.field.aggName),['sum','sum']);
  assert.deepEqual(s.currentEncodings.filters[0].rule.value,['A','B']);
});

test('real GW pivot query includes blank issues, multiple dimensions, both measures and correct grand total',async()=>{
  const s=initial();selectNotebookView(s,'pivot');add(s,'issue','rows');add(s,'line','columns');add(s,'gw_count_fid','columns');
  s.setVisualLayout('showTableSummary',true);
  const rows=[{station:'X',issue:'',line:'A',seconds:2},{station:'X',issue:null,line:'A',seconds:3},{station:'X',issue:'Jam',line:'B',seconds:7},{station:'Y',issue:'Jam',line:'B',seconds:11},{station:'Y',issue:'Jam',line:'C',seconds:1000}];
  const calls=[], model=await queryPivotTable({computation:payload=>{calls.push(payload);return query(rows,JSON.parse(JSON.stringify(payload)))},fields:s.allFields,rows:s.rows,columns:s.columns,filters:s.viewFilters,defaultAggregated:s.config.defaultAggregated,limit:s.config.limit,showTableSummary:s.layout.showTableSummary,collapsedPaths:[]},async(...args)=>buildPivotTable(...args));
  const total=model.metric[0][0];
  assert.equal(total[getMeaAggKey('seconds','sum')],23);
  assert.equal(total[getMeaAggKey('gw_count_fid','sum')],4,'Empty and null issue rows must be counted');
  assert.ok(calls.every(payload=>payload.limit===undefined),'Original Top 1 must not limit cross-tab queries');
  assert.ok(model.leftTree.children.some(node=>node.children?.some(child=>child.value===''||child.value===null)));
  assert.equal(s.exportCode()[0].config.limit,1);
});

test('delayed and out-of-order host renders cannot erase consecutive pivot edits',()=>{
  const s=initial();selectNotebookView(s,'pivot');
  let authoritative,loads=0;
  const snapshot=()=>({histories:s.exportAllCharts(true),chartId:s.currentVis.visId,fields});
  authoritative=snapshot();
  const channel=createNotebookSpecChannel(authoritative,{readSpec:()=>authoritative,writeSpec:spec=>{authoritative=spec}});
  const bridge={snapshot,load(histories,chartId){loads++;s.importRaw(histories);s.selectVisualization(s.exportCode().findIndex(c=>c.visId===chartId));}};
  const echoes=[authoritative];
  for(const [fid,axis] of [['issue','rows'],['line','columns'],['seconds','columns'],['gw_count_fid','columns']]){
    add(s,fid,axis);channel.publish(snapshot());echoes.push(authoritative);
  }
  const final=JSON.stringify(snapshot());
  for(const delayed of [echoes[0],echoes[2],echoes[1],echoes.at(-1)]){
    const incoming=channel.receive(delayed);
    synchronizeNotebookEditor(bridge,incoming);
    // A queued effect also re-reads live state, never imports its captured props.
    synchronizeNotebookEditor(bridge,channel.read());
    assert.equal(JSON.stringify(snapshot()),final);
  }
  assert.equal(loads,0);assert.equal(authoritative.histories[1],snapshot().histories[1]);
});

test('a genuine external undo to an earlier local value and a remote view selection still apply',()=>{
  const s=initial();selectNotebookView(s,'pivot');
  const snapshot=()=>({histories:s.exportAllCharts(true),chartId:s.currentVis.visId,fields});
  let authoritative=snapshot();const original=structuredClone(authoritative);
  const channel=createNotebookSpecChannel(authoritative,{readSpec:()=>authoritative,writeSpec:spec=>{authoritative=spec}});
  const bridge={snapshot,load(histories,chartId){s.importRaw(histories);s.selectVisualization(s.exportCode().findIndex(c=>c.visId===chartId));}};
  add(s,'issue','rows');channel.publish(snapshot());const local=snapshot();
  authoritative=original;
  assert.equal(synchronizeNotebookEditor(bridge,channel.receive(local)),true);
  assert.deepEqual(pivotEntries(s.currentEncodings,'rows').map(e=>e.field.fid),['station']);
  authoritative={...original,chartId:s.exportCode()[0].visId};
  assert.equal(synchronizeNotebookEditor(bridge,channel.receive(original)),true);
  assert.equal(s.config.geoms[0],'bar');
});
