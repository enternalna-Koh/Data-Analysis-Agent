import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import ExcelJS from 'exceljs';
import engine from '../graphic-analysis/dist/engine.cjs';
import { QuantService, handleQuantDownload } from '../graphic-analysis/service/quant-service.mjs';
import { needsQuantEngine } from '../graphic-analysis/service/quant-engine-client.mjs';
import { buildCompactSummary, buildNotebookTables } from '../graphic-analysis/file-adapter/quant/result-format.mjs';
const root = resolve(import.meta.dirname, '..');
const python = process.env.QUANT_PYTHON || join(root, 'quant-engine/.venv/bin/python');
const available = await access(python).then(() => true).catch(() => false);
const digest = b => createHash('sha256').update(b).digest('hex');
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: join(root, 'quant-engine') };
const token = 'integration-private-token';
const projectId = 'p_' + 'a'.repeat(24), other = 'p_' + 'b'.repeat(24);
const universe = { market: 'cn_a', pool: 'csi300', startDate: '2024-01-01', endDate: '2024-04-24' };
const launcher = [
'import datetime as dt,json,math,os,runpy,socket,sys,time',
'from pathlib import Path', 'import polars as pl', 'import uvicorn',
'from quant_engine.app import create_app,register_mode_handler',
'from quant_engine.lake.store import LakeStore',
'folder=Path(sys.argv[1]);os.environ["QUANT_LAKE_DIR"]=str(folder/"lake")',
 'tables=runpy.run_path("quant-engine/tests/test_ac2_pit_lake.py")["_tables"]()',
'LakeStore().upsert_many(tables)', 'pl.DataFrame(tables["cn_equity_daily"]).write_csv(folder/"cn.csv")',
'dates=[(dt.date(2024,1,1)+dt.timedelta(days=i)).isoformat() for i in range(100)]',
'pl.DataFrame(dict(date=dates,ETF_A=[100+i*.2+math.sin(i*.2) for i in range(100)],ETF_B=[100+i*.1+math.cos(i*.15) for i in range(100)],ETF_C=[100+i*.05+math.sin(i*.08) for i in range(100)])).write_csv(folder/"portfolio.csv")',
'if len(sys.argv)>2:', '    def slow(req,ds,cancel,progress):', '        while True:', '            cancel.check_cancelled();time.sleep(.01)',
'    register_mode_handler("backtest",slow)',
'app=create_app(token="integration-private-token",max_workers=2,execution_mode="auto")',
'sock=socket.socket();sock.bind(("127.0.0.1",0));sock.listen(128)',
'print(json.dumps(dict(port=sock.getsockname()[1])),flush=True)',
'uvicorn.Server(uvicorn.Config(app,log_level="error",access_log=False)).run(sockets=[sock])',
].join('\n');
async function start(t, slow = false) {
  const dir = await mkdtemp(join(tmpdir(), 'quant-real-http-'));
  const child = spawn(python, ['-u', '-c', launcher, dir, ...(slow ? ['slow'] : [])], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([once(child, 'exit').catch(() => {}), delay(3000).then(() => child.kill('SIGKILL'))]); await rm(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 250 && !stdout.includes('\n'); i++) { assert.equal(child.exitCode, null, stderr); await delay(20); }
  assert.ok(stdout.includes('\n'), stderr);
  const origin = 'http://127.0.0.1:' + JSON.parse(stdout.split('\n')[0]).port;
  for (let i = 0; i < 100; i++) { if (await fetch(origin + '/health').then(r => r.ok).catch(() => false)) return { dir, origin }; await delay(20); }
  assert.fail('real Python HTTP server failed: ' + stderr);
}
function service(t, options = {}) {
  const files = new Map();
  const shared = {
    async uploadFile(workspaceId, filename, bytes) { const fileId = 'file_' + randomUUID().replaceAll('-', ''); const file = { fileId, id: fileId, workspaceId, filename, sha256: digest(bytes), sizeBytes: bytes.length, version: 1 }; files.set(fileId, { file, bytes }); return file; },
    async readFile(id, fileId) { const item = files.get(fileId); if (!item || item.file.workspaceId !== id) throw Object.assign(new Error('missing'), { status: 404 }); return item; },
  };
  const quant = new QuantService({ shared, analysis: { read: async id => assert.ok([projectId, other].includes(id)) }, ...options });
  t.after(() => quant.dispose());
  return { quant, files, upload: async (name, bytes) => (await shared.uploadFile(projectId, name, bytes)).fileId };
}
test('Sprint 2: V2 routing and unavailable engine never silently use V1', async t => {
  const f = service(t, { engineUrl: '', engineToken: '' });
  assert.equal(needsQuantEngine({ mode: 'factor', fileId: 'x' }), false);
  for (const args of [{ universe }, { mode: 'cn_portfolio_backtest' }, { factor: { combineMethod: 'ridge' } }, { factor: { dslExpressions: [] } }, { factor: { neutralizeFactors: ['size'] } }, { factor: { orthogonalize: 'none' } }, { factor: { rebalanceMode: 'daily' } }, { portfolio: { methods: ['hrp'] } }, { portfolio: { riskFreeMode: 'fixed' } }]) assert.ok(needsQuantEngine(args));
  await assert.rejects(f.quant.call('quant.profile', { projectId, universe }), { code: 'QUANT_ENGINE_UNAVAILABLE', status: 503 });
});
test('Sprint 2: real Python jobs, format 2/SHA pandas/GW and three secure Excel downloads', { skip: !available }, async t => {
  const server = await start(t);
  const f = service(t, { engineUrl: server.origin, engineToken: token, timeoutMs: 30000, pollMs: 15 });
  assert.equal((await fetch(server.origin + '/v2/quant/lake/status')).status, 401);
  const cnId = await f.upload('cn.csv', await readFile(join(server.dir, 'cn.csv')));
  const pfId = await f.upload('portfolio.csv', await readFile(join(server.dir, 'portfolio.csv')));
  const trendId = await f.upload('single.csv', await readFile(join(root, 'tests/fixtures/quant/single-ohlcv-trend.csv')));
  const v1 = await f.quant.call('quant.analyze', { projectId, fileId: trendId, mode: 'backtest', backtest: { runSensitivity: false } });
  assert.equal(JSON.parse(f.files.get(v1.file.fileId).bytes).format, 2);
  const profile = await f.quant.call('quant.profile', { projectId, fileId: pfId, matrixValueKind: 'price' });
  assert.equal(profile.source.sha256, f.files.get(pfId).file.sha256);
  const cases = [
    { projectId, universe, mode: 'factor', factor: { factorColumns: ['roe_ttm'], combineMethod: 'equal', quantiles: 3, forwardHorizon: 1 } },
    { projectId, fileId: cnId, mode: 'cn_portfolio_backtest', cnPortfolioBacktest: { scoreColumn: 'score', topK: 2, capitalTiers: [1e6, 1e7, 1e8], minListDays: 0, walkForwardSplits: 2, runSensitivity: false } },
    { projectId, fileId: pfId, matrixValueKind: 'price', mode: 'portfolio', portfolio: { methods: ['equal_weight', 'hrp'], lookbackWindow: 20, bootstrapSamples: 10, executionTiming: 'close_to_close' } },
  ];
  const helper = /\x60\x60\x60python\n([\s\S]+?)\n\x60\x60\x60/.exec(await readFile(join(root, 'briefer-integration/dsh-adapter/skills/quant-research/SKILL.md'), 'utf8'))[1];
  const downloads = [];
  for (const args of cases) {
    let analyzed; try { analyzed = await f.quant.call('quant.analyze', args); } catch (error) { console.error('failed quant mode', args.mode, error); throw error; }
    const artifact = f.files.get(analyzed.file.fileId).bytes, data = JSON.parse(artifact);
    assert.equal(data.format, 2); assert.equal(digest(artifact), analyzed.file.sha256);
    assert.equal(data.tables.red_team_audit[0].status, 'pending_review');
    assert.ok(data.tables[analyzed.notebook.primaryTable].length);
    await writeFile(join(server.dir, analyzed.file.filename), artifact);
    const rows = JSON.parse(execFileSync(python, ['-c', helper + '\nx=load_quant_table(' + JSON.stringify(analyzed.file.filename) + ',' + JSON.stringify(analyzed.file.sha256) + ',' + JSON.stringify(analyzed.notebook.primaryTable) + ')\nprint(x.to_json(orient="records"))'], { cwd: server.dir, env, encoding: 'utf8' }));
    assert.equal(rows.length, data.tables[analyzed.notebook.primaryTable].length);
    const fields = Object.keys(rows[0]).map(key => ({ fid: key, name: key, semanticType: rows.some(r => typeof r[key] === 'number') ? 'quantitative' : 'nominal', analyticType: rows.some(r => typeof r[key] === 'number') ? 'measure' : 'dimension' }));
    const hint = analyzed.notebook.chart;
    const spec = { name: hint.name, mark: hint.mark, x: { field: 'fid:' + fields.find(f => f.name === hint.x).fid }, y: { field: 'fid:' + fields.find(f => f.name === hint.y).fid } };
    const entry = engine.createChart(spec, fields, 'quant-sprint2');
    const chart = entry.chart;
    assert.ok((await engine.chartData(rows, chart, { limit: 10000, offset: 0 })).rows.length);
    assert.throws(() => execFileSync(python, ['-c', helper + '\nload_quant_table(' + JSON.stringify(analyzed.file.filename) + ',' + JSON.stringify('0'.repeat(64)) + ',' + JSON.stringify(analyzed.notebook.primaryTable) + ')'], { cwd: server.dir, env, stdio: 'pipe' }));
    const exported = await f.quant.call('quant.export', args);
    const { bytes } = await f.quant.download(projectId, exported.file.fileId, exported.file.sha256);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(bytes);
    for (const name of ['风格暴露与归因', '资金容量压力测试', '多重检验与DSR审计', '危机情景与Bootstrap']) assert.ok(wb.getWorksheet(name));
    const path = join(server.dir, args.mode + '.xlsx'); await writeFile(path, bytes);
    assert.equal(Number(execFileSync(python, ['-c', 'from openpyxl import load_workbook\nimport sys\nw=load_workbook(sys.argv[1],read_only=True,data_only=True)\nprint(len(w.sheetnames))\nw.close()', path], { env, encoding: 'utf8' })), wb.worksheets.length);
    downloads.push(exported);
  }
  const http = createServer(async (req, res) => { try { await handleQuantDownload(f.quant, req, res, new URL(req.url, 'http://local')); } catch (e) { res.writeHead(e.status ?? 500); res.end(e.code); } });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  t.after(async () => { http.closeAllConnections(); await new Promise(r => http.close(r)); });
  const origin = 'http://127.0.0.1:' + http.address().port;
  for (const r of downloads) { assert.equal((await fetch(origin + r.file.downloadUrl)).status, 200); for (const url of [r.file.downloadUrl.replace(projectId, other), r.file.downloadUrl.replace(r.file.sha256, '0'.repeat(64)), r.file.downloadUrl.replace(r.file.fileId, 'file_' + 'f'.repeat(32))]) assert.ok([403,404].includes((await fetch(origin + url)).status)); }
  const bad = service(t, { engineUrl: server.origin, engineToken: 'wrong' });
  await assert.rejects(bad.quant.call('quant.profile', { projectId, universe }), { code: 'QUANT_ENGINE_UNAVAILABLE' });
  await assert.rejects(f.quant.call('quant.profile', { projectId, universe: { ...universe, pool: 'custom', symbols: ['missing'] } }), { code: 'QUANT_UNIVERSE_EMPTY' });
  t.diagnostic('Uvicorn auth/jobs, file/universe, 3 pandas/GW tables, 3 dual-reader XLSX, 9 download attacks');
});
test('Sprint 2: real HTTP cancellation, timeout and disposal cancel jobs and reclaim slots', { skip: !available }, async t => {
  const server = await start(t, true), f = service(t, { engineUrl: server.origin, engineToken: token, timeoutMs: 30000, pollMs: 10 });
  const fileId = await f.upload('single.csv', await readFile(join(root, 'tests/fixtures/quant/single-ohlcv-trend.csv'))), args = { projectId, fileId, mode: 'backtest' };
  const waitRunning = async () => { for (let i = 0; i < 300; i++) { if ((await fetch(server.origin + '/health').then(r => r.json())).queue.runningJobs) return; await delay(10); } assert.fail('job did not start'); };
  const waitIdle = async () => { for (let i = 0; i < 500; i++) { const queue = (await fetch(server.origin + '/health').then(r => r.json())).queue; if (queue.activeJobs === 0) return; await delay(10); } assert.fail('previous job did not release its executor slot'); };
  const controller = new AbortController(), rejected = assert.rejects(f.quant.call('quant.analyze', args, { signal: controller.signal }), { code: 'QUANT_CANCELLED', status: 409 });
  await waitRunning(); controller.abort(); await rejected; await waitIdle();
  f.quant.timeoutMs = 150; await assert.rejects(f.quant.call('quant.analyze', args), { code: 'QUANT_TIMEOUT', status: 504 }); await waitIdle();
  f.quant.timeoutMs = 30000;
  const disposed = assert.rejects(f.quant.call('quant.analyze', args), { code: 'QUANT_CANCELLED' });
  await waitRunning(); f.quant.dispose(); await disposed; await waitIdle();
  assert.equal((await fetch(server.origin + '/health')).status, 200);
  assert.equal((await fetch(server.origin + '/health').then(r => r.json())).queue.activeJobs, 0);
  assert.equal(f.quant.active, 0); assert.equal(f.quant.controllers.size, 0);
});

test('Sprint 2 regression (S2-03/S2-06/S2-07): V1 shrinkage fallback, load_quant_table text preservation, and compact summary', async t => {
  // S2-03: V1 portfolio with explicit shrinkage falls back cleanly to local Worker when engineUrl is unset.
  const local = service(t, { engineUrl: '', engineToken: '' });
  const pfBytes = await readFile(join(root, 'tests/fixtures/quant/multi-asset-returns.csv'));
  const pfId = await local.upload('multi-asset-returns.csv', pfBytes);
  const v1Args = { projectId, fileId: pfId, mode: 'portfolio', matrixValueKind: 'return', portfolio: { methods: ['equal_weight', 'min_variance'], lookbackWindow: 20, shrinkage: 'ledoit_wolf' } };
  assert.equal(needsQuantEngine(v1Args), false);
  const v1Res = await local.quant.call('quant.analyze', v1Args);
  assert.equal(v1Res.mode, 'portfolio');
  assert.ok(v1Res.portfolio.comparisonTable.length === 2);

  // S2-06 & S2-07: load_quant_table preserves V2 string columns and buildCompactSummary strips bulk arrays & aligns effectiveExecutionTiming.
  if (!available) return;
  const server = await start(t);
  const f = service(t, { engineUrl: server.origin, engineToken: token, timeoutMs: 30000, pollMs: 15 });
  const cnId = await f.upload('cn.csv', await readFile(join(server.dir, 'cn.csv')));
  const pfId2 = await f.upload('portfolio.csv', await readFile(join(server.dir, 'portfolio.csv')));
  const helper = /\x60\x60\x60python\n([\s\S]+?)\n\x60\x60\x60/.exec(await readFile(join(root, 'briefer-integration/dsh-adapter/skills/quant-research/SKILL.md'), 'utf8'))[1];

  const cnAnalyzed = await f.quant.call('quant.analyze', {
    projectId, fileId: cnId, mode: 'cn_portfolio_backtest',
    cnPortfolioBacktest: { scoreColumn: 'score', topK: 2, capitalTiers: [1e6, 1e7], minListDays: 0, walkForwardSplits: 2, runSensitivity: false },
  });
  assert.equal(cnAnalyzed.cnPortfolioBacktest.trades, undefined, 'compact summary must not duplicate raw trades');
  assert.equal(cnAnalyzed.cnPortfolioBacktest.navCurve, undefined, 'compact summary must not duplicate raw navCurve');
  assert.equal(cnAnalyzed.cnPortfolioBacktest.styleAttribution?.daily, undefined, 'compact summary must not duplicate daily attribution');
  assert.ok(cnAnalyzed.cnPortfolioBacktest.tradeCount > 0 && cnAnalyzed.cnPortfolioBacktest.navCurveLength > 0);

  const cnArtifact = f.files.get(cnAnalyzed.file.fileId).bytes;
  await writeFile(join(server.dir, cnAnalyzed.file.filename), cnArtifact);
  const loadedCn = JSON.parse(execFileSync(python, ['-c', helper + `
import json
out = {
  "trades": json.loads(load_quant_table(${JSON.stringify(cnAnalyzed.file.filename)}, ${JSON.stringify(cnAnalyzed.file.sha256)}, "cn_trades").head(1).to_json(orient="records")),
  "audit": json.loads(load_quant_table(${JSON.stringify(cnAnalyzed.file.filename)}, ${JSON.stringify(cnAnalyzed.file.sha256)}, "red_team_audit").to_json(orient="records")),
}
print(json.dumps(out, ensure_ascii=False))
`], { cwd: server.dir, env, encoding: 'utf8' }));
  assert.equal(typeof loadedCn.trades[0].symbol, 'string');
  assert.equal(typeof loadedCn.trades[0].side, 'string');
  assert.equal(typeof loadedCn.trades[0].status, 'string');
  assert.equal(loadedCn.audit[0].status, 'pending_review');
  assert.match(loadedCn.audit[0].reviewNotes, /红队审查|quant-critic/);

  const pfAnalyzed = await f.quant.call('quant.analyze', {
    projectId, fileId: pfId2, matrixValueKind: 'price', mode: 'portfolio',
    portfolio: { methods: ['equal_weight', 'hrp'], lookbackWindow: 20, bootstrapSamples: 10, executionTiming: 'close_to_close' },
  });
  assert.equal(pfAnalyzed.portfolio.effectiveExecutionTiming, 'close_to_close');
  assert.equal('executionAudit' in pfAnalyzed.portfolio, false);
});

test('Sprint 2 regression: daily style attribution is serialized once and summary stays compact', () => {
  const daily = Array.from({ length: 500 }, (_, index) => ({
    date: new Date(Date.UTC(2024, 0, index + 1)).toISOString().slice(0, 10),
    symbol: 'S' + String(index).padStart(5, '0'),
    attribution: index / 1000,
  }));
  const result = {
    format: 2,
    mode: 'cn_portfolio_backtest',
    profile: { samples: [{ date: '2024-01-01' }], rowCount: 500 },
    cnPortfolioBacktest: {
      primaryCapital: 1000000,
      navCurve: [],
      capacityTiers: [],
      trades: [],
      walkForward: { folds: [] },
      styleAttribution: { daily, dailyAttribution: daily, beta: 0.42, alpha: 0.015 },
    },
  };

  const tables = buildNotebookTables(result);
  assert.equal(tables.style_attribution.length, 500);
  assert.deepEqual(tables.style_attribution, daily);
  assert.deepEqual(tables.style_attribution_summary, [
    { key: 'beta', value: 0.42 },
    { key: 'alpha', value: 0.015 },
  ]);
  const serializedTables = JSON.stringify(tables);
  assert.equal(serializedTables.split(JSON.stringify(daily)).length - 1, 1, 'the 500-row array must occur only in style_attribution');

  const compact = buildCompactSummary(result);
  assert.deepEqual(compact.cnPortfolioBacktest.styleAttribution, { beta: 0.42, alpha: 0.015 });
  assert.equal(JSON.stringify(compact).includes(JSON.stringify(daily)), false, 'compact summary must omit daily attribution rows');
});

test('Sprint 2 regression: real SKILL.md pandas helper preserves leading-zero codes and converts numeric columns', { skip: !available }, async t => {
  const helper = /\x60\x60\x60python\n([\s\S]+?)\n\x60\x60\x60/.exec(await readFile(join(root, 'briefer-integration/dsh-adapter/skills/quant-research/SKILL.md'), 'utf8'))[1];
  const dir = await mkdtemp(join(tmpdir(), 'quant-skill-table-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifactPath = join(dir, 'tables.json');
  const artifact = Buffer.from(JSON.stringify({
    format: 2,
    tables: {
      regression: [
        { symbol: '000001', accountCode: '000001', numericText: '12.34', ratio: '0.12', count: 100, optionalLabel: 'first' },
        { symbol: 'AAPL', accountCode: '000002', numericText: '100', ratio: '0.2', count: 200, optionalLabel: 'second' },
        { symbol: '600519.SH', accountCode: '000003', numericText: '3', ratio: '0.3', count: 300, optionalLabel: 'third' },
        { symbol: null, accountCode: null, numericText: null, ratio: null, count: null },
      ],
    },
  }));
  await writeFile(artifactPath, artifact);
  const script = helper + '\nimport json, sys\n'
    + 'frame = load_quant_table(sys.argv[1], sys.argv[2], sys.argv[3])\n'
    + 'rows = frame.astype(object).where(pd.notna(frame), None).to_dict(orient="records")\n'
    + 'print(json.dumps({"rows": rows, "dtypes": {col: str(dtype) for col, dtype in frame.dtypes.items()}}, ensure_ascii=False, allow_nan=False))\n';
  const loaded = JSON.parse(execFileSync(python, ['-c', script, artifactPath, digest(artifact), 'regression'], { env, encoding: 'utf8' }));

  assert.deepEqual(loaded.rows.map(row => row.symbol), ['000001', 'AAPL', '600519.SH', null]);
  assert.deepEqual(loaded.rows.map(row => row.accountCode), ['000001', '000002', '000003', null]);
  assert.equal(loaded.dtypes.symbol, 'object');
  assert.equal(loaded.dtypes.accountCode, 'object');
  assert.equal(loaded.dtypes.numericText, 'float64');
  assert.equal(loaded.dtypes.ratio, 'float64', 'leading-zero guard must leave ordinary 0.x decimals numeric');
  assert.equal(loaded.dtypes.count, 'float64');
  assert.equal(loaded.dtypes.optionalLabel, 'object');
  assert.deepEqual(loaded.rows.map(row => row.numericText), [12.34, 100.0, 3.0, null]);
  assert.deepEqual(loaded.rows.map(row => row.ratio), [0.12, 0.2, 0.3, null]);
  assert.deepEqual(loaded.rows.map(row => row.count), [100.0, 200.0, 300.0, null]);
  assert.deepEqual(loaded.rows.map(row => row.optionalLabel), ['first', 'second', 'third', null]);
});
