import test from 'node:test';
import assert from 'node:assert/strict';
import {DataBrowserClient} from '../ui/client.mjs';

test('GW handoff reuses a verified exact source ID, never a matching name',async()=>{
  const client=new DataBrowserClient();
  client.schema=async()=>({rowCount:2,source:{kind:'analysis-snapshot',projectId:'p',datasetId:'original',datasetVersion:3}});
  client.rpc=async(area,method,args)=>{assert.equal(method,'document');assert.equal(args.datasetId,'original');return {datasetVersion:3,rowCount:2};};
  const result=await client.openInGw('p',{id:'shared',currentVersion:1});
  assert.deepEqual(result,{datasetId:'original',datasetVersion:3,reused:true});
});
test('GW import maps an immutable shared version, ordered column types and a retry-stable operation',async()=>{
  const client=new DataBrowserClient(),calls=[];
  const columns=[{name:'DT（s）',type:'number'},{name:'工作日',type:'date'}];
  client.schema=async()=>({name:'明细',version:4,rowCount:101,columns});
  client.preview=async(id,version,offset)=>{assert.equal(version,4);return {rows:Array.from({length:offset===0?100:1},(_,n)=>({'DT（s）':n+offset,'工作日':'2026-10-10'})),hasMore:offset===0};};
  client.rpc=async(area,method,args)=>{calls.push({area,method,args});return {datasetId:'local'};};
  await client.openInGw('p',{id:'shared',currentVersion:4});await client.openInGw('p',{id:'shared',currentVersion:4});
  assert.equal(calls[0].method,'import');assert.deepEqual(calls[0].args.columnTypes,columns);
  assert.equal(calls[0].args.rows.length,101);assert.equal(calls[0].args.rows[100]['DT（s）'],100);
  assert.equal(calls[0].args.operationId,calls[1].args.operationId);
});
test('Briefer open retry does not create a second document or input block',async()=>{
  const client=new DataBrowserClient(),calls=[],pending={};let attempts=0;
  client.rpc=async(area,method,args)=>{
    calls.push(method);
    if(method==='create')return {documentId:'doc',revision:'initial'};
    if(method==='import_shared_dataset'){assert.equal(args.datasetVersion,7);assert.equal(args.expectedRevision,'initial');return {revision:'input'};}
    if(method==='open'&&attempts++===0)throw new Error('disconnected');
    return {};
  };
  const source={id:'shared',currentVersion:7,name:'Test'};
  await assert.rejects(client.newNotebook('p',source,pending),/disconnected/);
  await client.newNotebook('p',source,pending);
  assert.deepEqual(calls,['create','import_shared_dataset','open','open']);
});
