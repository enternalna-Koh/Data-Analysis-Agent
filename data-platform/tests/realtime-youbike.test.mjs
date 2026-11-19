import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeStations} from '../realtime/youbike.mjs';
import {RealtimeService} from '../realtime/service.mjs';
import {WIKIMEDIA_SQL} from '../realtime/wikimedia.mjs';
const row={sno:'5001',sna:'测试站',sarea:'测试区',ar:'测试路',Quantity:20,available_rent_bikes:0,available_return_bikes:19,latitude:25,longitude:121,act:'1',infoTime:'2026-10-13 20:00:00',srcUpdateTime:'2026-10-13 20:00:30'};
test('YouBike preserves Chinese, source timezone, maintenance gap, and stable content identity',()=>{
  const a=normalizeStations([row]);assert.equal(a.rows[0].name,'测试站');assert.equal(a.rows[0].eventTime,'2026-10-13T12:00:00.000Z');assert.equal(a.rows[0].empty,1);assert.equal(a.rows[0].capacity,20);
  assert.equal(a.cursor,normalizeStations([{...row}]).cursor);
  assert.notEqual(a.cursor,normalizeStations([{...row,available_rent_bikes:1}]).cursor);
  assert.equal(normalizeStations([{...row,act:'0'}]).rows[0].empty,0);
});
test('invalid/empty/duplicate feed cannot replace the last complete snapshot',()=>{
  for(const input of [[],{},[row,row],[{...row,available_rent_bikes:-1}],[{...row,Quantity:NaN}],[{...row,infoTime:'bad'}],[{...row,act:'9'}]])assert.throws(()=>normalizeStations(input));
});
test('demo feed is queryable after stopping; trend uses ingestion window rather than wall clock',()=>{
  assert.match(WIKIMEDIA_SQL,/max\(ingested_at\)/);assert.doesNotMatch(WIKIMEDIA_SQL,/now\(\)/);
});
for(const mode of ['live','resume'])test(`collector ${mode} uses the intended initial cursor and commits each snapshot immediately`,async()=>{
  const controller=new AbortController();let cursorUsed,commits=0,closed=false,updates=[];
  const state={cursor:'old',batch_id:'2',inserted_total:20};
  const sink={acquire:async()=>{},state:async()=>state,commit:async(events,cursor)=>{commits++;assert.equal(events.length,1);return {...state,cursor,batch_id:'3',inserted_total:21};},close:async()=>{closed=true;}};
  const adapter={supportsReplay:true,flushEachFrame:true,normalize:f=>f.change,events:async function*({cursor}){cursorUsed=cursor;yield{id:'new',change:{event_time:'2026-10-13T12:00:00.000Z'}};controller.abort();}};
  const rt=new RealtimeService({pool:{query:async(sql,args)=>{updates.push(args);return{rows:[]};}},secrets:{decrypt:async()=>({})},adapters:{fake:adapter},sinkFactory:()=>sink});
  await rt.collect({id:'test',workspace_id:'w',provider:'fake',stats:{}},{controller},1,mode);
  assert.equal(cursorUsed,mode==='live'?'':'old');assert.equal(commits,1);assert.equal(closed,true);assert.equal(updates.at(-1)[1],'stopped');
});
