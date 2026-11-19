import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveReportOrigin,agentReportLinks} from '../graphic-analysis/dsh-adapter/report-links.mjs';

const projectId='p_report-test';
const record=(reportId='report-test')=>({
  reportId,projectId,layout:'template',date:'2026-09-01',shift:'夜班',
  counts:{rowCount:1681},templateCoverage:{matchedRows:1681,unmatchedRows:0,totalRows:1681},
  files:Object.fromEntries(['summary','details'].map(kind=>[kind,{
    filename:`${kind}.xlsx`,downloadUrl:`/api/analysis/v1/reports/${reportId}/${kind}?projectId=${projectId}`,
  }])),
});
function freeze(value){
  if(value&&typeof value==='object'){
    for(const item of Object.values(value))freeze(item);
    Object.freeze(value);
  }
  return value;
}

test('report origin uses the actual loopback bind port or an explicit website origin',()=>{
  for(const port of [3081,3091])assert.equal(resolveReportOrigin({host:'127.0.0.1',port}),`http://127.0.0.1:${port}`);
  assert.equal(resolveReportOrigin({publicOrigin:'https://analytics.example.com/',host:'0.0.0.0',port:3081}),'https://analytics.example.com');
  assert.equal(resolveReportOrigin({publicOrigin:'http://reports.example.com:8080',host:'127.0.0.1',port:3091}),'http://reports.example.com:8080');
});

test('report origin refuses unsafe URL components and ambiguous bind addresses',()=>{
  for(const publicOrigin of [
    'javascript:alert(1)','file:///reports','//evil.example','not a URL',
    'https://user:secret@reports.example','https://reports.example/export',
    'https://reports.example/?token=secret','https://reports.example/#download',
  ])assert.throws(()=>resolveReportOrigin({publicOrigin,host:'127.0.0.1',port:3081}),error=>error.code==='REPORT_ORIGIN_UNAVAILABLE',publicOrigin);
  for(const options of [
    {},{host:'0.0.0.0',port:3081},{host:'evil.example',port:3081},
    {host:'127.0.0.1',port:0},{host:'127.0.0.1',port:65536},
    {host:'127.0.0.1',port:3081.5},{host:'127.0.0.1',port:'3081'},
  ])assert.throws(()=>resolveReportOrigin(options),error=>error.code==='REPORT_ORIGIN_UNAVAILABLE');
});

test('generate links become absolute HTTP Markdown links without mutating the gateway result',()=>{
  const source=freeze(record()),before=structuredClone(source);
  const result=agentReportLinks(source,'http://127.0.0.1:3091');
  assert.notEqual(result,source);
  assert.deepEqual(source,before);
  assert.deepEqual(result.counts,source.counts);
  assert.deepEqual(result.templateCoverage,source.templateCoverage);
  for(const kind of ['summary','details']){
    const file=result.files[kind];
    assert.equal(file.downloadUrl,`http://127.0.0.1:3091${source.files[kind].downloadUrl}`);
    assert.equal(file.filename,source.files[kind].filename);
    assert.notEqual(file,source.files[kind]);
    assert.equal(new URL(file.downloadUrl).origin,'http://127.0.0.1:3091','Native Markdown validates URLs without a base');
  }
});

test('existing report lists receive links for each result and keep persisted metadata unchanged',()=>{
  const source=freeze({reports:[record('first'),{...record('legacy'),layout:undefined}],cursor:'unchanged'}),before=structuredClone(source);
  const result=agentReportLinks(source,'https://reports.example.com');
  assert.deepEqual(source,before);
  assert.equal(result.cursor,'unchanged');
  assert.equal(result.reports.length,2);
  assert.equal(result.reports[1].layout,undefined,'Link presentation must not relabel legacy standard reports');
  for(const report of result.reports)for(const kind of ['summary','details'])assert.equal(report.files[kind].downloadUrl,`https://reports.example.com/api/analysis/v1/reports/${report.reportId}/${kind}?projectId=${projectId}`);
  assert.deepEqual(agentReportLinks({reports:[]},'https://reports.example.com'),{reports:[]});
});

test('unexpected download destinations cannot become trusted chat links',()=>{
  for(const downloadUrl of [
    'https://evil.example/summary?projectId=p','//evil.example/summary?projectId=p',
    '/api/analysis/v1/reports/../summary?projectId=p',
    '/api/analysis/v1/reports/r/other?projectId=p',
    '/api/analysis/v1/reports/r/details?projectId=p',
    '/api/analysis/v1/reports/r/summary?projectId=p&redirect=https://evil.example',
    '/api/analysis/v1/reports/r/summary?projectId=p#fragment',
  ]){
    const source=record();source.files.summary.downloadUrl=downloadUrl;
    assert.throws(()=>agentReportLinks(source,'https://reports.example.com'),error=>error.code==='REPORT_DOWNLOAD_INVALID',downloadUrl);
  }
  const missing=record();delete missing.files.details;
  assert.throws(()=>agentReportLinks(missing,'https://reports.example.com'),error=>error.code==='REPORT_DOWNLOAD_INVALID');
});
