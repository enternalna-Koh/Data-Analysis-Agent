import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {createTablePageLoader,localTablePage,pivotDrillPlan,selectDrillRows,browserFilter,browserFieldType,resultColumns} from '../graphic-analysis/gw-adapter/integration/table-browser.mjs';
import {pivotSnapshot,pivotSummaryTable} from '../graphic-analysis/gw-adapter/tables/pivot-model.mjs';
import {pivotClickEvent,pivotBodyEvent} from '../packages/table-sdk/modules/pivot/events.mjs';
const gw=resolve(import.meta.dirname,'../graphic-walker'),src=join(gw,'packages/graphic-walker/src'),require=createRequire(join(gw,'package.json'));
const built=await require('esbuild').build({stdin:{contents:`export {queryPivotTable} from './components/pivotTable/query';export {buildPivotTable} from './workers/buildPivotTable';export {query,createPivot} from '../../../../graphic-analysis/gw-adapter/integration/server';`,resolveDir:src,loader:'ts'},bundle:true,write:false,platform:'node',format:'cjs',target:'node24',alias:{'@':src},nodePaths:[join(gw,'node_modules')],external:['*?worker&inline'],logLevel:'silent'});
const module={exports:{}};new Function('require','module','exports',built.outputFiles[0].text)(require,module,module.exports);
const {query,createPivot,queryPivotTable,buildPivotTable}=module.exports;
const columns=[{key:'id',type:'number'},{key:'country',type:'text'},{key:'amount',type:'number'}];
const rows=Array.from({length:237},(_,i)=>({id:i+1,country:i%3?'中国':'US',amount:237-i}));
const workflow=[{type:'view',query:[{op:'raw',fields:columns.map(c=>c.key)}]}];
const compute=(data,calls)=>(payload)=>{const clean=JSON.parse(JSON.stringify(payload));calls?.push(clean);return query(data,clean);};

test('fixed result pages include all 237 rows, exact last page, one COUNT per filter and no mutation',async()=>{
  const original=JSON.stringify(rows),calls=[],load=createTablePageLoader({columns,workflow,computation:compute(rows,calls)}),seen=[];
  for(let page=0;page<5;page++){const value=await load({page,size:50});assert.equal(value.total,237);assert.equal(value.rows.length,page===4?37:50);seen.push(...value.rows.map(row=>row.id));}
  assert.deepEqual(seen,rows.map(row=>row.id));assert.equal(calls.filter(c=>c.workflow.at(-1)?.query?.[0]?.op==='aggregate').length,1);
  const ordered=await load({page:0,size:20,sort:{key:'amount',direction:'ascending'}});assert.equal(ordered.rows[0].amount,1);assert.equal(ordered.total,237);
  const filtered=await load({page:99,size:20,filter:{key:'country',op:'equals',value:'US'}});assert.equal(filtered.total,79);assert.equal(filtered.page,3);assert.equal(filtered.rows.length,19);
  assert.equal(JSON.stringify(rows),original);
});
test('empty query, invalid params, failed COUNT retry and inconsistent page fail truthfully',async()=>{
  const empty=await createTablePageLoader({columns,workflow,computation:compute([])})({page:8,size:200});assert.deepEqual(empty,{rows:[],total:0,page:0,offset:0});
  const load=createTablePageLoader({columns,workflow,computation:compute(rows)});await assert.rejects(load({size:51}),/分页/);await assert.rejects(load({sort:{key:'missing',direction:'ascending'}}),/排序/);
  let failed=true;const recover=createTablePageLoader({columns,workflow,computation:payload=>{if(failed){failed=false;throw new Error('offline')}return query(rows,payload)}});await assert.rejects(recover({}),/offline/);assert.equal((await recover({})).total,237);
  const mismatch=createTablePageLoader({columns,workflow,computation:async payload=>payload.limit===1?[{__gw_browser_count:237}]:[]});await assert.rejects(mismatch({}),/不一致/);
});
test('saved Top N membership and sort survive ephemeral filter/page/reset; complete set loaded once',async()=>{
  const top=rows.slice(0,5),original=JSON.stringify(top);let reads=0;
  const load=createTablePageLoader({columns,loadComplete:async()=>{reads++;return top}});
  assert.equal((await load({size:20})).total,5);assert.equal((await load({size:20,sort:{key:'amount',direction:'ascending'}})).rows[0].id,5);
  assert.equal((await load({size:20,filter:{key:'id',op:'equals',value:'6'}})).total,0);
  assert.deepEqual((await load({size:20})).rows,top);assert.equal(reads,1);assert.equal(JSON.stringify(top),original);
});
test('NULL is distinct from text null; long identifiers and literal regexp characters stay exact',async()=>{
  const data=[{value:null},{value:'null'},{value:'0012345678901234567890'},{value:'a.b'},{value:'axb'}],fields=[{key:'value',type:'text'}];
  const load=createTablePageLoader({columns:fields,workflow:[{type:'view',query:[{op:'raw',fields:['value']}]}],computation:compute(data)});
  assert.deepEqual((await load({filter:{key:'value',op:'null'}})).rows,[{value:null}]);
  assert.deepEqual((await load({filter:{key:'value',op:'equals',value:'null'}})).rows,[{value:'null'}]);
  assert.equal((await load({filter:{key:'value',op:'notNull'}})).total,4);
  assert.equal((await load({filter:{key:'value',op:'contains',value:'a.b'}})).total,1);
  assert.equal((await load({filter:{key:'value',op:'contains',value:'null'}})).total,1,'Text search does not turn a null into a string.');
  assert.equal((await load({filter:{key:'value',op:'equals',value:'0012345678901234567890'}})).total,1);
  assert.throws(()=>browserFilter([{key:'n',type:'number'}],{key:'n',op:'equals',value:'abc'}),/数字/);
});
test('input booleans and computed numeric aggregates retain their actual filter type',async()=>{
  assert.equal(browserFieldType({dataType:'boolean',semanticType:'nominal'}),'boolean');assert.equal(browserFieldType({dataType:'text',semanticType:'quantitative'}),'text');
  const actualColumns=resultColumns([{key:'text_count'},{key:'ok'}],[{text_count:12,ok:true},{text_count:8,ok:false}]);assert.equal(actualColumns[0].type,'number');assert.equal(actualColumns[1].type,'boolean');
  const data=[{ok:false},{ok:true},{ok:null}],load=createTablePageLoader({columns:[{key:'ok',type:'boolean'}],workflow:[{type:'view',query:[{op:'raw',fields:['ok']}]}],computation:compute(data)});
  assert.deepEqual((await load({filter:{key:'ok',op:'equals',value:'false'}})).rows,[{ok:false}]);
});
test('numeric filters reject precision loss rather than matching a rounded value',()=>{
  for(const value of ['0.10000000000000001','9007199254740993','1e-324','0x10'])assert.throws(()=>browserFilter([{key:'v',type:'number'}],{key:'v',op:'equals',value}),/精度/);
  assert.equal(browserFilter([{key:'v',type:'number'}],{key:'v',op:'equals',value:'1.2500e2'}).rule.value[0],125);
});
test('sorting includes zeros, negatives and stable equal values',async()=>{
  const data=[{v:1,id:'one'},{v:0,id:'first-zero'},{v:-2,id:'negative'},{v:0,id:'second-zero'},{v:10,id:'ten'}];
  const load=createTablePageLoader({columns:[{key:'v',type:'number'}],workflow:[{type:'view',query:[{op:'raw',fields:['v']}]}],computation:compute(data)});
  assert.deepEqual((await load({sort:{key:'v',direction:'ascending'}})).rows.map(row=>row.id),['negative','first-zero','second-zero','one','ten']);
  assert.deepEqual((await load({sort:{key:'v',direction:'descending'}})).rows.map(row=>row.id),['ten','one','first-zero','second-zero','negative']);
});
const dimension=fid=>({fid,name:fid,analyticType:'dimension',semanticType:'nominal'}),measure=fid=>({fid,name:fid,analyticType:'measure',semanticType:'quantitative',aggName:'sum'});
const fields=[dimension('region'),dimension('category'),measure('amount')];
const source=[{region:null,category:'A',amount:4},{region:'null',category:'A',amount:8},{region:1,category:'A',amount:2},{region:'1',category:'A',amount:3},{region:null,category:'B',amount:10}];
const formats={formatDimension:node=>String(node.value),measureLabel:f=>f.name,cellValue:(row,f)=>row[f.fid+'_sum']};
async function realProjection(){const chart=createPivot({rows:['region'],columns:['category'],metrics:[{field:'amount',aggregate:'sum'}]},fields,'test').chart;const model=await queryPivotTable({computation:compute(source),fields,rows:chart.encodings.rows,columns:chart.encodings.columns,filters:[],defaultAggregated:true,limit:-1,showTableSummary:true,collapsedPaths:[]},(...args)=>buildPivotTable(...args));return {model,chart,...pivotSnapshot({model,rows:chart.encodings.rows,columns:chart.encodings.columns,enableCollapse:true,...formats})};}
test('actual GW tree typed paths + SDK body IDs identify null/numeric/text cells and summaries',async()=>{
  const projection=await realProjection(),original=JSON.stringify(projection.model);
  const rowIds=Array.from(projection.paths.row),columnIds=Array.from(projection.paths.column),category=columnIds.find(([id,path])=>id.includes('measure')&&path.at(-1)?.value==='A')[0];
  for(const value of [null,'null']) {
    const match=rowIds.find(([,path])=>path.length&&Object.is(path[0].value,value));assert.ok(match,JSON.stringify({value,rowIds}));const rowId=match[0];
    const plan=pivotDrillPlan({fields},[projection.paths.row.get(rowId),projection.paths.column.get(category)]);assert.equal(plan.available,true);
    const candidate=await query(source,{workflow:plan.workflow}),exact=selectDrillRows(candidate,plan.conditions);assert.equal(exact.length,1);assert.ok(Object.is(exact[0].region,value));assert.equal(exact[0].category,'A');
  }
  const numberPlan=pivotDrillPlan({fields},[[{key:'region',value:1}],[{key:'category',value:'A'}]]);
  assert.throws(()=>selectDrillRows(source,numberPlan.conditions),/聚合键冲突/,'The actual legacy aggregate merges numeric 1 and string 1; never show a false subset.');
  const totalRow=rowIds.find(([,path])=>path.length===0)[0],totalCol=columnIds.find(([,path])=>path.length===0)[0];
  const total=pivotDrillPlan({fields},[projection.paths.row.get(totalRow),projection.paths.column.get(totalCol)]);assert.equal(selectDrillRows(await query(source,{workflow:total.workflow}),total.conditions).length,source.length);
  const event=pivotBodyEvent(projection.snapshot,0,0);assert.ok(projection.paths.row.has(event.rowNodeId));assert.ok(projection.paths.column.has(event.columnNodeId));
  assert.equal(pivotBodyEvent(projection.snapshot,-1,0),null);assert.equal(JSON.stringify(projection.model),original);
});
test('drill preserves existing filters and rejects ambiguous shape or invented path',async()=>{
  const context={fields,filters:[{fid:'category',rule:{type:'one of',value:['A']}}]};
  const plan=pivotDrillPlan(context,[[{key:'region',value:null}],[]]);assert.deepEqual(selectDrillRows(await query(source,{workflow:plan.workflow}),plan.conditions),[source[0]]);
  for(const change of [{limit:5},{folds:['amount']},{filters:[{fid:'amount',enableAgg:true,rule:{type:'range',value:[1,null]}}]},{fields:[{...fields[0],computed:true},...fields.slice(1)]}])assert.equal(pivotDrillPlan({...context,...change},[[{key:'region',value:null}],[]]).available,false);
  assert.equal(pivotDrillPlan(context,[undefined,[]]).available,false);
  assert.equal(pivotDrillPlan(context,[[{key:'region',value:1}],[{key:'region',value:'1'}]]).available,false);
  assert.throws(()=>selectDrillRows([{a:'a___b',b:'c'},{a:'a',b:'b___c'}],[{key:'a',value:'a___b'},{key:'b',value:'c'}]),/聚合键冲突/);
});
test('public SDK header paths only emit valid body identities; toggle events remain unchanged',()=>{
  const nodes={row:new Map([['r',{id:'r',expanded:true}]]),column:new Map([['c',{id:'c'}]])};
  const paths={rowHeaderPaths:[{value:'r'}],colHeaderPaths:[{value:'c'}]};
  assert.deepEqual(pivotClickEvent('body',paths,nodes),{type:'pivot-cell-click',rowNodeId:'r',columnNodeId:'c'});
  assert.deepEqual(pivotClickEvent('rowHeader',paths,nodes),{type:'pivot-toggle',axis:'row',nodeId:'r'});
  assert.equal(pivotClickEvent('body',paths,nodes,true),null);assert.equal(pivotClickEvent('body',{...paths,rowHeaderPaths:[{value:'fabricated'}]},nodes),null);
});
test('summary browser uses all 238 precomputed rows including total, preserves numeric sort and matrix order',async()=>{
  const summary={kind:'summary',uniqueKey:'total',path:[],children:[],height:0,value:'total'},nodes=rows.map(row=>({kind:'value',uniqueKey:String(row.id),value:row.id,fieldKey:'id',path:[{key:'id',value:row.id}],children:[],height:0}));
  const model={leftTree:{children:[summary,...nodes]},topTree:{children:[]},metric:[[{amount_sum:28203}],...rows.map(row=>[{amount_sum:row.amount}])]};
  const projection=pivotSnapshot({model,rows:[dimension('id')],columns:[measure('amount')],...formats,rawCellValue:(row,field)=>row[field.fid+'_sum']});
  const before=JSON.stringify(projection.snapshot),table=pivotSummaryTable(projection);assert.equal(table.rows.length,238);assert.equal(table.columns.at(-1).type,'number');assert.equal(table.rows[0].v0,28203);
  const load=createTablePageLoader({columns:table.columns,loadComplete:()=>table.rows});assert.equal((await load({page:4,size:50})).rows.length,38);
  assert.equal((await load({sort:{key:'v0',direction:'ascending'}})).rows[0].v0,1);assert.equal((await load({sort:{key:'v0',direction:'descending'}})).rows[0].v0,28203);
  assert.deepEqual((await load({})).rows,table.rows.slice(0,50));assert.equal(JSON.stringify(projection.snapshot),before);
});
