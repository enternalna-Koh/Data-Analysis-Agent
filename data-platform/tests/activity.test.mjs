import test from 'node:test';
import assert from 'node:assert/strict';
import {createDataActivity,visibleActivity} from '../ui/activity.mjs';
class Storage { data=new Map();getItem(key){return this.data.get(key)??null;}setItem(key,value){this.data.set(key,value);} }

test('recent data is deduplicated, ordered by actual usage and retained after reopening',()=>{
  const storage=new Storage(),a=createDataActivity('a',storage);
  a.record({id:'first',currentVersion:1},'preview',10);
  a.record({id:'second',currentVersion:1},'gw',20);
  a.record({id:'first',currentVersion:2},'briefer',30);
  const restored=createDataActivity('a',storage).read();
  assert.deepEqual(restored.recent.map(r=>[r.id,r.version,r.action,r.usedAt]),[['first',2,'briefer',30],['second',1,'gw',20]]);
  assert.deepEqual(createDataActivity('b',storage).read().recent,[]);
});
test('favorites persist independently of activity and unavailable catalog IDs are not shown',()=>{
  const storage=new Storage(),a=createDataActivity('a',storage);
  a.toggleFavorite('saved');a.toggleFavorite('removed');
  a.record({id:'removed'},'preview',20);a.record({id:'saved'},'preview',10);
  const data={id:'saved',name:'Real table'};
  assert.deepEqual(visibleActivity(a.read(),[data]),{recent:[{id:'saved',version:undefined,action:'preview',usedAt:10,dataset:data}].map(({version,...rest})=>rest),favorites:[data]});
  a.toggleFavorite('saved');assert.deepEqual(createDataActivity('a',storage).read().favorites,['removed']);
});
test('usage is bounded, malformed storage is recoverable and quota failure preserves this session',()=>{
  const storage=new Storage(),a=createDataActivity('a',storage);
  storage.setItem(a.key,'invalid JSON');assert.deepEqual(a.read().recent,[]);
  for(let i=0;i<20;i++)a.record({id:`id-${i}`,currentVersion:1},'preview',i);
  assert.equal(a.read().recent.length,12);assert.equal(a.read().recent[0].id,'id-19');
  const unavailable={getItem(){throw new Error('denied');},setItem(){throw new Error('quota');}};
  const memory=createDataActivity('a',unavailable);memory.record({id:'memory'},'gw',1);memory.toggleFavorite('memory');
  assert.equal(memory.persistent,false);assert.equal(memory.read().recent[0].id,'memory');assert.deepEqual(memory.read().favorites,['memory']);
});
