import test from 'node:test';
import assert from 'node:assert/strict';
import { SSEDecoder,normalizeChange } from '../realtime/wikimedia.mjs';
import { validateDefinition } from '../connections/definition.mjs';
import { connectionForm,connectionInput,connectionMissingFields } from '../ui/sources-client.mjs';
import { RealtimeService } from '../realtime/service.mjs';
import { scheduleQueryRefresh } from '../ui/query-refresh.mjs';

test('external PostgreSQL config is explicit, provider-specific and does not accept DSNs/options',()=>{
  const config={host:'127.0.0.1',port:55433,username:'readonly',database:'demo',schema:'public',authType:'password',sslMode:'disable'};
  const input={provider:'postgresql',name:'Demo',config};assert.deepEqual(validateDefinition(input).config,config);
  for(const patch of [{host:'http://localhost'},{port:0},{port:'5432'},{schema:'catalog'},{schema:'pg_temp'},{sslMode:'prefer'},{options:'-c search_path=public'},{host:'169.254.169.254'}])assert.throws(()=>validateDefinition({...input,config:{...config,...patch}}));
  assert.throws(()=>validateDefinition(input,{provider:'snowflake',config:{}}));
  assert.equal(validateDefinition({...input,config:{...config,host:'ff-db.company.internal'}}).config.host,'ff-db.company.internal');
  assert.throws(()=>validateDefinition({...input,config:{...config,host:'ff02::1'}}));
});

test('PostgreSQL form sends no Snowflake keys or inherited secrets',()=>{
  const form={...connectionForm(null,'postgresql'),name:'Demo',host:'db.internal',username:'reader',database:'demo',password:'secret'};
  const wire=connectionInput(form);assert.equal(wire.provider,'postgresql');assert.equal(wire.config.port,5432);assert.equal(wire.config.sslMode,'verify-full');assert.equal(wire.config.account,undefined);assert.deepEqual(wire.credentials,{password:'secret'});assert.deepEqual(connectionMissingFields(form),[]);
});

test('SSE survives split UTF-8, CRLF, multi-line data, heartbeats and keeps checkpoint',()=>{
  const data=': keepalive\r\nid: checkpoint\r\nevent: message\r\ndata: {"title":"中文",\r\ndata: "number":1}\r\n\r\ndata: {}\n\n';
  const bytes=new TextEncoder().encode(data),parser=new SSEDecoder();let frames=[];
  for(const byte of bytes)frames.push(...parser.push(new Uint8Array([byte])));
  assert.equal(frames.length,2);assert.equal(frames[1].id,'checkpoint');assert.deepEqual(JSON.parse(frames[0].data),{title:'中文',number:1});
  assert.throws(()=>parser.push(new TextEncoder().encode('x'.repeat(262145))));
});

test('Wikimedia maps stable IDs and event time; discards canaries, malformed input and user identity',()=>{
  const event={meta:{id:'test',domain:'en.wikipedia.org'},wiki:'enwiki',timestamp:1700000000,title:'Test',type:'edit',bot:true,user:'do-not-store',length:{old:10,new:30}};
  const normalized=normalizeChange({type:'message',data:JSON.stringify(event)});
  assert.equal(normalized.event_id,'test');assert.equal(normalized.new_length,30);assert.ok(!JSON.stringify(normalized).includes('do-not-store'));
  assert.equal(normalizeChange({type:'message',data:'invalid'}),null);
  assert.equal(normalizeChange({type:'message',data:JSON.stringify({...event,meta:{...event.meta,domain:'canary'}})}),null);
});

test('source controls enforce workspace ownership before starting/stopping and never publish credentials',async()=>{
  const params=[];const rt=new RealtimeService({pool:{query:async(sql,p)=>{params.push(p);return {rows:[]};}},secrets:{}});
  const id='rt_'+'a'.repeat(32);
  await assert.rejects(rt.start('other',id),{code:'NOT_FOUND'});await assert.rejects(rt.stop('other',id),{code:'NOT_FOUND'});
  assert.deepEqual(params,[['other',id],['other',id]]);
  assert.ok(!JSON.stringify(rt.public({id,provider:'wikimedia',sink_credentials:{password:'hidden'}})).includes('hidden'));
});

test('query refresh is single-shot, pauses while hidden, and disposes when the dialog closes',()=>{
  const visibility=new EventTarget();visibility.visibilityState='visible';
  let runs=0,next=0;const timers=new Map();
  const setTimer=(fn,delay)=>{assert.equal(delay,5000);timers.set(++next,fn);return next;};
  const clearTimer=id=>timers.delete(id);
  const dispose=scheduleQueryRefresh({seconds:5,run:()=>runs++,visibility,setTimer,clearTimer});
  assert.equal(timers.size,1);
  visibility.visibilityState='hidden';visibility.dispatchEvent(new Event('visibilitychange'));assert.equal(timers.size,0);
  visibility.visibilityState='visible';visibility.dispatchEvent(new Event('visibilitychange'));assert.equal(timers.size,1);
  const [id,callback]=[...timers.entries()][0];timers.delete(id);callback();assert.equal(runs,1);assert.equal(timers.size,0);
  visibility.dispatchEvent(new Event('visibilitychange'));assert.equal(timers.size,1);dispose();assert.equal(timers.size,0);
  visibility.dispatchEvent(new Event('visibilitychange'));callback();assert.equal(timers.size,0);assert.equal(runs,1);
});
