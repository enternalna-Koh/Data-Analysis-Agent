import test from 'node:test';
import assert from 'node:assert/strict';
import engine from '../graphic-analysis/dist/engine.cjs';
import {validate,definitions,readMethods} from '../briefer-integration/contracts/index.mjs';
import {createGwConfig,outputFields} from '../briefer-integration/service/notebook-workflow.mjs';
import {brieferCoordinatorTools,brieferSpecialistTools} from '../briefer-integration/dsh-adapter/agent-policy.mjs';
import {notebookSkillPrerequisites} from '../briefer-integration/dsh-adapter/skill-guard.mjs';
import {BrieferService} from '../briefer-integration/service/index.mjs';
const documentId='11111111-1111-4111-a111-111111111111',producerBlockId='22222222-2222-4222-a222-222222222222';
const base={documentId,operationId:'pivot-1',expectedRevision:'a'.repeat(64),input:{producerBlockId,outputName:'facts',binding:'upstream'}};
const fields=outputFields([{key:'station',type:'text'},{key:'issue',type:'text'},{key:'line',type:'text'},{key:'duration',type:'number'},{key:'customer',type:'text'},{key:'count',type:'number'}]);
const rows=[
 {station:'A',issue:'stop',line:'L1',duration:10,customer:'same',count:10},
 {station:'A',issue:'stop',line:'L1',duration:20,customer:'same',count:20},
 {station:'A',issue:'jam',line:'L2',duration:60,customer:'same',count:5},
 {station:'B',issue:null,line:'L1',duration:30,customer:'other',count:7},
 {station:'excluded',issue:'stop',line:'L3',duration:999,customer:'excluded',count:99},
];
const pivot={rows:['station','issue'],columns:['line'],metrics:[{field:'duration',aggregate:'sum'},{field:'duration',aggregate:'mean'},{field:'customer',aggregate:'distinctCount'},{field:'gw_count_fid',aggregate:'sum'},{field:'count',aggregate:'sum'}],filters:[{field:'fid:line',oneOf:['L1','L2']}],showTotals:true,numberFormat:',.2f'};

test('public pivot contract, role boundary and dedicated skill are enforced',()=>{
 validate('gw.write',{...base,pivot});
 for(const value of [{...pivot,rows:['station','station']},{...pivot,columns:['station']},{...pivot,metrics:[{field:'gw_count_fid',aggregate:'count'}]}])assert.throws(()=>validate('gw.write',{...base,pivot:value}),{code:'INVALID_PIVOT'});
 assert.throws(()=>validate('gw.write',{...base,pivot,chart:{mark:'table'}}),{code:'INVALID_GW_SPEC'});
 assert.throws(()=>validate('gw.write',{...base,pivot,display:{kind:'metric'}}),{code:'INVALID_GW_DISPLAY'});
 assert.throws(()=>validate('gw.write',{...base,pivot,filters:pivot.filters}),{code:'INVALID_PIVOT'},'Misplaced filters must never be silently omitted');
 assert.ok(definitions.find(d=>d.name==='briefer_write_pivot').parameters.pivot.required);
 assert.ok(brieferSpecialistTools.includes('briefer_write_pivot'));
 assert.ok(!brieferCoordinatorTools.includes('briefer_write_pivot'));
 assert.ok(brieferCoordinatorTools.includes('briefer_read_pivot')&&readMethods.has('pivot.read'));
 assert.ok(notebookSkillPrerequisites('briefer_write_pivot').includes('notebook-pivot'));
 assert.ok(notebookSkillPrerequisites('briefer_write_gw_block',{chart:{mark:'table'}}).includes('notebook-pivot'));
 assert.deepEqual(notebookSkillPrerequisites('briefer_read_pivot'),[]);
});

test('GW computes full filtered cross groups and source-based nonadditive totals',async()=>{
 const {chart}=engine.createPivot(pivot,fields,'pivot-test');
 const result=await engine.pivotData(rows,chart,{offset:0,limit:2});
 assert.equal(result.leaf.rowCount,3);assert.equal(result.leaf.hasMore,true);
 assert.deepEqual(result.grandTotal,[{duration_sum:120,duration_mean:30,customer_distinctCount:2,gw_count_fid_sum:4,count_sum:42}]);
 const stationA=result.subtotals.rows.find(x=>x.groupBy.length===1&&x.groupBy[0]==='station'&&x.values.station==='A');
 assert.ok(stationA);assert.equal(stationA.values.duration_mean,30);assert.equal(stationA.values.customer_distinctCount,1);
 const rest=await engine.pivotData(rows,chart,{offset:2,limit:50});
 assert.equal(rest.leaf.rows[0].issue,null,'Missing dimension values remain in totals and their own group');
 assert.equal(result.design.allowCollapse,true);assert.equal(result.design.metricAxis,'columns');
 assert.equal(result.design.numberFormat,',.2f');
 assert.equal(chart.config.limit,-1);
});

test('updates preserve sibling charts, manual layout, filters and repeat delivery history',()=>{
 const original=engine.createChart({mark:'bar',x:'fid:station',y:{field:'fid:duration',aggregate:'sum'}},fields,'bar');
 const existing={schemaVersion:1,input:base.input,spec:{histories:[original.history],chartId:'bar',fields},display:{height:720,mode:'edit',collapsed:false}};
 const created=createGwConfig(engine,{...base,pivot},fields,existing);
 assert.equal(created.spec.histories[0],original.history);assert.equal(created.spec.histories.length,2);assert.equal(created.display.height,720);
 const changed={...base,operationId:'update',chartId:created.spec.chartId,pivot:{rows:['station'],columns:['line'],metrics:[{field:'duration',aggregate:'mean'}],metricAxis:'rows',allowCollapse:false}};
 const updated=createGwConfig(engine,changed,fields,created),chart=engine.readHistory(updated.spec.histories[1]);
 assert.equal(chart.encodings.rows.filter(f=>f.analyticType==='measure').length,1);
 assert.equal(chart.encodings.filters[0].rule.value.length,2);assert.equal(chart.layout.format.numberFormat,',.2f');assert.equal(chart.layout.notebookPivot.allowCollapse,false);
 assert.equal(updated.spec.histories[0],original.history);
 assert.deepEqual(createGwConfig(engine,changed,fields,updated),updated,'Retry must match native idempotency fingerprint');
 assert.throws(()=>createGwConfig(engine,{...changed,input:{...base.input,outputName:'other'}},fields,updated),{code:'PIVOT_INPUT_CHANGED'});
 assert.throws(()=>createGwConfig(engine,{...changed,chartId:'bar'},fields,updated),{code:'NOT_A_PIVOT'});
});

test('invalid fields, numeric aggregation and misleading partial views fail before evidence',async()=>{
 assert.throws(()=>engine.createPivot({...pivot,rows:['missing']},fields,'bad'),/找不到字段/);
 assert.throws(()=>engine.createPivot({...pivot,metrics:[{field:'station',aggregate:'sum'}]},fields,'bad'),/不是数值/);
 assert.throws(()=>engine.createPivot({...pivot,numberFormat:'invalid format'},fields,'bad'),/format/);
 const {chart}=engine.createPivot(pivot,fields,'good');
 await assert.rejects(engine.pivotData(rows,{...chart,config:{...chart.config,limit:1}},{offset:0,limit:10}),/Top N/);
 const empty=await engine.pivotData([],chart,{offset:0,limit:50});assert.equal(empty.leaf.rowCount,0);
 const filtered=engine.createPivot({...pivot,filters:[{field:'fid:line',oneOf:['missing']}]},fields,'empty').chart;
 assert.equal((await engine.pivotData(rows,filtered,{offset:0,limit:50})).leaf.rowCount,0);
});

test('read service rejects stale/incomplete/racing evidence and never executes producers',async()=>{
 const {history}=engine.createPivot(pivot,fields,'pivot');
 const output={outputId:'fixed-output',producerBlockId,name:'facts',runId:'run',rowCount:rows.length,completeness:'complete',columns:fields.map(f=>({key:f.fid,type:f.dataType}))};
 const binding={revision:'a'.repeat(64),gw:{input:base.input,spec:{histories:[history],chartId:'pivot'}},output,stale:false};
 const calls=[];let response=binding,reads=0,race=false,incomplete=false;
 const service=new BrieferService({draftPath:'.runtime/unused-pivot-test.json',analysis:{notebookCharts:engine,call:async method=>{assert.equal(method,'projects');return [{id:'p',name:'Test'}]}},adapter:{call:async(method,args)=>{
   calls.push(method);
   if(method==='gw.binding')return race&&++reads>1?{...response,revision:'b'.repeat(64)}:response;
   if(method==='outputs.read')return {...output,truncated:incomplete,rows:rows.slice(args.offset,args.offset+args.limit)};
   throw new Error(`Unexpected producer execution: ${method}`);
 }}});
 const args={projectId:'p',documentId,blockId:'33333333-3333-4333-a333-333333333333',limit:2};
 const good=await service.call('pivot.read',args);
 assert.equal(good.verified,true);assert.equal(good.source.outputId,output.outputId);assert.equal(good.leaf.hasMore,true);
 response={...binding,stale:true};calls.length=0;
 assert.equal((await service.call('pivot.read',args)).verified,false);assert.deepEqual(calls,['gw.binding']);
 response={...binding,output:null};assert.equal((await service.call('pivot.read',args)).reason,'NOT_RUN');
 response=binding;incomplete=true;await assert.rejects(service.call('pivot.read',args),{code:'INCOMPLETE_RESULT'});
 incomplete=false;race=true;reads=0;await assert.rejects(service.call('pivot.read',args),{code:'PIVOT_CHANGED'});
});
