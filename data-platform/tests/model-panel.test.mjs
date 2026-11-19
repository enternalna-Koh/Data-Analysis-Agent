import test from 'node:test';
import assert from 'node:assert/strict';
import {createModelPanel,modelPanelData} from '../ui/models.mjs';

const model={id:'mdl_test',version:3,datasetId:'ds_test',datasetVersion:2,name:'订单',dimensions:['客户编号','状态'],measures:[{name:'订单数',aggregate:'sum',field:'订单数'},{name:'订单金额',aggregate:'sum',field:'订单金额'}]};
const page={columns:[{name:'客户编号',type:'number'},{name:'状态',type:'text'},{name:'订单数',type:'number'},{name:'订单金额',type:'number'}],rows:[{'客户编号':100,'状态':'F','订单数':200,'订单金额':456.78}],offset:100,rowCount:101,hasMore:false};

test('published result shows measure values and preserves the grouped result page without recounting snapshot rows',()=>{
  const {snapshot}=modelPanelData(model,page,{appearance:'dark'});
  assert.deepEqual(snapshot.columns.map(c=>c.key),['客户编号','状态','订单数','订单金额']);
  assert.equal(snapshot.rows[0]['订单数'],200);
  assert.equal(snapshot.rows[0]['订单金额'],456.78);
  assert.equal(snapshot.offset,100);
  assert.equal(snapshot.theme,'dark');
  assert.equal(page.rowCount,101);
  assert.equal(page.hasMore,false);
  assert.match(snapshot.scopeLabel,/指标/);
});

test('dimension metadata excludes metrics, preserves numeric dimensions and supports dimension-only search',()=>{
  const {snapshot}=modelPanelData(model,page,{tab:'fields'});
  assert.deepEqual(snapshot.rows.map(r=>[r.name,r.type]),[['客户编号','数值'],['状态','文本']]);
  assert.equal(modelPanelData(model,page,{tab:'fields',search:'订单金额'}).snapshot,null);
  const matching=modelPanelData(model,page,{search:'  订单金额  '}).snapshot;
  assert.deepEqual(matching.columns.map(c=>c.key),['订单金额']);
  assert.equal(matching.rows[0]['订单金额'],456.78);
});

test('zero-dimension models show global metrics and explain the intentionally empty dimension tab',()=>{
  const global={...model,dimensions:[]};
  const totals={columns:page.columns.slice(2),rows:[{'订单数':1500000,'订单金额':226829306447.46}],offset:0,rowCount:1,hasMore:false};
  const {snapshot}=modelPanelData(global,totals);
  assert.equal(snapshot.rows[0]['订单数'],1500000);
  assert.equal(snapshot.columns.length,2);
  assert.equal(snapshot.scopeLabel,'全局指标汇总');
  assert.match(modelPanelData(global,totals,{tab:'fields'}).emptyMessage,/全局汇总/);
  assert.deepEqual(modelPanelData(global,{...totals,rows:[],rowCount:0}).snapshot.rows,[]);
});

test('detail component requests the exact published model query, not raw source preview',async()=>{
  const effects=[],calls=[],viewed=[];
  const React={createElement:(type,props,...children)=>({type,props,children}),useState:value=>[typeof value==='function'?value():value,()=>{}],useRef:current=>({current}),useEffect:effect=>effects.push(effect)};
  const ModelPanel=createModelPanel(React,()=>{},()=>{});
  ModelPanel({model,catalog:{datasets:[],semanticProjects:[]},projectId:'p_test',api:{schema:async()=>({source:null}),modelRequest:async(...args)=>{calls.push(args);return page;}},activity:{favorites:[]},onViewed:value=>viewed.push(value)});
  const cleanups=effects.map(effect=>effect());
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[['p_test','query',{modelId:model.id,version:3,offset:0,limit:100}]]);
  assert.deepEqual(viewed,[model]);
  cleanups.forEach(cleanup=>cleanup?.());
});

test('business meanings and definitions render separately from calculations without repeated legacy descriptions',()=>{
  const documented={...model,description:'生产工站报警分析。',businessDefinitions:'报警次数按源记录计数，NULL 工站保留为未知。',dimensionDescriptions:{'状态':'报警处理状态。'},measures:[{name:'报警次数',aggregate:'sum',field:'报警次数',description:'生产工站发生的报警事件数量。',unit:'条'}]};
  const React={createElement:(type,props,...children)=>({type,props,children}),useState:value=>[value,()=>{}],useRef:current=>({current}),useEffect:()=>{}};
  const tree=createModelPanel(React,()=>{},()=>{})({model:documented,catalog:{datasets:[],semanticProjects:[]},projectId:'p_test',api:{},activity:{favorites:[]}});
  const nodes=[];const visit=node=>{if(Array.isArray(node))node.forEach(visit);else if(node&&typeof node==='object'){nodes.push(node);visit(node.children);}};visit(tree);
  const section=nodes.find(n=>n.props?.['aria-label']==='业务口径');
  assert.equal(section.type,'details');
  const text=JSON.stringify(tree);
  assert.equal(text.split(documented.measures[0].description).length-1,1);
  assert.equal(text.split(documented.businessDefinitions).length-1,1);
  assert.match(text,/SUM\(报警次数\).*单位：条/);
  const fields=modelPanelData(documented,page,{tab:'fields'}).snapshot;
  assert.ok(fields.columns.some(c=>c.key==='description'&&c.label==='业务含义'));
  assert.equal(fields.rows.find(c=>c.name==='状态').description,'报警处理状态。');
});
