import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { AnalysisService } from '../graphic-analysis/service/analysis-service.mjs';
import { FileService } from '../graphic-analysis/service/file-service.mjs';
import { createAnalysisTools } from '../dsh-web/profiles/web/local-plugins/graphic-analysis/tools.js';
import engine from '../graphic-analysis/dist/engine.cjs';

const op = () => randomUUID();
export function fixtureWorkbook(type = 'xlsx', { multiple = true, formulas = false, date1904 = false } = {}) {
  const book = XLSX.utils.book_new();
  if (date1904) book.Workbook = { WBProps: { date1904: true } };
  const sheet = XLSX.utils.aoa_to_sheet([
    ['编号','长编号','日期','产量','产量','说明'],
    ['00123','12345678901234567890',null,10,2,'=不是公式'],
    ['00456','99999999999999999999',null,20,3,'中文'],
  ]);
  sheet.C2 = { t:'n', v:date1904 ? 0 : 45292, z:'yyyy-mm-dd' };
  sheet.C3 = { t:'n', v:date1904 ? 1.5 : 45293.5, z:'yyyy-mm-dd hh:mm:ss' };
  if (formulas) { sheet.D2 = { t:'n', f:'1+9', v:10 }; sheet.D3 = { t:'n', f:'10+10' }; }
  XLSX.utils.book_append_sheet(book,sheet,'生产');
  if (multiple) XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['项目','值'],['其他',99]]),'说明');
  return XLSX.write(book,{ type:'buffer', bookType:type === 'xls' ? 'biff8' : 'xlsx' });
}
async function fixture(t, options = {}) {
  await mkdir(resolve('.runtime'),{recursive:true});
  const directory = await mkdtemp(resolve('.runtime/excel-test-'));
  const analysis = new AnalysisService({ directory, engine });
  const project = await analysis.initialize(directory);
  const files = new FileService({ analysis, ...options }); t.after(() => files.dispose());
  const gateway = { files, project:cwd => analysis.ensureProject(cwd), call:(...args) => analysis.call(...args) };
  const tools = createAnalysisTools(gateway,directory);
  return { analysis, files, projectId:project.id, directory, tools, invoke:(name,args) => tools.find(t => t.name === name).execute(args,{}) };
}
test('XLSX and XLS inspect sheets, preserve identifiers/dates, disambiguate headers and persist types', async t => {
  for (const type of ['xlsx','xls']) {
    const f = await fixture(t), { fileId } = await f.files.upload(f.projectId,`生产.${type}`,fixtureWorkbook(type));
    const initial = await f.files.call('file.preview',{ projectId:f.projectId,fileId });
    assert.equal(initial.requiresSheet,true); assert.equal(initial.sheets.length,2);
    await assert.rejects(f.files.call('file.import',{projectId:f.projectId,fileId,name:'错误',operationId:op()}),{code:'SHEET_REQUIRED'});
    const options = { sheet:'生产' };
    const preview = await f.files.call('file.preview',{projectId:f.projectId,fileId,options});
    assert.deepEqual(preview.columns.map(c => c.name),['编号','长编号','日期','产量','产量_2','说明']);
    assert.equal(preview.rows[0].编号,'00123'); assert.equal(preview.rows[0].日期,'2024-01-01');
    const args = { projectId:f.projectId,fileId,name:'生产数据',options,operationId:op() };
    const imported = await f.files.call('file.import',args);
    assert.deepEqual(imported,JSON.parse(JSON.stringify(imported)),'First import must be lossless JSON for native DSH output validation');
    assert.equal((await f.files.call('file.import',args)).duplicate,true);
    const archive = await f.analysis.call('export',{projectId:f.projectId,datasetId:imported.id});
    assert.equal(archive.dataset.rows[0].f2,'12345678901234567890');
    assert.equal(archive.dataset.fields[0].dataType,'text'); assert.equal(archive.dataset.fields[2].semanticType,'temporal');
    const artifact = await f.files.call('file.export',{projectId:f.projectId,datasetId:imported.id});
    const file = await f.files.get(f.projectId,artifact.fileId,'export');
    const sheet = XLSX.read(file.bytes,{cellDates:true}).Sheets['数据'];
    assert.equal(sheet.A2.v,'00123'); assert.equal(sheet.B2.t,'s'); assert.equal(sheet.F2.f,undefined); assert.equal(sheet.F2.v,'=不是公式');
    assert.equal(sheet.C2.v.toISOString().slice(0,10),'2024-01-01');
  }
});
test('formula caches are explicit; missing values fail or require blank policy; 1904 dates are supported', async t => {
  const f = await fixture(t);
  const {fileId} = await f.files.upload(f.projectId,'公式.xlsx',fixtureWorkbook('xlsx',{multiple:false,formulas:true,date1904:true}));
  const args = {projectId:f.projectId,fileId,name:'公式',operationId:op()};
  const preview = await f.files.call('file.preview',args);
  assert.equal(preview.rows[0].日期,'1904-01-01');
  assert.equal(preview.canImport,false);
  await assert.rejects(f.files.call('file.import',args),{code:'FORMULA_RESULT_MISSING'});
  const imported = await f.files.call('file.import',{...args,options:{missingFormula:'blank'}});
  const archive = await f.analysis.call('export',{projectId:f.projectId,datasetId:imported.id});
  assert.equal(archive.dataset.rows[0].f4,10); assert.equal(archive.dataset.rows[1].f4,null);
});
test('DSH file tools use workspace boundaries and the same typed data as service imports', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory,'input.xlsx'),fixtureWorkbook());
  const preview = await f.invoke('analysis_preview_file',{path:'input.xlsx',options:{sheet:'生产'}});
  const imported = await f.invoke('analysis_import',{fileId:preview.fileId,name:'工具导入',options:{sheet:'生产'},operationId:op()});
  assert.equal(imported.rowCount,2); assert.equal(imported.fields[1].dataType,'text');
  await assert.rejects(f.invoke('analysis_preview_file',{path:'../../package.json'}),{code:'FILE_OUTSIDE_WORKSPACE'});
  const other = await f.analysis.ensureProject(join(f.directory,'other'));
  await assert.rejects(f.files.call('file.preview',{projectId:other.id,fileId:preview.fileId}),{code:'FILE_NOT_FOUND'});
});
test('query export includes all rows beyond the 500-row model preview and supports aggregation', async t => {
  const f = await fixture(t);
  const imported = await f.invoke('analysis_import',{name:'大表',rows:Array.from({length:650},(_,i) => ({分组:i%2 ? 'A':'B',金额:i})),operationId:op()});
  const query = {workflow:[{type:'view',query:[{op:'raw',fields:['f1','f2']}]}]};
  assert.equal((await f.invoke('analysis_query',{datasetId:imported.id,query})).rows.length,500);
  const artifact = await f.invoke('analysis_export',{datasetId:imported.id,scope:'query',query});
  assert.equal(artifact.rowCount,650);
  const file = await f.files.get(f.projectId,artifact.fileId,'export');
  const sheet = XLSX.read(file.bytes).Sheets['数据']; assert.equal(XLSX.utils.sheet_to_json(sheet).length,650);
  const aggregate = {workflow:[{type:'view',query:[{op:'aggregate',groupBy:['f1'],measures:[{field:'f2',agg:'sum',asFieldKey:'合计'}]}]}]};
  const result = await f.invoke('analysis_export',{datasetId:imported.id,scope:'query',query:aggregate}); assert.equal(result.rowCount,2);
  await assert.rejects(f.invoke('analysis_export',{datasetId:imported.id,scope:'query',query:{...query,limit:500}}),{code:'INVALID_EXPORT'});
});
test('invalid files, expired uploads, cancelled workers and wrong field types fail explicitly', async t => {
  const f = await fixture(t);
  await assert.rejects(f.files.upload(f.projectId,'fake.xlsx',Buffer.from('hello')),{code:'INVALID_EXCEL'});
  const upload = await f.files.upload(f.projectId,'valid.xlsx',fixtureWorkbook('xlsx',{multiple:false}));
  await assert.rejects(f.files.call('file.preview',{projectId:f.projectId,fileId:upload.fileId,options:{columnTypes:[{column:6,type:'number'}]}}),{code:'TYPE_CONFLICT'});
  const abort = new AbortController(); abort.abort(new Error('cancelled'));
  await assert.rejects(f.files.call('file.preview',{projectId:f.projectId,fileId:upload.fileId},{signal:abort.signal}),/cancelled/);
  f.files.files.get(upload.fileId).expiresAt=0;
  await assert.rejects(f.files.call('file.preview',{projectId:f.projectId,fileId:upload.fileId}),{code:'FILE_NOT_FOUND'});
});
