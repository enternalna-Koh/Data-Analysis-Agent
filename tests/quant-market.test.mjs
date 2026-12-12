import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateUpload } from '../data-platform/files.mjs';
import { analyzeQuant, profileQuant } from '../graphic-analysis/file-adapter/quant/index.mjs';
import { normalizeQuantDataset } from '../graphic-analysis/file-adapter/quant/normalizer.mjs';

const root = resolve(import.meta.dirname, '..');

function makeSource(filename, csvText) {
  const bytes = Buffer.from(csvText, 'utf8');
  return {
    fileId: `file_${'b'.repeat(32)}`,
    filename,
    bytes,
    version: 1,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function buildOhlcvCsv({ openCol, closeCol, symbol = '000001', rows = 80, weekend = false }) {
  const header = `date,symbol,${openCol},high,low,${closeCol},volume`;
  const lines = [header];
  const dayMs = 86400000;
  let ts = Date.parse('2025-01-02T00:00:00Z');
  let price = 100.0;
  while (lines.length - 1 < rows) {
    const dt = new Date(ts);
    const dow = dt.getUTCDay();
    if (weekend || (dow !== 0 && dow !== 6)) {
      const i = lines.length;
      price = price * (1 + (i % 5 === 0 ? -0.012 : 0.008));
      const open = price * 0.996;
      const high = price * 1.012;
      const low = price * 0.991;
      lines.push(`${dt.toISOString().slice(0, 10)},${symbol},${open.toFixed(4)},${high.toFixed(4)},${low.toFixed(4)},${price.toFixed(4)},${1000000 + i * 1000}`);
    }
    ts += dayMs;
  }
  return lines.join('\n') + '\n';
}

function buildWidePriceCsv({ cols = ['AAPL', 'MSFT', 'NVDA'], rows = 100 }) {
  const lines = [`date,${cols.join(',')}`];
  const dayMs = 86400000;
  let ts = Date.parse('2025-01-02T00:00:00Z');
  const prices = cols.map((_, idx) => 100 + idx * 40);
  while (lines.length - 1 < rows) {
    const dt = new Date(ts);
    const dow = dt.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      const i = lines.length;
      for (let k = 0; k < prices.length; k++) {
        prices[k] = prices[k] * (1 + Math.sin((i + k * 2) * 0.35) * 0.012 + 0.0005);
      }
      lines.push(`${dt.toISOString().slice(0, 10)},${prices.map(p => p.toFixed(4)).join(',')}`);
    }
    ts += dayMs;
  }
  return lines.join('\n') + '\n';
}

test('Jupyter kernel image & codespaces config pin akshare, yfinance, ccxt and install quant_market.py', async () => {
  const reqs = await readFile(join(root, 'deploy/codespaces/kernel-requirements.txt'), 'utf8');
  assert.match(reqs, /^akshare==1\.20\.77$/m);
  assert.match(reqs, /^yfinance==1\.8\.0$/m);
  assert.match(reqs, /^ccxt==4\.5\.97$/m);

  const jupyterDockerfile = await readFile(join(root, 'deploy/codespaces/Jupyter.Dockerfile'), 'utf8');
  assert.match(jupyterDockerfile, /COPY quant_market\.py \/tmp\/quant_market\.py/);
  assert.match(jupyterDockerfile, /sysconfig\.get_paths\(\)\["purelib"\]/);
  assert.match(jupyterDockerfile, /\nUSER jupyteruser\r?\n/);

  const configure = await readFile(join(root, 'deploy/codespaces/configure.mjs'), 'utf8');
  assert.match(configure, /deploy\/codespaces\/quant_market\.py/);

  const skillMd = await readFile(join(root, 'briefer-integration/dsh-adapter/skills/quant-research/SKILL.md'), 'utf8');
  const firstPythonFence = /```python\n([\s\S]+?)\n```/.exec(skillMd)?.[1] ?? '';
  assert.match(firstPythonFence, /^def load_quant_table\(/m, 'load_quant_table must stay the first python fenced block for quant-workflow');
  assert.match(skillMd, /quant_market\.fetch_a_share/);
  assert.match(skillMd, /quant_market\.save_to_project/);
});

test('quant_market.py compiles cleanly and schemas align with quant schema-detector and backtest/portfolio engines', () => {
  const helperPath = join(root, 'deploy/codespaces/quant_market.py');
  execFileSync('python3', ['-m', 'py_compile', helperPath], { stdio: 'pipe' });

  const hfqSrc = makeSource('a_share_000001_hfq.csv', buildOhlcvCsv({ openCol: 'hfq_open', closeCol: 'hfq_close', symbol: '000001' }));
  const hfqNorm = normalizeQuantDataset(hfqSrc, {});
  assert.equal(hfqNorm.schema.mappedColumns.open, 'hfq_open');
  assert.equal(hfqNorm.schema.mappedColumns.close, 'hfq_close');
  assert.equal(hfqNorm.schema.priceIsAdjusted, true);
  assert.equal(hfqNorm.profile.detectedDatasetKind, 'multi_ohlcv_panel');
  const hfqBt = analyzeQuant({ current: hfqSrc }, { mode: 'backtest', backtest: { strategy: 'ma_cross', symbol: '000001' } });
  assert.equal(hfqBt.backtest.executionPriceMode, 'next_open');

  const qfqSrc = makeSource('a_share_600519_qfq.csv', buildOhlcvCsv({ openCol: 'qfq_open', closeCol: 'qfq_close', symbol: '600519' }));
  const qfqNorm = normalizeQuantDataset(qfqSrc, {});
  assert.equal(qfqNorm.schema.mappedColumns.open, 'qfq_open');
  assert.equal(qfqNorm.schema.mappedColumns.close, 'qfq_close');
  assert.equal(qfqNorm.schema.priceIsAdjusted, true);

  const usSrc = makeSource('us_aapl_adj.csv', buildOhlcvCsv({ openCol: 'adj_open', closeCol: 'adj_close', symbol: 'AAPL' }));
  const usNorm = normalizeQuantDataset(usSrc, {});
  assert.equal(usNorm.schema.mappedColumns.open, 'adj_open');
  assert.equal(usNorm.schema.mappedColumns.close, 'adj_close');
  assert.equal(usNorm.schema.priceIsAdjusted, true);

  const cryptoSrc = makeSource('crypto_btc.csv', buildOhlcvCsv({ openCol: 'open', closeCol: 'close', symbol: 'BTC/USDT', weekend: true }));
  const cryptoProfile = profileQuant(cryptoSrc, {});
  assert.equal(cryptoProfile.frequency.annualizationFactor, 365);
  const cryptoBt = analyzeQuant({ current: cryptoSrc }, { mode: 'backtest', backtest: { strategy: 'momentum', symbol: 'BTC/USDT' } });
  assert.equal(cryptoBt.backtest.executionPriceMode, 'next_open');

  const wideSrc = makeSource('multi_asset.csv', buildWidePriceCsv({}));
  const wideProfile = profileQuant(wideSrc, { matrixValueKind: 'price' });
  assert.equal(wideProfile.detectedDatasetKind, 'returns_matrix');
  assert.equal(wideProfile.matrixValueKind, 'price_converted_to_return');
  const port = analyzeQuant({ current: wideSrc }, { mode: 'portfolio', matrixValueKind: 'price' });
  assert.ok(Array.isArray(port.portfolio?.comparisonTable) && port.portfolio.comparisonTable.length >= 2);
});

test('quant_market.py requires an explicit project and validates the upload receipt before replacing local data', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'quant-market-py-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const wsSingle = `p_${'1'.repeat(24)}`;
  const wsSecond = `p_${'2'.repeat(24)}`;
  const uploads = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const m = /^\/api\/data\/v1\/workspaces\/([^/]+)\/files$/.exec(url.pathname);
    if (req.method === 'POST' && m) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const encodedName = req.headers['x-file-name'];
      const filename = req.headers['x-file-name-encoding'] === 'uri'
        ? decodeURIComponent(String(encodedName))
        : String(encodedName);
      const meta = validateUpload(filename, raw);
      const fileId = `file_${randomUUID().replaceAll('-', '')}`;
      uploads.push({ workspaceId: decodeURIComponent(m[1]), filename: meta.filename, sha256: meta.sha256, bytes: raw.length, raw });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: {
          id: fileId,
          fileId,
          workspaceId: filename === 'existing.csv' ? wsSecond : decodeURIComponent(m[1]),
          filename: meta.filename,
          version: 1,
          sha256: meta.sha256,
          sizeBytes: raw.length,
          idempotent: false,
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const pyDriver = `
import os, sys, types, pathlib, importlib.util

# Provide lightweight pandas shim only if pandas is absent on host python3
try:
    import pandas as pd
except ImportError:
    pd = types.ModuleType("pandas")
    class FakeDataFrame:
        def __init__(self, data=None, columns=None):
            if isinstance(data, dict):
                self.columns = list(data.keys())
                n = len(next(iter(data.values()), []))
                self._rows = [{k: data[k][i] for k in self.columns} for i in range(n)]
            else:
                self._rows = list(data or [])
                self.columns = list(columns or [])
        def __len__(self):
            return len(self._rows)
        def to_csv(self, path, index=False, encoding="utf-8"):
            lines = [",".join(self.columns)]
            for r in self._rows:
                lines.append(",".join(str(r.get(c, "")) for c in self.columns))
            pathlib.Path(path).write_text("\\n".join(lines) + "\\n", encoding=encoding)
    pd.DataFrame = FakeDataFrame
    pd.Series = object
    sys.modules["pandas"] = pd

spec = importlib.util.spec_from_file_location("quant_market", sys.argv[1])
qm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qm)

# 1. Symbol normalization & exchange prefix mapping
assert qm.normalize_a_share_symbol("000001") == "000001"
assert qm.normalize_a_share_symbol("600519.SH") == "600519"
assert qm.normalize_a_share_symbol("sz000858") == "000858"
assert qm.normalize_a_share_symbol("bj430047") == "430047"
assert qm.format_a_share_prefixed_symbol("000001") == "sz000001"
assert qm.format_a_share_prefixed_symbol("600519") == "sh600519"
assert qm.format_a_share_prefixed_symbol("300750") == "sz300750"
assert qm.format_a_share_prefixed_symbol("688981") == "sh688981"
assert qm.format_a_share_prefixed_symbol("430047") == "bj430047"
assert qm.format_a_share_prefixed_symbol("920001") == "bj920001"
assert qm.format_a_share_prefixed_symbol("600519.SH") == "sh600519"
for bad in ("AAPL", "900001", "sh000001.SZ", "000001.SH", "sz600519", "sh900901"):
    try:
        qm.format_a_share_prefixed_symbol(bad)
        raise AssertionError(f"{bad} should be rejected")
    except ValueError:
        pass

try:
    qm.fetch_a_share("000001", provider="unknown")
    raise AssertionError("unknown provider should be rejected")
except ValueError:
    pass

try:
    qm.fetch_a_share("000001", period="weekly", provider="tx")
    raise AssertionError("provider='tx' with period='weekly' should be rejected")
except ValueError:
    pass

# 2. Explicit project and Chinese URI-encoded filename upload
df = pd.DataFrame({
    "date": ["2025-01-02", "2025-01-03"],
    "symbol": ["000001", "000001"],
    "hfq_open": [10.0, 10.2],
    "high": [10.4, 10.6],
    "low": [9.9, 10.1],
    "hfq_close": [10.2, 10.5],
    "volume": [1000, 1200],
})
res1 = qm.save_to_project(df, "平安银行_后复权.csv", workspace_id=sys.argv[4], local_dir=sys.argv[2], api_url=sys.argv[3])
assert res1["uploaded"] is True
assert res1["workspaceId"] == sys.argv[4]
assert res1["filename"] == "平安银行_后复权.csv"
assert res1["rows"] == 2

# 3. A shared directory never proves project ownership.
mirror_dir = pathlib.Path(sys.argv[2]) / "with_mirror"
mirror_dir.mkdir(parents=True, exist_ok=True)
(mirror_dir / f"dsh_project_{sys.argv[5][2:]}_{'0'*16}_{'a'*64}.csv").write_text("x\\n1\\n", encoding="utf-8")
target = mirror_dir / 'existing.csv'
target.write_text('original')
for wid, error in [(None, ValueError), ('invalid', ValueError), (sys.argv[4], RuntimeError)]:
    try:
        qm.save_to_project(df, target.name, workspace_id=wid, local_dir=mirror_dir, api_url=sys.argv[3])
        raise AssertionError('missing project or wrong receipt should be rejected')
    except error:
        assert target.read_text() == 'original'
assert qm.save_to_project(df, 'local.csv', upload=False, local_dir=mirror_dir)['uploaded'] is False

# 4. Path traversal & >12MB size guard rejected
try:
    qm.save_to_project(df, "../escape.csv", local_dir=sys.argv[2], upload=False)
    raise AssertionError("traversal should be rejected")
except ValueError:
    pass

big_df = pd.DataFrame({"col": ["x" * 1024] * 13000})
try:
    qm.save_to_project(big_df, "too_big.csv", workspace_id=sys.argv[4], local_dir=sys.argv[2], api_url=sys.argv[3])
    raise AssertionError(">12MB CSV should be rejected")
except ValueError as exc:
    assert "12 MB" in str(exc)

print("PY_CONTRACT_OK")
`;

  const { stdout: out } = await execFileAsync('python3', ['-c', pyDriver, join(root, 'deploy/codespaces/quant_market.py'), workDir, baseUrl, wsSingle, wsSecond], {
    encoding: 'utf8',
  });
  assert.match(out, /PY_CONTRACT_OK/);
  assert.equal(uploads.length, 2);
  assert.ok(uploads.every(upload => upload.workspaceId === wsSingle));
  assert.equal(uploads[0].workspaceId, wsSingle);
  assert.equal(uploads[0].filename, '平安银行_后复权.csv');

});

test('real pandas: bounded closed bars, pagination, fallback and CSV provenance', async t => {
  const python = process.env.QUANT_PYTHON || 'python3';
  const available = execFileSync(python, ['-c', 'import importlib.util; print(bool(importlib.util.find_spec("pandas")))'], {encoding:'utf8'});
  if (available.trim() !== 'True') return t.skip('Set QUANT_PYTHON to a Python environment with pandas');
  const driver = String.raw`
import sys, json, types, datetime, tempfile, pathlib
import pandas as pd
import quant_market as qm
from unittest import TestCase
from unittest.mock import Mock

check = TestCase()
day = 86400000
calls = []
class Exchange:
    def __init__(self, opts): pass
    def fetch_ohlcv(self, symbol, timeframe, since, limit):
        calls.append((since, limit))
        # A provider may cap, overlap, reverse, or return more than requested.
        return [[since + i * day, 10, 12, 9, 11, 300] for i in range(99, -2, -1)]
sys.modules['ccxt'] = types.SimpleNamespace(okx=Exchange)
bars = qm.fetch_crypto(limit=365)
assert len(bars) == 365 and len(calls) == 4
assert bars.date.iloc[-1] == str(datetime.datetime.now(datetime.timezone.utc).date() - datetime.timedelta(days=1))
wide = qm.fetch_multi_asset_prices(['BTC/USDT','ETH/USDT'], source='ccxt', start_date='2025-01-01', end_date='2025-01-03', limit=8)
assert wide.date.tolist() == ['2025-01-01', '2025-01-02', '2025-01-03']
with tempfile.TemporaryDirectory() as tmp:
    receipt = qm.save_to_project(wide, 'wide.csv', local_dir=tmp, upload=False)
    print(pathlib.Path(receipt['localPath']).read_text())
    assert '__market_source' not in wide.columns
Exchange.fetch_ohlcv = lambda *a, **kw: []
with check.assertRaises(ValueError): qm.fetch_crypto(limit=2)
Exchange.fetch_ohlcv = lambda *a, **kw: [[kw['since']+day,1,1,1,1,1]]
with check.assertRaises(ValueError): qm.fetch_crypto(limit=3)
with check.assertRaises(ValueError): qm.fetch_crypto(timeframe='1h')
with check.assertRaises(ValueError): qm.fetch_us_stock('AAPL', interval='5m')

raw = pd.DataFrame({'date':pd.date_range('2025-01-01', periods=5), 'open':10, 'high':12, 'low':9, 'close':11, 'volume':300})
ak = types.SimpleNamespace(stock_zh_a_hist_tx=Mock(return_value=pd.DataFrame()),
                           stock_zh_a_hist_sina=Mock(return_value=raw.drop(columns='open')),
                           stock_zh_a_hist_em=Mock(return_value=raw))
sys.modules['akshare'] = ak
result = qm.fetch_a_share('000001.SZ', '2025-01-02', '2025-01-03')
assert result.attrs['provider'] == 'em' and result.date.tolist() == ['2025-01-02','2025-01-03']
with check.assertRaises(ValueError): qm.fetch_a_share('000001', provider='tx')
history = Mock(return_value=raw.set_index('date').tz_localize('America/New_York'))
sys.modules['yfinance'] = types.SimpleNamespace(Ticker=lambda s: types.SimpleNamespace(history=history))
us = qm.fetch_us_stock('AAPL', '2025-01-02', '2025-01-03')
assert history.call_args.kwargs['end'] == '2025-01-04' and us.date.tolist() == result.date.tolist()
`;
  const { stdout } = await execFileAsync(python, ['-B', '-c', driver], { cwd: join(root,'deploy/codespaces') });
  assert.match(stdout, /__market_source/);
  assert.match(stdout, /okx/);
  const profile = profileQuant(makeSource('bars.csv', stdout.trim()), {matrixValueKind:'price'});
  assert.deepEqual(profile.symbols, ['BTC/USDT', 'ETH/USDT']);
});
