import test from 'node:test';
import assert from 'node:assert/strict';
import {modelState} from '../graphic-analysis/dsh-adapter/model-state.mjs';
import {createDshNavigation,analysisSessionOwner} from '../graphic-analysis/dsh-adapter/navigation.mjs';

test('model state keeps current panel and chart details without unrelated chart payloads',()=>{
  const state={project:{id:'p'},views:[{id:'v',online:true,stale:false,datasetId:'a',dirty:true}],datasets:[{id:'a',name:'A',charts:[{id:'ca'}]},{id:'b',name:'B',charts:[{id:'cb'}]}],commits:[]};
  const snapshot=structuredClone(state);
  const selected=modelState(state);
  assert.equal(selected.selectedDatasetId,'a');
  assert.deepEqual(selected.views,state.views);
  assert.deepEqual(selected.datasets[0].charts,state.datasets[0].charts);
  assert.equal(selected.datasets[1].charts,undefined);
  assert.deepEqual(modelState(state,'b').datasets[1].charts,state.datasets[1].charts);
  assert.equal(modelState({...state,views:[]}).selectedDatasetId,null);
  assert.deepEqual(state,snapshot);
});

test('analysis navigation opens empty without creating and explicit creation preserves existing conversation',async()=>{
  const storage=new Map([['analysis-conversation:p','old']]);
  const previous=globalThis.localStorage;
  globalThis.localStorage={getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)};
  const list={current:'old',byId:{old:{id:'old',cwd:'D:/work',blank:false,projectionValues:{agentPreset:'standard'}}}};
  const calls=[];
  const ctx={
    sessions:{list:{getSnapshot:()=>list},create:async()=>{const id='new-'+calls.length;list.byId[id]={id,cwd:'D:/work',blank:true};calls.push(['create',id]);return id;},refresh:async()=>{},open:id=>{list.current=id;},clear:()=>{list.current=undefined;}},
    workspaces:{list:{getSnapshot:()=>({items:[{workspaceId:'w',path:'D:/work'}]})}},
    remote:{agentPresets:{select:async(id,preset)=>{calls.push(['select',id,preset]);list.byId[id].projectionValues={agentPreset:preset};return {ok:true};}}},
    layout:{selectPanel:()=>{}},
  };
  try{
    const navigation=createDshNavigation(ctx,{list:async()=>[]},{list:async()=>[],bindings:async()=>[]});
    const initial=await navigation.connectProject({id:'p',workspace:'D:/work'});
    assert.equal(initial.sessionId,undefined);assert.equal(calls.length,0);
    assert.equal(navigation.getSnapshot().ready,true);
    const first={sessionId:await navigation.newAnalysis()};
    assert.notEqual(first.sessionId,'old');
    assert.equal(list.byId.old.projectionValues.agentPreset,'standard');
    assert.equal(list.byId[first.sessionId].projectionValues.agentPreset,'data-analyst');
    list.byId.child={id:'child',origin:'subagent',parentId:first.sessionId};
    list.current='child';
    assert.equal(analysisSessionOwner(list,'child'),first.sessionId);
    navigation.remember('child');
    assert.equal(storage.get('analysis-conversation:p'),first.sessionId,'Inspecting a native child must keep the parent workspace binding');
    navigation.home();
    assert.equal((await navigation.connectProject({id:'p',workspace:'D:/work'})).sessionId,first.sessionId);
    assert.equal(calls.filter(c=>c[0]==='create').length,1);
    list.byId[first.sessionId].projectionValues.agentPreset='briefer-analyst';
    navigation.home();
    assert.equal((await navigation.connectProject({id:'p',workspace:'D:/work'})).sessionId,first.sessionId,'A native Briefer preset selected outside the analysis menu must be preserved');
    list.byId[first.sessionId].projectionValues.agentPreset='notebook-workflow';
    navigation.home();
    assert.equal((await navigation.connectProject({id:'p',workspace:'D:/work'})).sessionId,first.sessionId,'The new native Notebook preset survives returning Home');
    list.byId[first.sessionId].projectionValues.agentPreset='standard';
    storage.set(`analysis-chosen-preset:${first.sessionId}`,'standard');
    navigation.home();
    assert.equal((await navigation.connectProject({id:'p',workspace:'D:/work'})).sessionId,first.sessionId,'Explicit menu choice survives returning Home');
    await navigation.newAnalysis('w');
    assert.equal(calls.filter(c=>c[0]==='create').length,2);
  }finally{globalThis.localStorage=previous;}
});
