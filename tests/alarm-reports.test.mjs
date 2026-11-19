import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import ExcelJS from 'exceljs';
import {AlarmReportService} from '../graphic-analysis/service/alarm-report-service.mjs';
import {ALARM_FIELDS,aggregateAlarmReport,EMPTY_ISSUE} from '../graphic-analysis/file-adapter/alarm-report.mjs';

const fileId='file_'+'a'.repeat(32),projectId='p_'+'1'.repeat(24),otherProject='p_'+'2'.repeat(24);
const headers=['序号','Site','Product','Building',...ALARM_FIELDS];
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const record=(changes={})=>({'序号':1,Site:'site',Product:'product',Building:'building',LineType:'PACK',Line:'L1',Station:'Example-A',Instance:'Example-A-1',Event:'event','DT Types':'UD',Classifications:'OT','Alarm Code':'00204','Issue Description':'卡料','Start time':'2020-02-02T23:59:30','End time':'2020-02-03T00:01:30','DT（s）':120,'工作日':'2020-02-02','班次':'夜班',...changes});
const args={projectId,fileId,date:'2020-02-02',shift:'夜班',layout:'standard'};
async function workbook(rows,{secondSheet=false,fields=headers}={}) {
  const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('报警原始数据');sheet.addRow(fields);
  for(const item of rows){const row=sheet.addRow(fields.map(name=>['Start time','End time','工作日'].includes(name)?new Date(`${item[name]}${name==='工作日'?'T00:00:00Z':'Z'}`):item[name]??null));for(const name of ['Start time','End time','工作日']){const index=fields.indexOf(name);if(index>=0)row.getCell(index+1).numFmt=name==='工作日'?'yyyy-mm-dd':'yyyy-mm-dd hh:mm:ss';}}
  if(secondSheet)book.addWorksheet('说明').addRow(['另一个工作表']);
  return Buffer.from(await book.xlsx.writeBuffer());
}
async function fixture(t,rows,options={}) {
  const directory=await mkdtemp(join(tmpdir(),'alarm-report-')),bytes=await workbook(rows,options);
  const shared={readFile:async(p,id)=>{assert.equal(p,projectId);assert.equal(id,fileId);return {file:{id:fileId,workspaceId:projectId,name:'示例报警.xlsx',sha256:sha(bytes),version:3,sizeBytes:bytes.length},bytes};}};
  const service=new AlarmReportService({shared,directory,...options.service});
  t.after(async()=>{service.dispose();await rm(directory,{recursive:true,force:true});});
  return {service,directory,shared,bytes};
}
const parsed=rows=>({rows,columns:headers.map(name=>({name})),warnings:[]});

test('workday + shift retains midnight night records, filters exact values and reconciles all group/channel totals',()=>{
  const rows=[record({'End time':'2020-02-03'}),record({Line:'L2',Instance:'Example-A-2','DT（s）':30.5}),record({'Issue Description':null,'DT（s）':0}),record({Station:'Example-B',Instance:'Example-B-1','DT（s）':60}),record({'工作日':'2020-02-03','DT（s）':500}),record({'班次':'白班','DT（s）':700})];
  const report=aggregateAlarmReport(parsed(rows),args);
  assert.deepEqual(report.counts,{rowCount:4,totalSeconds:210.5,totalMinutes:210.5/60});
  assert.equal(report.groups.reduce((sum,g)=>sum+g.count,0),4);
  for(const group of report.groups){assert.equal(group.issues.reduce((sum,i)=>sum+i.seconds,0),group.seconds);assert.equal(group.channels.reduce((sum,c)=>sum+c.seconds,0),group.seconds);for(const issue of group.issues)assert.equal(Object.values(issue.channels).reduce((sum,c)=>sum+c.count,0),issue.count);}
  assert.equal(report.groups[0].issues.some(issue=>issue.issue===EMPTY_ISSUE),true);
  const filtered=aggregateAlarmReport(parsed(rows),{...args,filters:{lines:['L2'],instances:['Example-A-2'],issues:['卡料'],stations:['Example-A']}});
  assert.equal(filtered.counts.rowCount,1);assert.equal(filtered.counts.totalSeconds,30.5);
});

test('missing coverage warns without adding fake line/instance columns; blank issue has explicit category',()=>{
  const report=aggregateAlarmReport(parsed([record({'Issue Description':'  '})]),{...args,filters:{lines:['L1','L9']}});
  assert.equal(report.groups[0].channels.length,1);assert.equal(report.groups[0].issues[0].issue,EMPTY_ISSUE);assert.match(report.warnings.join('\n'),/L9.*未填充为 0/);
  assert.throws(()=>aggregateAlarmReport(parsed([record()]),{...args,filters:{lines:['L9']}}),{code:'REPORT_NO_DATA'});
});

test('bad dates, shifts and durations anywhere in complete source reject rather than drop unselected rows',()=>{
  for(const changes of [{'工作日':'2026-02-30'},{'Start time':'2020-02-02T25:00:00'},{'End time':'2020-02-02T22:00:00'},{'DT（s）':-1},{'DT（s）':'120'},{'班次':'中班'},{Line:''}])assert.throws(()=>aggregateAlarmReport(parsed([record(),record({...changes,'工作日':changes['工作日']??'2026-08-01'})]),args));
  assert.throws(()=>aggregateAlarmReport({...parsed([record()]),columns:[{name:'Station'}]},args),{code:'INVALID_REPORT_FIELDS'});
  assert.throws(()=>aggregateAlarmReport({...parsed([record()]),warnings:['重复表头 Station 已重命名']},args),{code:'INVALID_REPORT_FIELDS'});
});

test('real XLSX contains typed detail fields, dynamic merged channels, styles, frozen panes and matching values',async t=>{
  const long='需要完整展示的较长异常描述'.repeat(10);
  const {service}=await fixture(t,[record({'Issue Description':long}),record({Instance:'Example-A-2','DT（s）':60}),record({Line:'L2',Instance:'实际通道','DT（s）':15}),record({'Issue Description':null,'DT（s）':5})]);
  const report=await service.call('report.generate',args);
  assert.deepEqual(report.counts,{rowCount:4,totalSeconds:200,totalMinutes:200/60});assert.equal(report.source.version,3);
  for(const kind of ['summary','details']){const file=await service.get(projectId,report.reportId,kind);assert.equal(file.bytes.subarray(0,2).toString(),'PK');assert.equal(file.bytes.length,report.files[kind].byteLength);assert.equal(file.sha256,sha(file.bytes));const book=new ExcelJS.Workbook();await book.xlsx.load(file.bytes);assert.equal(book.worksheets.length,2);assert.match(book.getWorksheet('统计说明').getColumn(2).values.join('\n'),/值快照.*不会重新计算/);for(const sheet of book.worksheets)sheet.eachRow(row=>row.eachCell(cell=>assert.equal(cell.formula,undefined)));const sheet=book.worksheets[0];assert.equal(sheet.views[0].state,'frozen');assert.ok(sheet.model.merges.length);assert.equal(sheet.getCell('A1').fill.fgColor.argb,'17365D');if(kind==='details'){assert.deepEqual(sheet.getRow(3).values.slice(1),ALARM_FIELDS);assert.equal(sheet.rowCount,7);assert.ok(sheet.getCell('J4').value instanceof Date);assert.ok(sheet.getCell('M4').value instanceof Date);assert.equal(sheet.getCell('L4').value,120);assert.equal(sheet.getCell('H4').value,'00204');assert.equal(sheet.getCell('I7').value,null);assert.ok(sheet.getRow(4).height>30);}else{const subtotal=[];sheet.eachRow(row=>{if(row.getCell(1).value==='小计（全部选中异常）')subtotal.push(row);});assert.equal(subtotal[0].getCell(6).value,4);assert.equal(subtotal[1].getCell(6).value,200/60);assert.equal(sheet.getCell('C5').value,'L1');assert.equal(sheet.getCell('E5').value,'L2');}}
});

test('persistent reports survive service recreation and cannot be downloaded from another project or path',async t=>{
  const {service,shared,directory}=await fixture(t,[record()]);const report=await service.call('report.generate',args);
  const reopened=new AlarmReportService({shared,directory});t.after(()=>reopened.dispose());
  assert.deepEqual((await reopened.list(projectId)).map(r=>r.reportId),[report.reportId]);assert.equal((await reopened.get(projectId,report.reportId,'details')).bytes.length,report.files.details.byteLength);
  assert.deepEqual(await reopened.list(otherProject),[]);await assert.rejects(reopened.get(otherProject,report.reportId,'details'),{code:'REPORT_NOT_FOUND'});await assert.rejects(reopened.get('../escape',report.reportId,'details'),{code:'PROJECT_SCOPE'});await assert.rejects(reopened.get(projectId,'../escape','details'),{code:'REPORT_NOT_FOUND'});await assert.rejects(reopened.get(projectId,report.reportId,'../summary'),{code:'REPORT_NOT_FOUND'});
  await writeFile(join(directory,projectId,report.reportId,'summary.xlsx'),'changed');await assert.rejects(reopened.get(projectId,report.reportId,'summary'),{code:'REPORT_FILE_CHANGED'});
});

test('source digest/project mismatches reject, and no-data does not persist an empty report',async t=>{
  const {service,shared}=await fixture(t,[record()]);await assert.rejects(service.call('report.generate',{...args,date:'2026-08-01'}),{code:'REPORT_NO_DATA'});assert.deepEqual(await service.list(projectId),[]);
  const original=shared.readFile;shared.readFile=async(...a)=>{const value=await original(...a);return {...value,file:{...value.file,workspaceId:otherProject}};};await assert.rejects(service.call('report.generate',args),{code:'PROJECT_SCOPE'});
  shared.readFile=async(...a)=>{const value=await original(...a);return {...value,file:{...value.file,sha256:'0'.repeat(64)}};};await assert.rejects(service.call('report.generate',args),{code:'PROJECT_FILE_CHANGED'});
});

test('multiple sheets require explicit choice and source error cells cannot become valid reports',async t=>{
  const {service,shared,bytes}=await fixture(t,[record()],{secondSheet:true});await assert.rejects(service.call('report.generate',args),{code:'SHEET_REQUIRED'});assert.equal((await service.call('report.generate',{...args,sheet:'报警原始数据'})).counts.rowCount,1);
  const book=new ExcelJS.Workbook();await book.xlsx.load(bytes);book.worksheets[0].getCell('P2').value={error:'#REF!'};const invalid=Buffer.from(await book.xlsx.writeBuffer());shared.readFile=async()=>({file:{id:fileId,workspaceId:projectId,name:'error.xlsx',sha256:sha(invalid),version:1},bytes:invalid});
  await assert.rejects(service.call('report.generate',{...args,sheet:'报警原始数据'}),{code:'EXCEL_CELL_ERROR'});
});

test('worker timeout and concurrency limit fail clearly and release capacity without partial reports',async t=>{
  const {service,shared}=await fixture(t,[record()],{service:{timeoutMs:1,maxConcurrent:1}});
  let release;const blocked=new Promise(resolve=>{release=resolve;}),read=shared.readFile;shared.readFile=async(...a)=>{await blocked;return read(...a);};
  const first=service.call('report.generate',args);await new Promise(resolve=>setImmediate(resolve));await assert.rejects(service.call('report.generate',args),{code:'REPORT_BUSY'});release();await assert.rejects(first,{code:'REPORT_TIMEOUT'});assert.equal(service.active.size,0);assert.deepEqual(await service.list(projectId),[]);
});
