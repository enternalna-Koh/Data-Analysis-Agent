import {test} from 'node:test';
import assert from 'node:assert/strict';
import {workbookSources,isReportDate,reportFilters,reportRequest,reportLayout,reportCoverage,reportDownload,fetchReportDownload,reportError,reportRpc} from '../briefer-integration/native-ui/alarm-report-model.mjs';

test('only available Excel originals in current response are selectable',()=>{
  const files=workbookSources({files:[
    {fileId:'a',filename:'示例报警.xlsx',version:1},{fileId:'b',filename:'早班.XLS'},
    {fileId:'c',filename:'preview.csv'},{fileId:'d',filename:'pending.xlsx',status:'pending'},
    {fileId:'e',filename:'bad.xlsx',ready:false},{fileId:'a',filename:'duplicate.xlsx'},
    {filename:'no-id.xlsx'},null,
  ]});
  assert.deepEqual(files.map(file=>file.fileId),['a','b']);
  assert.deepEqual(workbookSources({}),[]);
});

test('workday and shift are explicit and invalid calendar days are rejected',()=>{
  for(const date of ['',undefined,'2026-02-29','2026-02-31','2026-8-25','2026-08-25T08:00:00'])assert.equal(isReportDate(date),false);
  assert.equal(isReportDate('2028-02-29'),true);
  const input={projectId:'project',fileId:'a',date:'2026-08-25',shift:'白班'};
  assert.deepEqual(reportRequest(input,[{fileId:'a'}]),{...input,layout:'template'});
  assert.throws(()=>reportRequest({...input,date:''},[{fileId:'a'}]),/工作日/);
  assert.throws(()=>reportRequest({...input,shift:''},[{fileId:'a'}]),/白班或夜班/);
  assert.throws(()=>reportRequest(input,[{fileId:'other'}]),/原始文件/);
});

test('new exports default to the original template while standard layout is an explicit choice',()=>{
  const input={projectId:'project',fileId:'a',date:'2020-02-02',shift:'夜班'},files=[{fileId:'a'}];
  assert.equal(reportRequest(input,files).layout,'template');
  assert.equal(reportRequest({...input,layout:'standard'},files).layout,'standard');
  for(const layout of ['original','',null])assert.throws(()=>reportRequest({...input,layout},files),/报表格式/);
  assert.equal(reportLayout({layout:'template'}),'template');
  assert.equal(reportLayout({layout:'standard'}),'standard');
  assert.equal(reportLayout({createdAt:'2026-10-14'}),'standard','Persisted legacy records must never acquire the new default');
});

test('template coverage uses actual matched and unmatched rows, never detail totals or legacy inference',()=>{
  const templateCoverage={matchedRows:7,unmatchedRows:3,totalRows:10};
  assert.deepEqual(reportCoverage({layout:'template',templateCoverage,counts:{rowCount:10}}),templateCoverage);
  assert.equal(reportCoverage({layout:'template',counts:{rowCount:10}}),null,'Do not manufacture full coverage from detail count');
  assert.equal(reportCoverage({templateCoverage}),null,'Old standard reports do not become templates because of a coverage-like field');
  assert.equal(reportCoverage({layout:'standard',templateCoverage}),null);
  assert.deepEqual(reportCoverage({layout:'template',templateCoverage:{...templateCoverage,addedIssueCount:2,addedStationCount:1}}),{...templateCoverage,addedIssueCount:2,addedStationCount:1});
  assert.deepEqual(reportCoverage({layout:'template',templateCoverage:{...templateCoverage,addedIssueCount:-1,addedStationCount:'2'}}),templateCoverage,'Malformed optional added counts are not shown as facts');
  for(const invalid of [{matchedRows:7,unmatchedRows:0,totalRows:10},{matchedRows:-1,unmatchedRows:11,totalRows:10},{matchedRows:0.5,unmatchedRows:9.5,totalRows:10},{matchedRows:10,totalRows:10}])assert.equal(reportCoverage({layout:'template',templateCoverage:invalid}),null);
});

test('exact optional filter values preserve punctuation and omit blank conditions',()=>{
  const filters=reportFilters({lines:'Example-Line-08\r\n Example-Line-10 \nExample-Line-08',issues:'示例告警,输入:X01.00\n示例输入停止',instances:'  '});
  assert.deepEqual(filters,{lines:['Example-Line-08','Example-Line-10'],issues:['示例告警,输入:X01.00','示例输入停止']});
  assert.deepEqual(reportFilters(),{});
});

test('worksheet is explicit when supplied and never defaults to the first sheet',()=>{
  const input={projectId:'project',fileId:'a',date:'2026-08-25',shift:'夜班'},files=[{fileId:'a'}];
  assert.equal('sheet' in reportRequest({...input,sheet:'  '},files),false);
  assert.equal(reportRequest({...input,sheet:' 夜班原始表 '},files).sheet,'夜班原始表');
  assert.match(reportError({code:'SHEET_REQUIRED'}),/不会自动选择第一张表/);
});

test('download links remain authenticated same-origin report downloads',()=>{
  assert.deepEqual(reportDownload({filename:'汇总.xlsx',downloadUrl:'/api/analysis/v1/reports/report_123/summary?projectId=p_123'}),{filename:'汇总.xlsx',href:'/api/analysis/v1/reports/report_123/summary?projectId=p_123'});
  for(const url of ['https://example.com/a','javascript:alert(1)','//example.com/a','/api/analysis/v1/reports/../summary?x=1','/api/analysis/v1/reports/r/other?x=1'])assert.equal(reportDownload({downloadUrl:url}),null);
});

test('Excel download uses the authenticated page and rejects login HTML or incomplete bodies',async()=>{
  const file={filename:'明细.xlsx',byteLength:6,downloadUrl:'/api/analysis/v1/reports/r/details?projectId=p'};
  const type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const result=await fetchReportDownload(file,{fetchImpl:async(url,options)=>{
    assert.equal(url,file.downloadUrl);assert.equal(options.credentials,'same-origin');assert.equal(options.cache,'no-store');
    return new Response('PKtest',{headers:{'content-type':type}});
  }});
  assert.equal(result.filename,file.filename);assert.equal(await result.blob.text(),'PKtest');
  for(const status of [401,403])await assert.rejects(fetchReportDownload(file,{fetchImpl:async()=>new Response('',{status})}),e=>e.code==='UNAUTHORIZED');
  await assert.rejects(fetchReportDownload(file,{fetchImpl:async()=>new Response('<html>Sign in</html>',{headers:{'content-type':'text/html'}})}),/未收到 Excel/);
  await assert.rejects(fetchReportDownload(file,{fetchImpl:async()=>new Response('PK',{headers:{'content-type':type}})}),/不完整/);
  await assert.rejects(fetchReportDownload({...file,downloadUrl:'https://example.com/export'},{fetchImpl:()=>{throw Error('must not fetch');}}),/下载地址无效/);
});

test('report RPC keeps project scope and sends no Notebook state',async()=>{
  let captured;
  const value=await reportRpc('report.generate',{projectId:'p_current',fileId:'file_current',date:'2026-08-25',shift:'白班'}, {fetchImpl:async(url,options)=>{
    captured={url,body:JSON.parse(options.body)};
    return {ok:true,json:async()=>({ok:true,value:{reportId:'generated'}})};
  }});
  assert.equal(captured.url,'/api/analysis/v1/rpc');
  assert.deepEqual(captured.body,{method:'report.generate',args:{projectId:'p_current',fileId:'file_current',date:'2026-08-25',shift:'白班'}});
  assert.deepEqual(value,{reportId:'generated'});
});

test('no data and transport errors remain failures with actionable messages',async()=>{
  await assert.rejects(reportRpc('report.generate',{}, {fetchImpl:async()=>({ok:false,json:async()=>({ok:false,error:{code:'REPORT_NO_DATA',message:'No rows'}})})}),error=>error.code==='REPORT_NO_DATA'&&/没有匹配记录/.test(reportError(error)));
  await assert.rejects(reportRpc('report.sources',{}, {fetchImpl:async()=>{throw new TypeError('Failed to fetch')}}),error=>error.code==='NETWORK_ERROR');
  assert.match(reportError({code:'REPORT_TIMEOUT'}),/刷新历史报表/);
  assert.equal(reportError({message:'Failed reading C:\\private\\data.xlsx'},'读取失败'),'读取失败');
  assert.equal(reportError({message:'需包含工作日与班次字段'}),'需包含工作日与班次字段');
});
