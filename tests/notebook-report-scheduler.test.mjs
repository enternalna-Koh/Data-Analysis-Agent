import test from 'node:test';
import assert from 'node:assert/strict';
import {createReportScheduler} from '../briefer-integration/native-ui/report-scheduler.mjs';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done});return {promise,resolve};};
test('large Yjs update bursts coalesce into one latest view report',async()=>{
  let calls=0,state=0,reported;
  const report=createReportScheduler(async()=>{calls++;reported=state;});
  const pending=[];
  for(let n=0;n<10000;n++){state=n;pending.push(report());}
  await Promise.all(pending);
  assert.equal(calls,1);assert.equal(reported,9999);
});
test('a report made during an in-flight request awaits the latest state without one RPC per event',async()=>{
  const entered=deferred(),release=deferred(),seen=[];let state='dirty';
  const report=createReportScheduler(async()=>{seen.push(state);if(seen.length===1){entered.resolve();await release.promise;}});
  const first=report();await entered.promise;
  state='saved';let resolved=false;const latest=Promise.all(Array.from({length:10000},()=>report())).then(()=>{resolved=true;});
  await Promise.resolve();assert.equal(resolved,false);
  release.resolve();await Promise.all([first,latest]);
  assert.deepEqual(seen,['dirty','saved']);assert.equal(resolved,true);
});
test('failed reports release the scheduler so the next flush can retry',async()=>{
  let calls=0;
  const report=createReportScheduler(()=>{if(++calls===1)throw new Error('offline');});
  await assert.rejects(report(),/offline/);await report();assert.equal(calls,2);
});
