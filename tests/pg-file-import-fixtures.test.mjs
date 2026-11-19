import test from 'node:test';
import assert from 'node:assert/strict';
import {businessFileFixtures} from './fixtures/pg-file-import.mjs';
import {inspectWorkbook,importSheet} from '../graphic-analysis/file-adapter/excel.mjs';
import {parseImportFile} from '../data-platform/connections/file-import-parser.mjs';

test('independent synthetic fixture exercises multiple sheets, full rows and late inference',()=>{
  const f=businessFileFixtures();
  const preview=inspectWorkbook(f.xlsx.bytes);
  assert.equal(preview.requiresSheet,true);assert.deepEqual(preview.sheets.map(s=>s.name),f.xlsx.sheets);
  assert.throws(()=>importSheet(f.xlsx.bytes),{code:'SHEET_REQUIRED'});
  const parsed=importSheet(f.xlsx.bytes,f.xlsx.options);
  assert.equal(parsed.rowCount,1007);assert.deepEqual(parsed.rows,f.xlsx.rows);
  assert.deepEqual(parsed.columnTypes,f.xlsx.columns);
  assert.equal(parsed.rows[1006].超长编号,'12345678901234568896');
  assert.equal(parsed.rows[900].后段混合值,'待核查900');
  assert.equal(parsed.rows.reduce((n,r)=>n+Math.round(r.金额*100),0),f.totals.amountCents);
});

test('CSV oracle preserves identifiers and lexical timestamp precision without deriving expected values from the parser',()=>{
  const f=businessFileFixtures();
  assert.equal(f.csv.rows.length,1007);assert.equal(f.csv.rows[0].订单编号,'000001');
  assert.equal(f.csv.rows[0].超长编号,'12345678901234567890');
  assert.equal(f.csv.rows[0].带时区时间,'2026-10-01T17:01:02.123456+08:00');
  assert.equal(f.csv.rows[0].可空值,null);
  assert.ok(f.csv.bytes.toString('utf8').startsWith('\ufeff'));
  assert.match(f.csv.bytes.toString('utf8'),/第二行 ""引号""/);
});

test('business database parser preserves every independently specified XLSX and CSV value',async()=>{
  const f=businessFileFixtures();
  for(const file of [f.xlsx,f.csv,f.decimal]){
    const parsed=await parseImportFile(file);
    assert.equal(parsed.rowCount,file.rows.length);
    assert.deepEqual(parsed.rows,file.rows);
    assert.deepEqual(parsed.columns.map(({name,type})=>({name,type})),file.columns);
    assert.equal(parsed.columns.length,file.columns.length);
  }
});
