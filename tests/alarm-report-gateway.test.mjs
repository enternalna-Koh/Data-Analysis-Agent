import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {validateAlarmReport} from '../analysis-contracts/alarm-reports.mjs';
import {createReportGateway} from '../graphic-analysis/service/report-gateway.mjs';
import {createHttpAdapter} from '../graphic-analysis/service/http.mjs';
import {createAnalysisTools} from '../graphic-analysis/dsh-adapter/tools.mjs';

const fileId='file_'+'a'.repeat(32),args={fileId,date:'2026-09-01',shift:'夜班'};
const report={reportId:'report-test',projectId:'p1',files:{summary:{filename:'统计.xlsx'},details:{filename:'明细.xlsx'}}};
function fixture(){
  const calls=[];
  const analysis={read:async id=>{assert.equal(id,'p1');calls.push(['scope',id]);}};
  const backend={call:async(m,a)=>{calls.push([m,a]);return report;},list:async()=>[report],get:async(p,id,kind)=>{
    assert.equal(p,'p1');assert.equal(id,'report-test');return {filename:report.files[kind].filename,bytes:Buffer.from('PKtest')};
  }};
  const shared={listFiles:async()=>[{id:fileId,filename:'报警.xlsx',version:1,sizeBytes:100},{id:'csv',filename:'a.csv'}]};
  return {calls,reports:createReportGateway({reports:backend,analysis,shared})};
}
test('report contract rejects missing criteria, invalid dates, arbitrary paths and silent extra options',()=>{
  assert.equal(validateAlarmReport(args),args);
  for(const invalid of [{...args,date:'2026-02-30'},{...args,date:'2026-2-3'},{...args,shift:'全部'},{...args,fileId:'../source.xlsx'},{...args,filters:{lines:[]}},{...args,filters:{lines:['x','x']}},{...args,rows:[]}])
    assert.throws(()=>validateAlarmReport(invalid));
  assert.throws(()=>validateAlarmReport({fileId}));
});
test('gateway validates scope before processing and returns persistent project-scoped download links',async()=>{
  const f=fixture();
  await assert.rejects(f.reports.call('report.generate',{...args,projectId:'other'}));
  assert.equal(f.calls.length,0);
  const value=await f.reports.call('report.generate',{...args,projectId:'p1'});
  assert.equal(value.files.summary.downloadUrl,'/api/analysis/v1/reports/report-test/summary?projectId=p1');
  assert.equal((await f.reports.call('report.list',{projectId:'p1'})).reports.length,1);
  assert.equal((await f.reports.call('report.sources',{projectId:'p1'})).files[0].fileId,fileId);
  assert.equal((await f.reports.call('report.sources',{projectId:'p1'})).files.length,1);
  await assert.rejects(f.reports.call('report.list',{projectId:'p1',path:'x'}));
});
test('native Agent report tools inject the current project and share the gateway',async()=>{
  const f=fixture();
  const tools=createAnalysisTools({reports:f.reports,reportOrigin:()=> 'http://127.0.0.1:3091',context:async()=>({project:{id:'p1'}})},'.',{defineTool:x=>x,HarnessError:Error});
  const tool=tools.find(t=>t.name==='analysis_generate_alarm_report');
  assert.equal(tool.parameters.date.required,true);
  const value=await tool.execute(args,{});
  assert.equal(value.projectId,'p1');
  assert.equal(value.files.summary.downloadUrl,'http://127.0.0.1:3091/api/analysis/v1/reports/report-test/summary?projectId=p1');
  assert.equal(f.calls[1][0],'report.generate');
  assert.equal((await tools.find(t=>t.name==='analysis_list_alarm_reports').execute({},{})).reports.length,1);
});
test('HTTP enforces authentication for report RPC and both downloads',async t=>{
  const {reports}=fixture();
  const adapter=createHttpAdapter({service:{},reports,reject:req=>req.headers.authorization==='test'?null:401});
  const server=createServer(adapter.api);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();adapter.dispose();});
  const url=`http://127.0.0.1:${server.address().port}/api/analysis/v1`;
  assert.equal((await fetch(url+'/reports/report-test/summary?projectId=p1')).status,401);
  const response=await fetch(url+'/rpc',{method:'POST',headers:{authorization:'test','content-type':'application/json'},body:JSON.stringify({method:'report.generate',args:{...args,projectId:'p1'}})});
  assert.equal(response.status,200);assert.equal((await response.json()).value.reportId,'report-test');
  for(const kind of ['summary','details']){
    const download=await fetch(url+`/reports/report-test/${kind}?projectId=p1`,{headers:{authorization:'test'}});
    assert.equal(download.status,200);assert.match(download.headers.get('content-disposition'),/attachment/);assert.equal(await download.text(),'PKtest');
  }
  assert.equal((await fetch(url+'/reports/report-test/unknown?projectId=p1',{headers:{authorization:'test'}})).status,404);
});
