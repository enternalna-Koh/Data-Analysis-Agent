import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import ExcelJS from 'exceljs';
import engine from '../graphic-analysis/dist/engine.cjs';
import { AnalysisService } from '../graphic-analysis/service/analysis-service.mjs';
import { QuantService } from '../graphic-analysis/service/quant-service.mjs';
import { createHttpAdapter } from '../graphic-analysis/service/http.mjs';
import { createAnalysisTools } from '../graphic-analysis/dsh-adapter/tools.mjs';
import { FileStorage, validateUpload } from '../data-platform/files.mjs';
import { readProjectFile } from '../data-platform/service/file-content.mjs';
import { BrieferService } from '../briefer-integration/service/index.mjs';
import { SemanticRequests } from '../briefer-integration/service/semantic-requests.mjs';
import { createAnalysisStageIdentity } from '../briefer-integration/dsh-adapter/analysis-stage-identity.mjs';
import { createBrieferHttp } from '../briefer-integration/service/http.mjs';
import { createBrieferTools } from '../briefer-integration/dsh-adapter/tools.mjs';
import { readNotebookSkills, registerNotebookSkills } from '../briefer-integration/dsh-adapter/skills.mjs';
import { installNotebookSkillGuard } from '../briefer-integration/dsh-adapter/skill-guard.mjs';
import { roleTools } from '../dsh-web/profiles/web/local-plugins/analysis-agents/index.js';

const root = resolve(import.meta.dirname, '..');
const require = createRequire(new URL('../dsh-web/profiles/web/package.json', import.meta.url));
const load = name => import(pathToFileURL(require.resolve(name)).href);
const { Context } = await load('@deepseek-ai/cordis');
const { SkillRegistry, renderSkillContent } = await load('@deepseek-ai/dsh-skill');
const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
const { ToolRuntime, defineTool } = await load('@deepseek-ai/dsh-tools');
const { apply: installSkillTool } = await load('@deepseek-ai/dsh-tool-skill');

const defaultPy = join(root, '.runtime/semrush-qa/python/bin/python');
const python = process.env.QUANT_QA_PYTHON || (await access(defaultPy).then(() => defaultPy).catch(() => null));
const fixtureFile = name => readFile(join(root, 'tests/fixtures/quant', name));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const auth = { authorization: 'test-session' };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'quant-qa-'));
  const mirror = join(directory, 'notebook');
  const storage = new FileStorage(join(directory, 'catalog'));
  await mkdir(mirror);
  const analysis = new AnalysisService({ directory: join(directory, 'analysis'), engine });
  const project = await analysis.initialize(join(directory, 'source'));
  const other = await analysis.ensureProject(join(directory, 'other'));
  const catalog = new Map();
  const businessWrites = [];
  const shared = {
    async uploadFile(workspaceId, filename, bytes, mimeType) {
      const meta = validateUpload(filename, bytes);
      const id = `file_${randomUUID().replaceAll('-', '')}`;
      const file = { ...meta, id, workspaceId, sizeBytes: bytes.length, mimeType, version: 1, status: 'ready', storageKey: await storage.put(id, 1, bytes) };
      catalog.set(id, file);
      return { ...file, fileId: id };
    },
    listFiles: async id => [...catalog.values()].filter(file => file.workspaceId === id),
    readFile: (id, fileId) => readProjectFile({
      file: async () => {
        const file = catalog.get(fileId);
        if (file?.workspaceId === id) return file;
        throw Object.assign(new Error('missing project file'), { status: 404 });
      },
    }, storage, id, fileId),
  };
  for (const name of ['ingestDataset', 'registerResult', 'createImportDatabase', 'importProjectFileToDatabase']) {
    shared[name] = () => {
      businessWrites.push(name);
      assert.fail(`unexpected business DB write during quant research: ${name}`);
    };
  }

  const workspaceId = randomUUID();
  const documentId = randomUUID();
  const producerBlockId = randomUUID();
  const chartBlockId = randomUUID();
  const outputId = randomUUID();
  const ownerId = randomUUID();
  const childId = randomUUID();
  const header = { id: ownerId, cwd: project.workspace, agentPreset: 'data-analyst' };
  const sessionOwner = async (_project, id) => (id === childId ? ownerId : id);
  const analysisStageIdentity = createAnalysisStageIdentity({
    sessions: new Map([[ownerId, { header }]]),
    sessionProjections: { stateOf: () => header.agentPreset },
  }, sessionOwner);

  let saved, executed, gw, revision = 'a'.repeat(64);
  const adapter = {
    async call(method, args) {
      assert.equal(args.projectId, project.id);
      if (method === 'native.context') return { workspaceId };
      assert.equal(args.documentId, documentId);
      if (method === 'read') return { documentId, revision, blocks: saved ? [{ ...saved, id: producerBlockId }] : [] };
      if (method === 'write') { saved = args; revision = 'b'.repeat(64); return { documentId, blockId: producerBlockId, revision }; }
      if (method === 'run') {
        if (args.blockId === chartBlockId) { assert.ok(gw && executed); return { runId: randomUUID() }; }
        assert.equal(args.blockId, producerBlockId);
        const matched = saved.source.match(/load_quant_table\("([^"/]+)", "([a-f0-9]{64})", "([^"]+)"\)/);
        assert.ok(matched, 'Python code must load pinned mirror path, sha256, and table_name');
        const bytes = await readFile(join(mirror, matched[1]));
        assert.equal(digest(bytes), matched[2]);
        const rows = python
          ? JSON.parse(execFileSync(python, ['-c', `${saved.source}\nprint(${saved.outputName}.to_json(orient='records', double_precision=12, force_ascii=False))`], { cwd: mirror, encoding: 'utf8' }))
          : JSON.parse(bytes).tables[matched[3]];
        const columns = Object.keys(rows[0]).map(key => ({ key, type: rows.some(row => typeof row[key] === 'number') ? 'number' : 'text' }));
        const summary = { name: saved.outputName, producerBlockId, outputId, rowCount: rows.length, columns, completeness: 'complete', stale: false, outputOwnershipHint: 'explicit-python' };
        executed = { summary, rows };
        return { runId: randomUUID() };
      }
      if (method === 'outputs.list') return { outputs: [executed.summary] };
      if (method === 'outputs.read') { assert.equal(args.outputId, outputId); return executed; }
      if (method === 'gw.write') { gw = args.gw; revision = 'd'.repeat(64); return { documentId, blockId: chartBlockId, revision }; }
      if (method === 'gw.binding') { assert.equal(args.blockId, chartBlockId); return { gw, output: executed.summary, revision, stale: false }; }
      assert.fail(`unexpected native notebook request: ${method}`);
    },
    async resource(projectId, path, { method, headers, body }) {
      assert.equal(projectId, project.id);
      const url = new URL(path, 'http://notebook.local');
      if (method === 'POST') { await writeFile(join(mirror, headers['x-file-name']), body, { flag: 'wx' }); return new Response(null, { status: 204 }); }
      if (url.pathname.endsWith('/file')) return new Response(await readFile(join(mirror, url.searchParams.get('path'))));
      return Response.json((await readdir(mirror)).map(name => ({ name })));
    },
  };

  const semanticRequests = new SemanticRequests(join(directory, 'semantic.json'));
  const briefer = new BrieferService({ adapter, analysis, shared, sessionOwner, analysisStageIdentity, semanticRequests, draftPath: join(directory, 'drafts.json') });
  const quant = new QuantService({ shared, analysis });
  const reject = req => (req.headers.authorization === auth.authorization ? null : 401);
  const notebookHttp = createBrieferHttp({ service: briefer, reject });
  const http = createHttpAdapter({ service: analysis, quant, reject });
  const server = createServer((req, res) => (req.url.startsWith('/api/briefer/') ? notebookHttp.handle(req, res) : http.api(req, res)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    quant.dispose(); notebookHttp.dispose(); http.dispose(); server.closeAllConnections();
    await new Promise(r => server.close(r));
    await rm(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (url, options = {}) => fetch(new URL(url, origin), { ...options, headers: { ...auth, ...options.headers } });
  async function upload(name, bytes) {
    const url = `/api/briefer/v1/native/${project.id}/v1/workspaces/${workspaceId}/files`;
    const res = await request(url, { method: 'POST', headers: { 'x-file-name': encodeURIComponent(name), 'x-file-name-encoding': 'uri', 'content-type': 'application/octet-stream' }, body: bytes });
    assert.equal(res.status, 204, await res.text());
    return [...catalog.values()].findLast(file => file.filename === name).id;
  }
  return { directory, mirror, project, other, analysis, shared, catalog, businessWrites, origin, request, upload, briefer, quant, documentId, output: () => executed, chart: () => gw, header, childId };
}

async function runtime(t, f) {
  const ctx = new Context();
  new SystemPrompt(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false });
  const tools = new ToolRuntime(ctx);
  new SkillRegistry(ctx);
  await registerNotebookSkills(ctx, { root });
  installSkillTool(ctx);
  t.after(installNotebookSkillGuard(ctx, { definitions: await readNotebookSkills(root), renderSkillContent }));
  const project = async () => f.project;
  for (const tool of [
    ...createAnalysisTools({ project, quant: f.quant, reportOrigin: () => f.origin }, root, { defineTool, HarnessError: Error }),
    ...createBrieferTools({ service: f.briefer, project, defaultWorkspace: root, defineTool }),
  ]) tools.register(tool);
  const agent = (header = {}) => ({ ctx, session: { header: { cwd: root, agentPreset: 'data-analyst', ...header }, seq: 0, surface: { nodes: [] } } });
  const execute = (agent, name, args = {}) => tools.execute({ agent, name, arguments: args, callId: randomUUID(), signal: new AbortController().signal });
  const call = async (...args) => { const result = await execute(...args); assert.equal(result.isError, false, result.error?.message); return result.value; };
  return { agent, execute, call };
}

async function checkExportWorkbook(f, exported, expectedSheetNames) {
  const res = await f.request(exported.file.downloadUrl);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="quant-report-[a-f0-9]{16}\.xlsx"$/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(digest(bytes), exported.file.sha256);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes);
  assert.deepEqual(wb.worksheets.map(s => s.name), expectedSheetNames);
  assert.ok(wb.worksheets.every(s => s.views[0]?.state === 'frozen' && s.autoFilter));
  const summary = Object.fromEntries(wb.worksheets[0].getSheetValues().slice(2).map(([, k, v]) => [k, v]));
  assert.equal(summary['原文件 / sha256'], exported.profile.source.sha256);
  assert.match(summary['合规与免责声明'], /不构成投资建议/);
  assert.equal(summary['宽表单位'], exported.profile.matrixValueKind ?? '不适用');
  if (exported.backtest) {
    const [, columns, ...rows] = wb.getWorksheet('04_交易流水与净值序列').getSheetValues();
    const feeColumn = columns.indexOf('基准档单期费率');
    assert.ok(feeColumn > 0);
    const fees = rows.map(row => row[feeColumn]).filter(Number.isFinite);
    const base = exported.backtest.frictionTiers.base_friction;
    assert.equal(fees.length, base.tradeCount);
    assert.ok(Math.abs(fees.reduce((sum, fee) => sum + fee, 0) - base.totalFeeSum) < 1e-12);
    assert.equal(base.tradeFeeReconciledDiff, 0);
  }

  if (python) {
    const tmpXlsx = join(f.directory, `check-${randomUUID()}.xlsx`);
    await writeFile(tmpXlsx, bytes);
    const pyOut = execFileSync(python, ['-c', `
from openpyxl import load_workbook
wb = load_workbook(${JSON.stringify(tmpXlsx)}, read_only=True, data_only=True)
print(len(wb.worksheets))
wb.close()
`], { encoding: 'utf8' }).trim();
    assert.equal(Number(pyOut), expectedSheetNames.length, 'openpyxl must read exact sheet count cleanly');
  }
}

test('AC-5 & AC-6: role/skill guards, fixed-file Notebook handoff + GW query, secure Excel downloads, and 0 DB writes', async t => {
  const f = await fixture(t);
  const rt = await runtime(t, f);
  const main = rt.agent({ id: f.header.id });
  const child = rt.agent({ id: f.childId, origin: 'subagent', parentSession: f.header.id });
  const trendId = await f.upload('single-ohlcv-trend.csv', await fixtureFile('single-ohlcv-trend.csv'));
  const factorId = await f.upload('factor-panel-multi.csv', await fixtureFile('factor-panel-multi.csv'));
  const portfolioId = await f.upload('multi-asset-returns.csv', await fixtureFile('multi-asset-returns.csv'));

  // 1. Skill prerequisite guard blocks before loading quant-research
  const deniedBeforeSkill = await rt.execute(main, 'analysis_quant_profile', { fileId: trendId });
  assert.equal(deniedBeforeSkill.isError, true);
  assert.match(deniedBeforeSkill.error.message, /NOTEBOOK_SKILL_REQUIRED.*quant-research/);

  for (const actor of [main, child]) await rt.call(actor, 'skill', { name: 'quant-research' });

  // 2. Role mask & QUANT_ROLE_FORBIDDEN prevent subagent from invoking quant tools
  for (const suffix of ['profile', 'analyze', 'export']) {
    const toolName = `analysis_quant_${suffix}`;
    assert.ok(roleTools.analyst.includes(toolName) && !roleTools.workflow.includes(toolName), `${toolName} belongs strictly to analyst`);
    const childDenied = await rt.execute(child, toolName, { fileId: trendId, ...(suffix === 'profile' ? {} : { mode: 'backtest' }) });
    assert.equal(childDenied.isError, true);
    assert.match(childDenied.error.message, /QUANT_ROLE_FORBIDDEN/);
  }

  // 3. Profile -> Analyze -> Fixed-file Notebook handoff -> Python pandas -> GW chart query (Portfolio mode)
  const pfSource = { fileId: portfolioId, matrixValueKind: 'return' };
  const pfProfile = await rt.call(main, 'analysis_quant_profile', pfSource);
  assert.equal(pfProfile.detectedDatasetKind, 'returns_matrix');
  assert.equal(pfProfile.matrixValueKind, 'return');
  const before = f.catalog.size;
  for (const op of ['analyze', 'export']) {
    const unconfirmed = await rt.execute(main, `analysis_quant_${op}`, { fileId: portfolioId, mode: 'portfolio' });
    assert.equal(unconfirmed.isError, true);
    assert.match(unconfirmed.error.message, /QUANT_MATRIX_VALUE_KIND_REQUIRED/);
  }
  assert.equal(f.catalog.size, before, 'unconfirmed matrix units must not produce any files');
  const pfAnalysis = await rt.call(main, 'analysis_quant_analyze', { ...pfSource, mode: 'portfolio' });
  assert.equal(pfAnalysis.portfolio.tailRisk.tailCorrelationSpike, true);
  assert.equal(pfAnalysis.notebook.primaryTable, 'portfolio_comparison');

  await rt.call(main, 'skill', { name: 'notebook-workflow' });
  const listed = await rt.call(main, 'briefer_list_project_files');
  const ready = listed.files.find(item => item.fileId === pfAnalysis.file.fileId);
  assert.deepEqual([ready.ready, ready.version, ready.sha256], [true, pfAnalysis.file.version, pfAnalysis.file.sha256]);

  // Extract Python helper directly from quant-research SKILL.md and execute as Notebook specialist
  const skillMd = await readFile(join(root, 'briefer-integration/dsh-adapter/skills/quant-research/SKILL.md'), 'utf8');
  const pyHelper = /```python\n([\s\S]+?)\n```/.exec(skillMd)?.[1];
  assert.ok(pyHelper, 'quant-research SKILL.md must provide load_quant_table Python helper');

  for (const s of ['notebook-workflow', 'notebook-presentation', 'notebook-execution']) await rt.call(child, 'skill', { name: s });
  const docBase = { documentId: f.documentId, operationId: randomUUID(), expectedRevision: 'a'.repeat(64) };
  const pyArgs = {
    ...docBase,
    language: 'python',
    outputName: pfAnalysis.notebook.outputName,
    autoRun: false,
    source: `${pyHelper}\n${pfAnalysis.notebook.outputName} = load_quant_table(${JSON.stringify(ready.notebookPath)}, ${JSON.stringify(ready.sha256)}, ${JSON.stringify(pfAnalysis.notebook.primaryTable)})`,
    presentation: { role: 'preparation', purpose: '读取固定的量化研究产物' },
  };
  // Real stage guard must block specialist write BEFORE main Agent binds the file!
  assert.match((await rt.execute(child, 'briefer_write_block', pyArgs)).error.message, /语义交接|来源交接/);

  const binding = await rt.call(main, 'briefer_prepare_file_analysis', {
    documentId: f.documentId, fileId: ready.fileId, fileVersion: ready.version, sha256: ready.sha256, operationId: randomUUID(),
  });
  assert.deepEqual([binding.mode, binding.notebookPath, binding.sha256], ['project-file', ready.notebookPath, ready.sha256]);

  const writeRes = await rt.call(child, 'briefer_write_block', pyArgs);
  await rt.call(child, 'briefer_run_block', { ...docBase, operationId: randomUUID(), expectedRevision: writeRes.revision, blockId: writeRes.blockId, scope: 'block' });
  assert.equal(f.output().rows.length, 4, 'pandas/JSON loaded all 4 portfolio methods');

  const gwWrite = await rt.call(child, 'briefer_write_gw_block', {
    ...docBase,
    operationId: randomUUID(),
    expectedRevision: writeRes.revision,
    afterBlockId: writeRes.blockId,
    input: { binding: 'upstream', producerBlockId: writeRes.blockId, outputName: pfAnalysis.notebook.outputName },
    chart: pfAnalysis.notebook.chart,
    autoRun: true,
    presentation: { role: 'result', purpose: '对比多资产 OOS 风险与收益', question: '四种配置方案的 OOS 风险收益表现如何？' },
  });
  assert.ok(gwWrite.runId);
  const chart = engine.readHistory(f.chart().spec.histories[0]);
  assert.deepEqual(chart.config.geoms, ['point']);
  const { rows, summary: output } = f.output();
  const points = await engine.chartData(rows, chart, { limit: 200, offset: 0 });
  const gwRpc = await f.request('/api/briefer/v1/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'gw.query', args: { documentId: f.documentId, projectId: f.project.id, blockId: gwWrite.blockId, outputId: output.outputId, query: { ...points.query, limit: 200 } } }),
  });
  assert.equal(gwRpc.status, 200);
  assert.deepEqual((await gwRpc.json()).value.rows, points.rows);
  assert.equal(points.rows.length, 4, 'Graphic Walker chart query returned all 4 portfolio points');
  t.diagnostic(`${python ? 'Python pandas' : 'saved JSON'} → Notebook: ${rows.length} rows; GW: ${points.rows.length} points`);

  // 4. Verify all 4 Excel export modes (backtest, factor, portfolio, full) + security boundaries
  const btExp = await rt.call(main, 'analysis_quant_export', { fileId: trendId, mode: 'backtest' });
  await checkExportWorkbook(f, btExp, ['01_执行摘要与防泄漏审计', '02_策略绩效与压力测试', '03_样本内外与WalkForward', '04_交易流水与净值序列']);

  const facExp = await rt.call(main, 'analysis_quant_export', { fileId: factorId, mode: 'factor' });
  await checkExportWorkbook(f, facExp, ['01_执行摘要与防泄漏审计', '02_因子体检总表', '03_分层回测与滚动IC', '04_因子相关性与合成权重']);

  const pfExp = await rt.call(main, 'analysis_quant_export', { ...pfSource, mode: 'portfolio' });
  await checkExportWorkbook(f, pfExp, ['01_执行摘要与防泄漏审计', '02_组合配置方案对比', '03_权重与风险贡献拆解', '04_尾部相关性与压力测试']);

  const fullExp = await rt.call(main, 'analysis_quant_export', {
    fileId: factorId, mode: 'full', portfolio: { assetColumns: ['SYM01', 'SYM02', 'SYM03', 'SYM04', 'SYM05'] },
  });
  await checkExportWorkbook(f, fullExp, [
    '01_执行摘要与防泄漏审计',
    '02_策略绩效与压力测试', '03_样本内外与WalkForward', '04_交易流水与净值序列',
    '05_因子体检总表', '06_分层回测与滚动IC', '07_因子相关性与合成权重',
    '08_组合配置方案对比', '09_权重与风险贡献拆解', '10_尾部相关性与压力测试',
  ]);

  // 5. Auth, cross-project scope, tampered sha256, non-HTTP RPC, and tampered disk bytes rejections
  const unauthRes = await fetch(new URL(btExp.file.downloadUrl, f.origin));
  assert.equal(unauthRes.status, 401);

  const valid = new URL(btExp.file.downloadUrl, f.origin);
  for (const badUrl of [
    valid.href.replace(f.project.id, f.other.id),
    valid.href.replace(btExp.file.fileId, 'invalid'),
    valid.href.replace(btExp.file.sha256, '0'.repeat(64)),
  ]) {
    const res = await f.request(badUrl);
    assert.equal(res.status, 404);
    assert.ok(!(await res.text()).includes(f.directory), 'error response must never leak host path');
  }

  const rpcDenied = await f.request('/api/analysis/v1/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'quant.export', args: { fileId: trendId, mode: 'backtest', projectId: f.project.id } }),
  });
  assert.equal(rpcDenied.status, 404, 'only authenticated download route is exposed over HTTP');

  assert.deepEqual(f.businessWrites, [], 'quant research must execute 0 business database writes');
});

test('AC-5: Worker processes 20,000-row market panel in <10s without blocking concurrent HTTP API', async t => {
  const f = await fixture(t);
  // Build 20,000 rows: 20 symbols x 1,000 trading days
  const lines = ['date,symbol,sector,open,close,volume,f_sig'];
  let dayMs = Date.parse('2020-01-01T00:00:00Z');
  const dates = [];
  while (dates.length < 1000) {
    const d = new Date(dayMs);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.push(d.toISOString().slice(0, 10));
    dayMs += 86400000;
  }
  const prices = new Array(20).fill(100);
  for (let i = 0; i < dates.length; i++) {
    for (let s = 0; s < 20; s++) {
      const sig = Math.sin((i + s) * 0.13);
      const r = 0.0005 + 0.002 * Math.sin((i - 1 + s) * 0.13) + 0.005 * Math.cos(i * 0.27 + s);
      const open = prices[s];
      prices[s] = Math.max(5, prices[s] * (1 + r));
      lines.push(`${dates[i]},S${String(s + 1).padStart(2, '0')},SEC${s % 3},${open.toFixed(4)},${prices[s].toFixed(4)},100000,${sig.toFixed(5)}`);
    }
  }
  assert.equal(lines.length - 1, 20000);
  const bigId = await f.upload('panel-20k.csv', Buffer.from(lines.join('\n') + '\n', 'utf8'));

  const start = performance.now();
  const pending = f.quant.call('quant.analyze', { projectId: f.project.id, fileId: bigId, mode: 'factor', factor: { factorColumns: ['f_sig'], quantiles: 5 } });
  // Concurrently hit the same-process authenticated RPC endpoint while Worker is busy
  const ping = await f.request('/api/analysis/v1/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'capabilities', args: {} }),
  });
  assert.equal(ping.status, 200, 'same-process analysis HTTP endpoint must stay responsive while Worker runs');
  const result = await pending;
  const elapsedMs = performance.now() - start;

  assert.equal(result.profile.rowAudit.validRows, 20000);
  assert.ok(elapsedMs < 10000, `20,000-row quant Worker took ${elapsedMs.toFixed(1)} ms (limit 10,000 ms)`);
  console.log(`Quant 20,000-row Worker benchmark: ${elapsedMs.toFixed(1)} ms`);
});
