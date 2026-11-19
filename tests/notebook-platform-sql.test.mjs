import test from 'node:test';
import assert from 'node:assert/strict';
import {runPlatformQuery} from '../integrations/briefer-extensions/local-platform-sql.js';

// These values exist only in this test worker and never contact a real service.
process.env.DATA_PLATFORM_API_URL='http://unit.invalid';
process.env.DATA_CONNECTION_SERVICE_TOKEN='test-only';
const result={columns:[{name:'value',type:'number'}],rows:[{value:17}],rowCount:1,truncated:false};
function fixture({jobs,step=200,abortOnCancel=false}){
  let clock=0,status='running',index=0;const calls=[];
  const item={getStatus:()=>({_tag:status})};
  const fetcher=async(url,options)=>{const path=new URL(url).pathname;calls.push(path);let job;
    if(path.endsWith('/cancel')){if(abortOnCancel)status='aborting';job={id:'q',status:'cancelling'};}
    else job=jobs[Math.min(index++,jobs.length-1)];
    return {ok:true,json:async()=>({ok:true,value:job})};
  };
  return {args:{source:{workspaceId:'default',connectionId:'sample'},sql:'SELECT 17',item,fetcher,now:()=>clock,wait:async()=>{clock+=step;}},calls,setStatus:value=>{status=value;}};
}
test('successful connection output preserves query provenance',async()=>{
  const f=fixture({jobs:[{id:'q',status:'running'},{id:'q',status:'succeeded',result}]});
  const output=await runPlatformQuery(f.args);assert.equal(output.queryJobId,'q');assert.equal(output.connectionId,'sample');assert.equal(output.rows[0].value,17);
});
test('safe connector error code and diagnostic survive the Notebook adapter',async()=>{
  const f=fixture({jobs:[{id:'q',status:'failed',error:{code:'QUERY_NOT_ALLOWED',message:'Only SELECT is allowed'}}]});
  await assert.rejects(runPlatformQuery(f.args),error=>error.code==='QUERY_NOT_ALLOWED'&&error.message==='Only SELECT is allowed');
});
test('adapter deadline requests cancellation once and reports timeout',async()=>{
  const f=fixture({jobs:[{id:'q',status:'running'},{id:'q',status:'running'},{id:'q',status:'cancelled'}],step:120001});
  await assert.rejects(runPlatformQuery(f.args),error=>error.code==='CONNECTION_TIMEOUT');assert.equal(f.calls.filter(path=>path.endsWith('/cancel')).length,1);
});
test('an explicit user cancellation keeps cancellation semantics',async()=>{
  const f=fixture({jobs:[{id:'q',status:'running'},{id:'q',status:'cancelled'}]});
  f.args.wait=async()=>{f.setStatus('aborting');};
  await assert.rejects(runPlatformQuery(f.args),error=>error.code==='CANCELLED');
});
test('unconfirmed cancellation cannot claim a terminal timeout or success',async()=>{
  const f=fixture({jobs:[{id:'q',status:'running'}],step:120001});
  await assert.rejects(runPlatformQuery(f.args),error=>error.code==='CANCELLATION_UNCONFIRMED');assert.equal(f.calls.filter(path=>path.endsWith('/cancel')).length,1);
});
test('driver timeout code remains a timeout without adapter cancellation',async()=>{
  const f=fixture({jobs:[{id:'q',status:'failed',error:{code:'CONNECTION_TIMEOUT',message:'Driver timeout'}}]});
  await assert.rejects(runPlatformQuery(f.args),error=>error.code==='CONNECTION_TIMEOUT');assert.equal(f.calls.filter(path=>path.endsWith('/cancel')).length,0);
});
test('truncated remote results cannot become a complete Notebook DataFrame',async()=>{
  const f=fixture({jobs:[{id:'q',status:'succeeded',result:{...result,truncated:true}}]});
  await assert.rejects(runPlatformQuery(f.args),error=>error.code==='INCOMPLETE_RESULT');
});
