import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ExcelJS from 'exceljs';
import { exportQuantWorkbook } from '../graphic-analysis/file-adapter/quant/workbook-export.mjs';

const root = resolve(import.meta.dirname, '..');
const python = process.env.QUANT_PYTHON || join(root, 'quant-engine/.venv/bin/python');
const pythonAvailable = await access(python).then(() => true).catch(() => false);
const auditNames = ['风格暴露与归因', '资金容量压力测试', '多重检验与DSR审计', '危机情景与Bootstrap', '红队审查记录'];
const pyEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: join(root, 'quant-engine') };

const generateResults = String.raw`
import datetime as dt
import json
import math
import polars as pl
from quant_engine.engines.factor_v2 import run_factor_v2
from quant_engine.engines.cn_backtest_v2 import run_cn_portfolio_backtest
from quant_engine.engines.portfolio_v2 import run_portfolio_v2

dates = [(dt.date(2024, 1, 1) + dt.timedelta(days=i)).isoformat() for i in range(72)]
rows = []
for t, date in enumerate(dates):
    for s in range(8):
        close = 20 + s * 2 + t * (s + 1) * 0.01 + 0.3 * math.sin(t * .2 + s)
        opening = close * (1 - .002 * math.cos(t + s))
        rows.append(dict(date=date, symbol='S' + str(s), open=opening, high=close*1.02, low=close*.98,
            close=close, adj_factor=1.0, adj_open=opening, adj_close=close, pre_close=close,
            limit_up=close*1.10, limit_down=close*.90, volume=1e7, amount=2e8,
            is_suspended=False, is_st=False, list_days=500, float_mv=1e9*(s+1),
            industry_sw1='I'+str(s%2), adv_20=2e8, bp=.2+s*.1,
            alpha=math.sin(t*.1+s)+s*.15, quality=math.cos(t*.14+s*.3)))
panel=pl.DataFrame(rows)
factor = run_factor_v2(panel, config=dict(factorColumns=['alpha','quality'], quantiles=3,
    forwardHorizon=3, neutralizeFactors=['size'], orthogonalize='symmetric', combineMethod='equal'))
cn = run_cn_portfolio_backtest(panel, config=dict(factorColumns=['alpha'], topK=2,
    minListDays=0, capitalTiers=[1e6,1e7,1e8], walkForwardSplits=2, runSensitivity=False))
wide = pl.DataFrame(dict(date=dates, ETF_A=[100+i*.2+math.sin(i*.2) for i in range(72)],
    ETF_B=[100+i*.1+math.cos(i*.15) for i in range(72)], ETF_C=[100+i*.05+math.sin(i*.08) for i in range(72)]))
portfolio=run_portfolio_v2(wide, config=dict(methods=['equal_weight','hrp'], lookbackWindow=20,
    executionTiming='close_to_close', bootstrapSamples=20,
    customStressScenarios=[dict(name='synthetic_crisis',startDate=dates[25],endDate=dates[50])]),
    matrix_value_kind='price')
profile=dict(source=dict(kind='universe',sha256='f'*64,lakeFingerprint='e'*64,
    universe=dict(market='cn_equity',pool='csi300',startDate=dates[0],endDate=dates[-1]),
    rateUnits=dict(us_rf_3m='decimal',dgs3mo='percent')),dateRange=dict(start=dates[0],end=dates[-1],uniqueDates=72),
    symbolCount=8,frequency=dict(effectiveFrequency='daily',annualizationFactor=252,frequencySource='explicit'),
    dataAudit=dict(duplicateKeys=0,zeroVolumeRows=0),rowAudit=dict(totalRows=576,validRows=576),
    mappedColumns=dict(open='open',close='close'),detectedDatasetKind='multi_ohlcv_panel')
print(json.dumps([
    dict(format=2,mode='cn_portfolio_backtest',profile=profile,cnPortfolioBacktest=cn),
    dict(format=2,mode='factor',profile=profile,factor=factor),
    dict(format=2,mode='portfolio',profile=profile,portfolio=portfolio),
],allow_nan=False))
`;

test('Sprint 2: three real Python V2 workbooks preserve audits and read with exceljs and openpyxl', { skip: !pythonAvailable && 'Set QUANT_PYTHON to the Python 3.12 quant environment.' }, async t => {
  const results = JSON.parse(execFileSync(python, ['-c', generateResults], { cwd: root, env: pyEnv, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }));
  const directory = await mkdtemp(join(tmpdir(), 'quant-sprint2-workbooks-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checks = [];
  for (const result of results) {
    const bytes = await exportQuantWorkbook(result);
    assert.ok(bytes.length > 4000);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes);
    assert.ok(workbook.worksheets.every(sheet => sheet.views[0]?.state === 'frozen' && sheet.autoFilter));
    for (const name of auditNames) assert.ok(workbook.getWorksheet(name), result.mode + ': missing ' + name);
    const summary = Object.fromEntries(workbook.worksheets[0].getSheetValues().slice(2).map(([, key, value]) => [key, value]));
    assert.equal(summary['数据湖 / sha256'], 'e'.repeat(64));
    assert.equal(summary['原文件 / sha256'], 'f'.repeat(64));
    assert.match(summary['合规与免责声明'], /不构成投资建议/);
    assert.ok(summary['V2 / 摩擦与约束']);
    if (result.cnPortfolioBacktest) {
      const sheet = workbook.getWorksheet('资金容量压力测试');
      const columns = sheet.getRow(1).values;
      const capitalColumn = columns.indexOf('资金规模');
      const cagrColumn = columns.indexOf('年化收益');
      assert.equal(sheet.rowCount, 4);
      assert.deepEqual([2, 3, 4].map(row => sheet.getCell(row, capitalColumn).value), [1e6, 1e7, 1e8]);
      assert.equal(sheet.getCell(2, cagrColumn).value, result.cnPortfolioBacktest.capacityTiers[0].cagr);
      const text = JSON.stringify(workbook.getWorksheet('风格暴露与归因').getSheetValues());
      assert.match(text, /carino_1999/);
      assert.match(text, /平均风格暴露/);
    }
    if (result.factor) {
      const sheet = workbook.getWorksheet('多重检验与DSR审计');
      const columns = sheet.getRow(1).values;
      assert.ok(columns.includes('Newey-West t 统计量'));
      assert.ok(columns.includes('BH-FDR q 值'));
      const dsrColumn = columns.indexOf('DSR');
      assert.ok(sheet.getSheetValues().some(row => row && typeof row[dsrColumn] === 'number'));
      assert.ok(workbook.getWorksheet('因子PIT合成审计'));
    }
    if (result.portfolio) {
      const text = JSON.stringify(workbook.getWorksheet('危机情景与Bootstrap').getSheetValues());
      assert.match(text, /synthetic_crisis/);
      assert.match(text, /Block Bootstrap/);
      assert.match(text, /20261215/);
    }
    const path = join(directory, result.mode + '.xlsx');
    await writeFile(path, bytes);
    checks.push({ path, sheets: workbook.worksheets.map(sheet => sheet.name), mode: result.mode });
  }
  const readBack = JSON.parse(execFileSync(python, ['-c', String.raw`
import json,sys
from openpyxl import load_workbook
results=[]
for check in json.load(sys.stdin):
    wb=load_workbook(check['path'],read_only=False,data_only=True)
    assert wb.sheetnames==check['sheets']
    assert all(ws.freeze_panes=='A2' and ws.auto_filter.ref for ws in wb)
    summary={r[0]:r[1] for r in wb.worksheets[0].iter_rows(min_row=2,values_only=True)}
    assert summary['数据湖 / sha256']=='e'*64
    assert '不构成投资建议' in summary['合规与免责声明']
    for ws in wb:
        assert all(c.data_type!='e' for row in ws for c in row)
    results.append(dict(mode=check['mode'],sheets=len(wb.sheetnames)))
    wb.close()
print(json.dumps(results))
`], { cwd: root, env: pyEnv, input: JSON.stringify(checks), encoding: 'utf8' }));
  assert.deepEqual(readBack.map(item => item.mode), ['cn_portfolio_backtest', 'factor', 'portfolio']);
});
