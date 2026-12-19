import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import ExcelJS from 'exceljs';
import engine from '../graphic-analysis/dist/engine.cjs';
import { AnalysisService } from '../graphic-analysis/service/analysis-service.mjs';
import { QuantService } from '../graphic-analysis/service/quant-service.mjs';
import { createAnalysisTools } from '../graphic-analysis/dsh-adapter/tools.mjs';
import { buildRedTeamAuditRows } from '../graphic-analysis/file-adapter/quant/result-format.mjs';
import { readNotebookSkills, registerNotebookSkills } from '../briefer-integration/dsh-adapter/skills.mjs';
import { installNotebookSkillGuard } from '../briefer-integration/dsh-adapter/skill-guard.mjs';
import * as analysisAgentsPlugin from '../dsh-web/profiles/web/local-plugins/analysis-agents/index.js';

const { roleTools } = analysisAgentsPlugin;

const root = resolve(import.meta.dirname, '..');
const python = process.env.QUANT_PYTHON || join(root, 'quant-engine/.venv/bin/python');
const pythonAvailable = await access(python).then(() => true).catch(() => false);
const pyEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: join(root, 'quant-engine') };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

const require = createRequire(new URL('../dsh-web/profiles/web/package.json', import.meta.url));
const yaml = require('js-yaml');
const load = name => import(pathToFileURL(require.resolve(name)).href);
const { Context } = await load('@deepseek-ai/cordis');
const { createScope, scopeOf } = await load('@deepseek-ai/dsh-scope');
const { SessionStore } = await load('@deepseek-ai/dsh-session');
const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection');
const { agentPresetProjectionDefinition } = await load('@deepseek-ai/dsh-agent-preset-registry');
const { SkillRegistry, renderSkillContent } = await load('@deepseek-ai/dsh-skill');
const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
const { ToolRuntime, defineTool } = await load('@deepseek-ai/dsh-tools');
const { apply: installSkillTool } = await load('@deepseek-ai/dsh-tool-skill');
const { SubagentRuntime } = await load('@deepseek-ai/dsh-subagent');
const spawnProviderPlugin = await load('@deepseek-ai/dsh-subagent-spawn-in-process');
const subagentToolPlugin = await load('@deepseek-ai/dsh-tool-subagent');

const TOKEN = 'sprint3-integration-token';

const launcherScript = String.raw`
import datetime as dt
import json
import math
import os
import socket
import sys
from pathlib import Path
import uvicorn
from quant_engine.app import create_app

folder = Path(sys.argv[1])
lake_root = folder / "lake"
os.environ["QUANT_LAKE_ROOT"] = str(lake_root)
os.environ["QUANT_LAKE_DIR"] = str(lake_root)


def _trading_dates(start: dt.date, count: int) -> list[str]:
    out = []
    cur = start
    while len(out) < count:
        if cur.weekday() < 5:
            out.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


# 80 historical trading days (2024-01-02 .. 2024-04-22) + 5 post-close paper days
ALL_DATES = _trading_dates(dt.date(2024, 1, 2), 85)
HIST_END = ALL_DATES[79]
PAPER_DATES = ALL_DATES[80:85]
SYMBOLS = [f"{600001 + i:06d}.SH" for i in range(10)]


def _build_full_cn_tables() -> dict[str, list[dict]]:
    daily, members, financial = [], [], []
    for idx, sym in enumerate(SYMBOLS):
        members.append({
            "index_code": "000300.SH",
            "symbol": sym,
            "in_date": "2020-01-01",
            "out_date": None,
        })
        financial.append({
            "symbol": sym,
            "report_period": "2023-09-30",
            "ann_date": "2023-10-30",
            "roe_ttm": 0.08 + idx * 0.02,
            "ep_ttm": 0.03 + idx * 0.005,
            "bp": 0.25 + idx * 0.04,
        })

    # Pre-generate symbol paths
    # - good_alpha: strong steady monotonic cross-sectional alpha -> passes all 5 critic rules
    # - bad_alpha: noisy & concentrated on 2 extreme days while losing otherwise -> triggers red-team veto
    for idx, sym in enumerate(SYMBOLS):
        prev_close = 10.0 + idx * 1.5
        for t, d in enumerate(ALL_DATES):
            if t < 80:
                # Steady daily return linked strictly to previous day's good_alpha (idx order)
                base_drift = 0.0048 if idx >= 6 else (-0.0028 if idx <= 3 else 0.0005)
                wiggle = 0.0004 * math.sin((t + 1) * 0.37 + idx * 1.1)
                ret = base_drift + wiggle
                open_p = round(prev_close * (1.0 + 0.0002 * math.cos(t + idx)), 6)
                close_p = round(prev_close * (1.0 + ret), 6)
                limit_up = round(prev_close * 1.10, 6)
                limit_down = round(prev_close * 0.90, 6)
                high_p = max(open_p, close_p) * 1.005
                low_p = min(open_p, close_p) * 0.995
                good_alpha = float(idx + 1) + 0.05 * math.sin(t * 0.13 + idx)
                # Bad factor: alternates violently, fails t-stat & DSR
                bad_alpha = math.sin((t + 1) * 1.9 + idx * 2.3) * (1.0 if t % 2 == 0 else -1.0)
            else:
                p_day = t - 80  # 0..4
                limit_up = round(prev_close * 1.10, 6)
                limit_down = round(prev_close * 0.90, 6)
                # Default gentle positive drift
                open_p = round(prev_close * 1.002, 6)
                close_p = round(prev_close * 1.005, 6)
                good_alpha = float(idx + 1)
                bad_alpha = 0.0
                if p_day == 0:
                    # Day 1: Normal buy at T+1 open for top symbols (600009.SH, 600010.SH)
                    pass
                elif p_day == 1:
                    # Day 2: End-of-day signal flips away from 600010.SH -> target sells 600010.SH on Day 3
                    if sym == "600010.SH":
                        good_alpha = -10.0
                    elif sym == "600008.SH":
                        good_alpha = 20.0
                elif p_day == 2:
                    # Day 3: 600010.SH hits one-line limit down -> MUST lock sell (0 filled)!
                    if sym == "600010.SH":
                        open_p = limit_down
                        close_p = limit_down
                        good_alpha = -10.0
                    elif sym == "600008.SH":
                        good_alpha = 20.0
                elif p_day == 3:
                    # Day 4: 600010.SH opens tradable above limit_down -> MUST fill locked sell at T+1 open!
                    if sym == "600010.SH":
                        open_p = round(prev_close * 0.96, 6)
                        close_p = round(prev_close * 0.95, 6)
                        good_alpha = -10.0
                    elif sym == "600008.SH":
                        good_alpha = 20.0
                elif p_day == 4:
                    # Day 5: Normal settle
                    if sym == "600010.SH":
                        good_alpha = -10.0
                    elif sym == "600008.SH":
                        good_alpha = 20.0
                high_p = max(open_p, close_p)
                low_p = min(open_p, close_p)

            daily.append({
                "date": d,
                "symbol": sym,
                "open": open_p,
                "high": high_p,
                "low": low_p,
                "close": close_p,
                "adj_factor": 1.0,
                "pre_close": prev_close,
                "limit_up": limit_up,
                "limit_down": limit_down,
                "is_suspended": False,
                "is_st": False,
                "list_days": 500,
                "float_mv": float((idx + 1) * 1e9),
                "industry_sw1": "Tech" if idx % 2 == 0 else "Bank",
                "adv_20": 2e8,
                "volume": 1e7,
                "good_alpha": good_alpha,
                "bad_alpha": bad_alpha,
            })
            prev_close = close_p
    return {"cn_equity_daily": daily, "cn_index_members": members, "cn_financial_pit": financial}


FULL_TABLES = _build_full_cn_tables()


def cn_fetcher(req):
    start_s = req.startDate
    end_s = req.endDate
    daily = [r for r in FULL_TABLES["cn_equity_daily"] if start_s <= r["date"] <= end_s]
    return {
        "cn_equity_daily": daily,
        "cn_index_members": FULL_TABLES["cn_index_members"],
        "cn_financial_pit": FULL_TABLES["cn_financial_pit"],
    }


app = create_app(
    token="sprint3-integration-token",
    max_workers=2,
    execution_mode="auto",
    lake_fetchers={"cn_a": cn_fetcher},
)
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
sock.listen(128)
port = sock.getsockname()[1]
print(json.dumps({"port": port, "histStart": ALL_DATES[0], "histEnd": HIST_END, "paperDates": PAPER_DATES}), flush=True)
uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False)).run(sockets=[sock])
`;

async function startRealEngine(t) {
  const dir = await mkdtemp(join(tmpdir(), 'quant-sprint3-http-'));
  const child = spawn(python, ['-u', '-c', launcherScript, dir], { cwd: root, env: pyEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit').catch(() => {}), delay(3000).then(() => child.kill('SIGKILL'))]);
    await rm(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 300 && !stdout.includes('\n'); i++) {
    assert.equal(child.exitCode, null, stderr);
    await delay(20);
  }
  assert.ok(stdout.includes('\n'), `engine failed to print startup metadata: ${stderr}`);
  const meta = JSON.parse(stdout.split('\n')[0]);
  const origin = `http://127.0.0.1:${meta.port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${origin}/health`).then(r => r.ok).catch(() => false)) {
      return { dir, origin, ...meta };
    }
    await delay(20);
  }
  assert.fail(`real Python HTTP server failed health check: ${stderr}`);
}

async function createTestHarness(t, { engineUrl = '', engineToken = '' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'quant-sprint3-node-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const analysis = new AnalysisService({ directory: join(dir, 'analysis'), engine });
  const project = await analysis.initialize(join(dir, 'workspace-a'));
  const otherProject = await analysis.ensureProject(join(dir, 'workspace-b'));

  const catalog = new Map();
  const businessWrites = [];
  const shared = {
    async uploadFile(workspaceId, filename, bytes, mimeType) {
      const fileId = `file_${randomUUID().replaceAll('-', '')}`;
      const file = { fileId, id: fileId, workspaceId, filename, sha256: digest(bytes), sizeBytes: bytes.length, mimeType, version: 1 };
      catalog.set(fileId, { file, bytes });
      return file;
    },
    async readFile(workspaceId, fileId) {
      const item = catalog.get(fileId);
      if (!item || item.file.workspaceId !== workspaceId) throw Object.assign(new Error('missing'), { status: 404 });
      return item;
    },
  };
  for (const forbiddenWrite of ['ingestDataset', 'registerResult', 'createImportDatabase', 'importProjectFileToDatabase']) {
    shared[forbiddenWrite] = () => {
      businessWrites.push(forbiddenWrite);
      assert.fail(`unexpected business DB write: ${forbiddenWrite}`);
    };
  }

  const quant = new QuantService({ shared, analysis, engineUrl, engineToken, timeoutMs: 45000, pollMs: 15 });
  t.after(() => quant.dispose());

  const ctx = new Context();
  new SystemPrompt(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false });
  const tools = new ToolRuntime(ctx);
  new SkillRegistry(ctx);
  await registerNotebookSkills(ctx, { root });
  installSkillTool(ctx);
  t.after(installNotebookSkillGuard(ctx, { definitions: await readNotebookSkills(root), renderSkillContent }));

  const projectResolver = async cwd => (cwd === otherProject.workspace ? otherProject : project);
  for (const tool of createAnalysisTools({ project: projectResolver, quant, reportOrigin: () => 'http://127.0.0.1:3081' }, project.workspace, { defineTool, HarnessError: Error })) {
    tools.register(tool);
  }

  const makeAgent = (header = {}) => ({
    ctx,
    session: {
      header: { id: randomUUID(), cwd: project.workspace, agentPreset: 'data-analyst', ...header },
      seq: 0,
      surface: { nodes: [] },
    },
  });
  const execute = (agent, name, args = {}) => tools.execute({
    agent,
    name,
    arguments: args,
    callId: randomUUID(),
    signal: new AbortController().signal,
  });
  const call = async (agent, name, args = {}) => {
    const res = await execute(agent, name, args);
    assert.equal(res.isError, false, `${name} failed unexpectedly: ${res.error?.message}`);
    return res.value;
  };
  const loadSkill = async agent => {
    await call(agent, 'skill', { name: 'quant-research' });
  };

  return { dir, project, otherProject, catalog, businessWrites, quant, makeAgent, execute, call, loadSkill };
}

test('Sprint 3 E2E: sync lake -> validate DSL -> analyze -> critic reject/approve -> 5-day paper ledger -> dual-reader V2 Excel -> 0 DB writes', { skip: !pythonAvailable && 'Set QUANT_PYTHON to Python 3.12 quant env.' }, async t => {
  const server = await startRealEngine(t);
  const h = await createTestHarness(t, { engineUrl: server.origin, engineToken: TOKEN });

  const analyst = h.makeAgent({ agentPreset: 'data-analyst' });
  const researcher = h.makeAgent({ agentPreset: 'quant-researcher' });
  const critic = h.makeAgent({ agentPreset: 'quant-critic' });
  const otherCritic = h.makeAgent({ agentPreset: 'quant-critic', cwd: h.otherProject.workspace });
  for (const actor of [analyst, researcher, critic, otherCritic]) await h.loadSkill(actor);

  // 1. Sync historical CN A-share lake window (80 trading days) & check lake status
  const syncRes = await h.call(researcher, 'analysis_quant_sync_universe', {
    market: 'cn_a',
    pool: 'csi300',
    startDate: server.histStart,
    endDate: server.histEnd,
    includeFinancialPit: true,
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.tables.cn_equity_daily.rows, 800);

  const lakeStatus = await h.call(critic, 'analysis_quant_lake_status', { market: 'cn_a' });
  assert.equal(lakeStatus.ok, true);
  assert.equal(lakeStatus.available, true);
  assert.equal(lakeStatus.tables.cn_equity_daily.rows, 800);

  // 2. Validate DSL: valid causal expression passes; negative lag rejected with QUANT_DSL_LOOKAHEAD
  const validDsl = await h.call(researcher, 'analysis_quant_validate_dsl', {
    expressions: [{ name: 'mom_5', expression: 'cs_rank(close / delay(close, 5) - 1)' }],
  });
  assert.equal(validDsl.valid, true);
  const badDsl = await h.execute(researcher, 'analysis_quant_validate_dsl', {
    expressions: [{ name: 'leak_f', expression: 'delay(close, -1)' }],
  });
  assert.equal(badDsl.isError, true);
  assert.match(badDsl.error.message, /QUANT_DSL_LOOKAHEAD/);

  const baseUniverse = {
    market: 'cn_a',
    pool: 'csi300',
    startDate: server.histStart,
    endDate: server.histEnd,
  };

  // 3. Bad strategy analysis -> automatically persisted in experiments.duckdb (trialsCount = 1)
  const badAnalysis = await h.call(researcher, 'analysis_quant_analyze', {
    universe: baseUniverse,
    mode: 'factor',
    hypothesis: 'Noise alternating alpha candidate expected to fail red-team veto',
    factor: {
      factorColumns: ['bad_alpha'],
      forwardHorizon: 1,
      quantiles: 3,
      combineMethod: 'equal',
    },
  });
  assert.ok(badAnalysis.experimentId, 'analysis must return registered experimentId');
  assert.equal(badAnalysis.trialsCount, 1);
  assert.equal(badAnalysis.redTeamReview.status, 'pending_review');
  const badArtifact = JSON.parse(h.catalog.get(badAnalysis.file.fileId).bytes);
  assert.equal(badArtifact.tables.red_team_audit[0].status, 'pending_review');
  assert.equal(badArtifact.tables.red_team_audit[0].experimentId, badAnalysis.experimentId);
  assert.notEqual(badArtifact.tables.red_team_audit[0].status, 'not_implemented');

  // 4. Red-team critic checks bad strategy:
  //    (a) Force-approving a rule-breaking experiment MUST be blocked by backend (QUANT_CRITIC_REJECTED)
  const forcedApprove = await h.execute(critic, 'analysis_quant_experiments', {
    action: 'record_review',
    experimentId: badAnalysis.experimentId,
    verdict: 'approved',
    reviewNotes: 'Attempting to rubber-stamp bad factor',
  });
  assert.equal(forcedApprove.isError, true);
  assert.match(forcedApprove.error.message, /QUANT_CRITIC_REJECTED/);

  //    (b) Properly reject bad strategy
  const rejected = await h.call(critic, 'analysis_quant_experiments', {
    action: 'record_review',
    experimentId: badAnalysis.experimentId,
    verdict: 'rejected',
    reviewNotes: 'Rejected due to insignificant Newey-West t-stat and low DSR',
    triggeredRules: ['statistical_multiple_testing'],
  });
  assert.equal(rejected.reviewStatus, 'rejected');
  assert.ok(rejected.triggeredRules.includes('statistical_multiple_testing'));

  //    (c) Promoting rejected strategy MUST fail with QUANT_CRITIC_REJECTED
  const promoteRejected = await h.execute(analyst, 'analysis_quant_paper', {
    action: 'promote',
    experimentId: badAnalysis.experimentId,
    initialCapital: 1_000_000,
  });
  assert.equal(promoteRejected.isError, true);
  assert.match(promoteRejected.error.message, /QUANT_CRITIC_REJECTED/);

  // 5. Cross-project isolation on experiments
  const crossGet = await h.execute(otherCritic, 'analysis_quant_experiments', {
    action: 'get',
    experimentId: badAnalysis.experimentId,
  });
  assert.equal(crossGet.isError, true);
  assert.match(crossGet.error.message, /QUANT_CRITIC_REJECTED/);

  // 6. Improved good strategy -> trialsCount strictly increments (1 -> 2), passes all 5 critic rules
  const goodArgs = {
    universe: baseUniverse,
    mode: 'cn_portfolio_backtest',
    hypothesis: 'Steady monotonic cross-sectional alpha with topK=2',
    cnPortfolioBacktest: {
      scoreColumn: 'good_alpha',
      topK: 2,
      rebalanceDays: 1,
      forwardHorizon: 1,
      minListDays: 0,
      capitalTiers: [1e6, 1e7, 1e8],
      walkForwardSplits: 2,
      embargoPeriods: 1,
      runSensitivity: false,
    },
  };
  const goodAnalysis = await h.call(researcher, 'analysis_quant_analyze', goodArgs);
  assert.ok(goodAnalysis.experimentId && goodAnalysis.experimentId !== badAnalysis.experimentId);
  assert.equal(goodAnalysis.trialsCount, 2, 'trialsCount must monotonically increment on new config');
  assert.deepEqual(goodAnalysis.criticPrecheck.triggeredRules, [], `expected 0 triggered rules for good strategy, got ${JSON.stringify(goodAnalysis.criticPrecheck)}`);

  //    Critic lists experiments & approves good strategy
  const listed = await h.call(critic, 'analysis_quant_experiments', { action: 'list', market: 'cn_a' });
  assert.equal(listed.count, 2);

  const approved = await h.call(critic, 'analysis_quant_experiments', {
    action: 'record_review',
    experimentId: goodAnalysis.experimentId,
    verdict: 'approved',
    reviewNotes: 'All 5 red-team gates verified passed: concentration, stats, capacity, drawdown, deduplication.',
  });
  assert.equal(approved.reviewStatus, 'approved');
  assert.equal(approved.reviewVerdict, 'approved');
  assert.ok(approved.reviewedAt);

  // 7. Export V2 Excel AFTER critic approval and verify `红队审查记录` via BOTH ExcelJS and openpyxl
  const exported = await h.call(analyst, 'analysis_quant_export', goodArgs);
  const { bytes: xlsxBytes } = await h.quant.download(h.project.id, exported.file.fileId, exported.file.sha256);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBytes);
  const redTeamSheet = wb.getWorksheet('红队审查记录');
  assert.ok(redTeamSheet, 'V2 Excel must contain 红队审查记录 sheet');
  const sheetDump = JSON.stringify(redTeamSheet.getSheetValues());
  assert.ok(sheetDump.includes(goodAnalysis.experimentId), 'Excel red-team sheet must contain real experimentId');
  assert.ok(sheetDump.includes('approved'), 'Excel red-team sheet must contain approved verdict');
  assert.ok(sheetDump.includes('All 5 red-team gates verified passed'), 'Excel red-team sheet must contain real reviewNotes');
  assert.ok(!sheetDump.includes('not_implemented'), 'Excel red-team sheet must never show Sprint 2 placeholder');

  const tmpXlsx = join(h.dir, 'sprint3-approved.xlsx');
  await writeFile(tmpXlsx, xlsxBytes);
  const pyCheck = JSON.parse(execFileSync(python, ['-c', String.raw`
import json, sys
from openpyxl import load_workbook
wb = load_workbook(sys.argv[1], read_only=False, data_only=True)
ws = wb['红队审查记录']
rows = [list(r) for r in ws.iter_rows(values_only=True)]
wb.close()
print(json.dumps({"sheets": wb.sheetnames, "rows": rows}, ensure_ascii=False))
`, tmpXlsx], { cwd: root, env: pyEnv, encoding: 'utf8' }));
  assert.ok(pyCheck.sheets.includes('红队审查记录'));
  const pyDump = JSON.stringify(pyCheck.rows);
  assert.ok(pyDump.includes(goodAnalysis.experimentId) && pyDump.includes('approved'));
  assert.ok(!pyDump.includes('not_implemented'));

  // 8. Promote approved experiment -> sync 5 post-close paper days -> run signals + 5 updates (with limit-down lock!) -> status -> pause
  const promoted = await h.call(analyst, 'analysis_quant_paper', {
    action: 'promote',
    experimentId: goodAnalysis.experimentId,
    initialCapital: 1_000_000,
  });
  assert.equal(promoted.status, 'active');
  assert.equal(promoted.liveTradingEnabled, false);
  const portfolioId = promoted.portfolioId;

  const initSignals = await h.call(analyst, 'analysis_quant_paper', {
    action: 'signals',
    portfolioId,
    asOfDate: server.histEnd,
  });
  assert.equal(initSignals.liveTradingEnabled, false);
  assert.ok('600010.SH' in initSignals.targetWeights, `expected 600010.SH in initial top-2 targets: ${JSON.stringify(initSignals.targetWeights)}`);

  // Sync the 5 new post-close trading days into the same LakeStore
  const syncPaper = await h.call(analyst, 'analysis_quant_sync_universe', {
    market: 'cn_a',
    pool: 'csi300',
    startDate: server.paperDates[0],
    endDate: server.paperDates[4],
    includeFinancialPit: false,
  });
  assert.equal(syncPaper.ok, true);

  const updates = [];
  for (const d of server.paperDates) {
    const upd = await h.call(analyst, 'analysis_quant_paper', {
      action: 'update',
      portfolioId,
      asOfDate: d,
    });
    assert.equal(upd.liveTradingEnabled, false);
    assert.ok(Math.abs(upd.reconciliationDiff) < 1e-6, `reconciliationDiff ${upd.reconciliationDiff} >= 1e-6 on ${d}`);
    assert.ok(upd.liveVsBacktestDrift, 'update must report liveVsBacktestDrift');
    assert.equal(typeof upd.alphaDecayAlert, 'boolean');
    assert.ok(upd.nextDaySignals, 'update must emit nextDaySignals');
    updates.push(upd);
  }

  // Day 3 (index 2): 600010.SH hit limit-down -> MUST lock sell!
  const day3Events = updates[2].dayEvents ?? updates[2].events ?? [];
  assert.ok(
    day3Events.some(e => e.symbol === '600010.SH' && e.eventType === 'SELL_LOCKED_LIMIT_DOWN'),
    `Day 3 must record SELL_LOCKED_LIMIT_DOWN for 600010.SH: ${JSON.stringify(day3Events)}`,
  );
  // Day 4 (index 3): 600010.SH opened tradable -> MUST fill sell at T+1 open with 5bps stamp duty!
  const day4Events = updates[3].dayEvents ?? updates[3].events ?? [];
  const sellFill = day4Events.find(e => e.symbol === '600010.SH' && e.eventType === 'SELL_FILLED');
  assert.ok(sellFill, `Day 4 must record SELL_FILLED for 600010.SH: ${JSON.stringify(day4Events)}`);
  assert.ok(Math.abs(sellFill.stampDuty - sellFill.notional * 0.0005) < 1e-6, 'A-share sell must charge exact 5bps stamp duty');

  const pfStatus = await h.call(critic, 'analysis_quant_paper', { action: 'status', portfolioId });
  assert.equal(pfStatus.navHistory.length, 5);
  assert.equal(pfStatus.liveTradingEnabled, false);
  assert.ok(pfStatus.liveVsBacktestDrift);

  const paused = await h.call(analyst, 'analysis_quant_paper', { action: 'pause', portfolioId });
  assert.equal(paused.status, 'paused');
  const afterPause = await h.execute(analyst, 'analysis_quant_paper', {
    action: 'update',
    portfolioId,
    asOfDate: '2024-05-09',
  });
  assert.equal(afterPause.isError, true);

  // 9. Verify P1-1 Node->Python cross-project job_status isolation + 404 for unknown jobId
  const submitResp = await fetch(`${server.origin}/v2/quant/jobs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'factor',
      projectId: h.project.id,
      hypothesis: 'P1-1 Node->Python cross-project job status isolation test',
      source: { kind: 'universe', universe: baseUniverse },
      factor: { factorColumns: ['bad_alpha'], forwardHorizon: 1, quantiles: 3, combineMethod: 'equal' },
    }),
  });
  assert.equal(submitResp.status, 202);
  const { jobId: scopedJobId } = await submitResp.json();
  const sameProjectStatus = await h.call(critic, 'analysis_quant_job_status', { jobId: scopedJobId });
  assert.equal(sameProjectStatus.jobId, scopedJobId);

  const crossProjectJobStatus = await h.execute(otherCritic, 'analysis_quant_job_status', { jobId: scopedJobId });
  assert.equal(crossProjectJobStatus.isError, true, 'Cross-project job_status MUST be denied');
  assert.match(crossProjectJobStatus.error.message, /QUANT_CRITIC_REJECTED/);
  assert.ok(!crossProjectJobStatus.error.message.includes(h.project.id), 'Cross-project error must not leak owner projectId');

  const missingJob = await h.execute(critic, 'analysis_quant_job_status', { jobId: 'qjob_nonexistent123' });
  assert.equal(missingJob.isError, true);
  assert.match(missingJob.error.message, /QUANT_JOB_NOT_FOUND/);

  // 10. Verify 0 business DB writes across entire Sprint 3 workflow
  assert.deepEqual(h.businessWrites, [], 'Sprint 3 workflow must perform 0 writes to data-db / briefer-db');
  t.diagnostic(`E2E passed: trialsCount 1->2, approved Excel dual-read OK, 5-day paper ledger with limit-down lock & 5bps stamp duty OK, 0 DB writes`);
});

test('Sprint 3 RBAC adversarial matrix, skill-guard 6 new tools, unavailable 503 honesty, and preset alignment', async t => {
  const h = await createTestHarness(t, { engineUrl: '', engineToken: '' });

  // 1. Verify quant-researcher & quant-critic presets align 1:1 with installed analysis-agents roleTools
  const researcherTools = JSON.parse(await readFile(join(root, 'integrations/agent-presets/quant-researcher/tools.json'), 'utf8'));
  const criticTools = JSON.parse(await readFile(join(root, 'integrations/agent-presets/quant-critic/tools.json'), 'utf8'));
  const criticPersona = await readFile(join(root, 'integrations/agent-presets/quant-critic/persona.md'), 'utf8');
  assert.deepEqual(roleTools['quant-researcher'], researcherTools);
  assert.deepEqual(roleTools['quant-critic'], criticTools);
  for (const ruleId of [
    'top5pct_return_concentration',
    'statistical_multiple_testing',
    'friction_and_liquidity_capacity',
    'tail_and_crisis_drawdown',
    'duplicate_return_correlation',
  ]) {
    assert.ok(criticPersona.includes(ruleId), `quant-critic persona must document ${ruleId}`);
  }
  // Critic tools.json must NOT contain write/analyze/export/sync tools
  for (const forbidden of ['analysis_quant_analyze', 'analysis_quant_export', 'analysis_quant_sync_universe']) {
    assert.ok(!criticTools.includes(forbidden), `quant-critic tools.json must exclude ${forbidden}`);
  }
  // Non-quant presets must NOT expose any analysis_quant_* tool
  const all9QuantTools = [
    'analysis_quant_profile',
    'analysis_quant_analyze',
    'analysis_quant_export',
    'analysis_quant_sync_universe',
    'analysis_quant_lake_status',
    'analysis_quant_validate_dsl',
    'analysis_quant_job_status',
    'analysis_quant_experiments',
    'analysis_quant_paper',
  ];
  for (const toolName of all9QuantTools) {
    assert.ok(roleTools.analyst.includes(toolName), `analyst must include ${toolName}`);
    for (const nonQuantRole of ['briefer', 'workflow', 'visualizer', 'semantic-modeler', 'semantic-analyst', 'semantic-reviewer', 'semantic-coordinator']) {
      assert.ok(!roleTools[nonQuantRole].includes(toolName), `${nonQuantRole} must not expose ${toolName}`);
    }
  }
  for (const delegateTool of ['quant_research', 'quant_critic']) {
    assert.ok(roleTools.analyst.includes(delegateTool), `analyst must expose ${delegateTool}`);
    for (const restricted of ['quant-researcher', 'quant-critic', 'briefer', 'workflow', 'visualizer', 'semantic-modeler', 'semantic-analyst', 'semantic-reviewer', 'semantic-coordinator']) {
      assert.ok(!roleTools[restricted].includes(delegateTool), `${restricted} must not expose ${delegateTool}`);
    }
  }

  // 2. Skill-guard blocks all 6 new tools BEFORE loading quant-research skill
  const freshAnalyst = h.makeAgent({ agentPreset: 'data-analyst' });
  const newToolSamples = [
    ['analysis_quant_sync_universe', { market: 'cn_a', pool: 'csi300', startDate: '2024-01-01', endDate: '2024-02-01' }],
    ['analysis_quant_lake_status', {}],
    ['analysis_quant_validate_dsl', { expressions: [{ name: 'f1', expression: 'cs_rank(close)' }] }],
    ['analysis_quant_job_status', { jobId: 'qjob_123' }],
    ['analysis_quant_experiments', { action: 'list' }],
    ['analysis_quant_paper', { action: 'status', portfolioId: 'pf_1' }],
  ];
  for (const [toolName, args] of newToolSamples) {
    const blocked = await h.execute(freshAnalyst, toolName, args);
    assert.equal(blocked.isError, true, `${toolName} must be blocked before skill load`);
    assert.match(blocked.error.message, /NOTEBOOK_SKILL_REQUIRED.*quant-research/);
  }

  // After loading skill, with engineUrl unset, all 6 new tools MUST honestly return 503 QUANT_ENGINE_UNAVAILABLE (no silent fallback)
  await h.loadSkill(freshAnalyst);
  for (const [toolName, args] of newToolSamples) {
    const unavail = await h.execute(freshAnalyst, toolName, args);
    assert.equal(unavail.isError, true);
    assert.match(unavail.error.message, /QUANT_ENGINE_UNAVAILABLE/);
  }

  // 3. Full 3-tier RBAC adversarial matrix
  const mainAnalyst = freshAnalyst;
  const researcher = h.makeAgent({ agentPreset: 'quant-researcher' });
  const critic = h.makeAgent({ agentPreset: 'quant-critic' });
  const forbiddenActors = [
    ['briefer-analyst', h.makeAgent({ agentPreset: 'briefer-analyst' })],
    ['notebook-workflow', h.makeAgent({ agentPreset: 'notebook-workflow' })],
    ['gw-visualizer', h.makeAgent({ agentPreset: 'gw-visualizer' })],
    ['semantic-modeler', h.makeAgent({ agentPreset: 'semantic-modeler' })],
    ['semantic-reviewer', h.makeAgent({ agentPreset: 'semantic-reviewer' })],
    ['subagent-data-analyst', h.makeAgent({ agentPreset: 'data-analyst', origin: 'subagent', parentSession: 'parent-1' })],
    ['child-parentSession', h.makeAgent({ agentPreset: 'data-analyst', parentSession: 'parent-1' })],
    ['unknown-preset', h.makeAgent({ agentPreset: 'standard' })],
  ];
  for (const actor of [researcher, critic, ...forbiddenActors.map(([, a]) => a)]) {
    await h.loadSkill(actor);
  }

  const assertForbidden = async (actor, label, toolName, args) => {
    const res = await h.execute(actor, toolName, args);
    assert.equal(res.isError, true, `${label} must be denied ${toolName}`);
    assert.match(res.error.message, /QUANT_ROLE_FORBIDDEN/, `${label} -> ${toolName} expected QUANT_ROLE_FORBIDDEN, got ${res.error?.message}`);
  };
  const assertAllowedPastRbac = async (actor, label, toolName, args) => {
    const res = await h.execute(actor, toolName, args);
    // engineUrl is unset -> reaching QUANT_ENGINE_UNAVAILABLE proves RBAC & schema validation passed
    assert.equal(res.isError, true);
    assert.doesNotMatch(res.error.message, /QUANT_ROLE_FORBIDDEN/, `${label} should pass RBAC for ${toolName}, got ${res.error?.message}`);
    assert.match(res.error.message, /QUANT_ENGINE_UNAVAILABLE/);
  };

  // (a) data-analyst (main) cannot call experiments(record_review)
  await assertForbidden(mainAnalyst, 'data-analyst', 'analysis_quant_experiments', {
    action: 'record_review',
    experimentId: 'exp_1',
    verdict: 'approved',
    reviewNotes: 'Main agent attempting self-approval',
  });
  await assertAllowedPastRbac(mainAnalyst, 'data-analyst', 'analysis_quant_paper', { action: 'promote', experimentId: 'exp_1' });

  // (b) quant-researcher forbidden: record_review + paper(promote|update|pause)
  await assertForbidden(researcher, 'quant-researcher', 'analysis_quant_experiments', {
    action: 'record_review',
    experimentId: 'exp_1',
    verdict: 'approved',
    reviewNotes: 'Researcher attempting self-approval',
  });
  for (const paperArgs of [
    { action: 'promote', experimentId: 'exp_1' },
    { action: 'update', portfolioId: 'pf_1', asOfDate: '2024-05-01' },
    { action: 'pause', portfolioId: 'pf_1' },
  ]) {
    await assertForbidden(researcher, `quant-researcher:${paperArgs.action}`, 'analysis_quant_paper', paperArgs);
  }
  await assertAllowedPastRbac(researcher, 'quant-researcher', 'analysis_quant_experiments', { action: 'list' });
  await assertAllowedPastRbac(researcher, 'quant-researcher', 'analysis_quant_paper', { action: 'status', portfolioId: 'pf_1' });
  await assertAllowedPastRbac(researcher, 'quant-researcher', 'analysis_quant_paper', { action: 'signals', portfolioId: 'pf_1' });

  // (c) quant-critic forbidden: analyze, export, sync_universe, paper(promote|update|pause)
  const fileId = `file_${'1'.repeat(32)}`;
  await assertForbidden(critic, 'quant-critic', 'analysis_quant_analyze', { fileId, mode: 'backtest' });
  await assertForbidden(critic, 'quant-critic', 'analysis_quant_export', { fileId, mode: 'backtest' });
  await assertForbidden(critic, 'quant-critic', 'analysis_quant_sync_universe', {
    market: 'cn_a', pool: 'csi300', startDate: '2024-01-01', endDate: '2024-02-01',
  });
  for (const paperArgs of [
    { action: 'promote', experimentId: 'exp_1' },
    { action: 'update', portfolioId: 'pf_1', asOfDate: '2024-05-01' },
    { action: 'pause', portfolioId: 'pf_1' },
  ]) {
    await assertForbidden(critic, `quant-critic:${paperArgs.action}`, 'analysis_quant_paper', paperArgs);
  }
  // quant-critic allowed: record_review, list, lake_status, validate_dsl, job_status, paper(status|signals)
  await assertAllowedPastRbac(critic, 'quant-critic', 'analysis_quant_experiments', {
    action: 'record_review', experimentId: 'exp_1', verdict: 'rejected', reviewNotes: 'Valid red-team verdict',
  });
  await assertAllowedPastRbac(critic, 'quant-critic', 'analysis_quant_lake_status', {});
  await assertAllowedPastRbac(critic, 'quant-critic', 'analysis_quant_validate_dsl', { expressions: [{ name: 'f1', expression: 'cs_rank(close)' }] });
  await assertAllowedPastRbac(critic, 'quant-critic', 'analysis_quant_job_status', { jobId: 'qjob_123' });
  await assertAllowedPastRbac(critic, 'quant-critic', 'analysis_quant_paper', { action: 'status', portfolioId: 'pf_1' });

  // (d) All non-quant roles & subagents denied ALL 9 analysis_quant_* tools
  const all9Samples = [
    ['analysis_quant_profile', { fileId }],
    ['analysis_quant_analyze', { fileId, mode: 'backtest' }],
    ['analysis_quant_export', { fileId, mode: 'backtest' }],
    ...newToolSamples,
  ];
  for (const [label, actor] of forbiddenActors) {
    for (const [toolName, args] of all9Samples) {
      await assertForbidden(actor, label, toolName, args);
    }
  }

  // (e) P2-2 Node contract guard: waived without structured waiver or with trivial reviewNotes rejected before engine call
  const weakWaive1 = await h.execute(critic, 'analysis_quant_experiments', {
    action: 'record_review',
    experimentId: 'exp_1',
    verdict: 'waived',
    reviewNotes: 'x',
  });
  assert.equal(weakWaive1.isError, true);
  assert.match(weakWaive1.error.message, /INVALID_QUANT_PARAMS/);

  const weakWaive2 = await h.execute(critic, 'analysis_quant_experiments', {
    action: 'record_review',
    experimentId: 'exp_1',
    verdict: 'waived',
    reviewNotes: '这是一段超过二十个有效字符但是没有附带结构化风险豁免字段的备注。',
  });
  assert.equal(weakWaive2.isError, true);
  assert.match(weakWaive2.error.message, /INVALID_QUANT_PARAMS/);

  // (f) P1-5 honest reporting: unavailable registry result MUST be surfaced as unregistered, never pending_review
  const unregRows = buildRedTeamAuditRows({
    format: 2,
    experimentId: null,
    registryStatus: 'unavailable',
    registryWarning: '实验注册表存储不可用',
  });
  assert.equal(unregRows[0].status, 'unregistered');
  assert.equal(unregRows[0].reviewStatus, 'unregistered');

  assert.deepEqual(h.businessWrites, []);
});

test('Sprint 3 P1-4 real DSH host cordis.patch.yml spawn delegation: data-analyst -> quant_research & quant_critic -> reject & approve -> promote', { skip: !pythonAvailable && 'Set QUANT_PYTHON to Python 3.12 quant env.' }, async t => {
  // 1. Verify BOTH deploy/codespaces/cordis.patch.yml and dsh-web/profiles/web/cordis.patch.yml register
  //    quant-researcher / quant-critic presets and native one-shot depth-1 spawn delegations on preset-data-analyst.
  const baseUrl = pathToFileURL(join(root, 'dsh-web/profiles/web/cordis.patch.yml'));
  const evalJsTag = new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct: expression => new Function('baseUrl', `return (${expression});`)(baseUrl),
  });
  const evalSchema = yaml.DEFAULT_SCHEMA.extend(evalJsTag);

  const parsedPatches = {};
  for (const relPath of ['deploy/codespaces/cordis.patch.yml', 'dsh-web/profiles/web/cordis.patch.yml']) {
    const entries = yaml.load(await readFile(join(root, relPath), 'utf8'), { schema: evalSchema });
    const rows = entries.flatMap(entry => entry.insert ?? []);
    const analyst = rows.find(row => row.id === 'preset-data-analyst');
    const researcherPreset = rows.find(row => row.id === 'preset-quant-researcher');
    const criticPreset = rows.find(row => row.id === 'preset-quant-critic');
    assert.ok(analyst, `${relPath} must define preset-data-analyst`);
    assert.ok(researcherPreset, `${relPath} must define preset-quant-researcher`);
    assert.ok(criticPreset, `${relPath} must define preset-quant-critic`);

    assert.equal(researcherPreset.config.id, 'quant-researcher');
    assert.equal(criticPreset.config.id, 'quant-critic');
    assert.equal(researcherPreset.config.plugins.find(p => p.id === 'analysis-role').config.role, 'quant-researcher');
    assert.equal(criticPreset.config.plugins.find(p => p.id === 'analysis-role').config.role, 'quant-critic');
    assert.ok(researcherPreset.config.plugins.every(p => p.name !== '@deepseek-ai/dsh-tool-subagent'));
    assert.ok(criticPreset.config.plugins.every(p => p.name !== '@deepseek-ai/dsh-tool-subagent'));

    const qResearchDelegation = analyst.config.plugins.find(p => p.config?.toolName === 'quant_research');
    const qCriticDelegation = analyst.config.plugins.find(p => p.config?.toolName === 'quant_critic');
    for (const [del, expectedRole] of [[qResearchDelegation, 'quant-researcher'], [qCriticDelegation, 'quant-critic']]) {
      assert.ok(del, `${relPath} preset-data-analyst must register ${expectedRole} delegation`);
      assert.equal(del.name, '@deepseek-ai/dsh-tool-subagent');
      assert.equal(del.config.provider, 'spawn');
      assert.equal(del.config.backgroundMode, 'one-shot');
      assert.equal(del.config.enableRunInBackground, false);
      assert.equal(del.config.maxDepth, 1);
      assert.equal(typeof del.config.persona, 'string');
      assert.ok(del.config.persona.length > 100);
      assert.deepEqual(del.config.toolFilter.allow, roleTools[expectedRole]);
    }
    parsedPatches[relPath] = { analyst, qResearchDelegation, qCriticDelegation };
  }

  // 2. Boot a real DSH Cordis runtime configured directly from deploy/codespaces/cordis.patch.yml
  //    wired to the real Uvicorn Python quant-engine.
  const server = await startRealEngine(t);
  const dir = await mkdtemp(join(tmpdir(), 'quant-sprint3-host-spawn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const analysis = new AnalysisService({ directory: join(dir, 'analysis'), engine });
  const project = await analysis.initialize(join(dir, 'workspace-host'));
  const catalog = new Map();
  const shared = {
    async uploadFile(workspaceId, filename, bytes, mimeType) {
      const fileId = `file_${randomUUID().replaceAll('-', '')}`;
      const file = { fileId, id: fileId, workspaceId, filename, sha256: digest(bytes), sizeBytes: bytes.length, mimeType, version: 1 };
      catalog.set(fileId, { file, bytes });
      return file;
    },
    async readFile(workspaceId, fileId) {
      const item = catalog.get(fileId);
      if (!item || item.file.workspaceId !== workspaceId) throw Object.assign(new Error('missing'), { status: 404 });
      return item;
    },
  };
  const quant = new QuantService({ shared, analysis, engineUrl: server.origin, engineToken: TOKEN, timeoutMs: 45000, pollMs: 15 });
  t.after(() => quant.dispose());

  const ctx = new Context();
  const sessions = new SessionStore(ctx);
  const sessionProjections = new SessionProjectionRegistry(ctx);
  sessionProjections.register(agentPresetProjectionDefinition);
  new SystemPrompt(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false });
  const tools = new ToolRuntime(ctx);
  new SkillRegistry(ctx);
  await registerNotebookSkills(ctx, { root });
  installSkillTool(ctx);
  t.after(installNotebookSkillGuard(ctx, { definitions: await readNotebookSkills(root), renderSkillContent }));

  for (const tool of createAnalysisTools({ project: async () => project, quant, reportOrigin: () => 'http://127.0.0.1:3081' }, project.workspace, { defineTool, HarnessError: Error })) {
    tools.register(tool);
  }
  // Register non-quant coordinator tools declared in roleTools.analyst so real analysis-agents/index.js
  // can install its exact production restrict({ allow: roleTools.analyst }) mask on the parent Agent.
  const registeredNames = new Set([
    'skill',
    'quant_research',
    'quant_critic',
    ...createAnalysisTools({ project: async () => project }, project.workspace, { defineTool, HarnessError: Error }).map(t => t.name),
  ]);
  for (const toolName of roleTools.analyst) {
    if (registeredNames.has(toolName)) continue;
    tools.register(defineTool({
      name: toolName,
      description: `stub for non-quant tool ${toolName}`,
      parameters: {},
      output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: '{}' }] },
      async execute() { throw new Error(`unexpected call to non-quant tool ${toolName}`); },
    }));
  }

  new SubagentRuntime(ctx);
  ctx.plugin(spawnProviderPlugin, { providerName: 'spawn' });

  // Scripted child-turn executor driven by real startInProcessRun -> agents.create -> child.followup
  const childHandlers = [];
  const childErrors = [];
  const liveAgents = new Set();
  const presetKey = { id: 'preset-data-analyst-composition' };
  const presetHostScope = createScope(ctx, presetKey);

  const execTool = (agent, name, args = {}) => agent.ctx.tools.execute({
    agent,
    name,
    arguments: args,
    callId: randomUUID(),
    signal: new AbortController().signal,
  });

  ctx.provide('agents');
  ctx.set('agents', {
    list: () => [...liveAgents],
    async create({ sessionId, parentAgent, meta, agentOptions, setup }) {
      const session = sessions.create(sessionId, { meta });
      let idleResolve;
      const idlePromise = new Promise(r => { idleResolve = r; });
      const child = {
        id: sessionId,
        session,
        options: agentOptions ?? {},
        ctx: null,
        cancel() {},
        whenIdle: () => idlePromise,
        followup(userMsg) {
          const handler = childHandlers.shift();
          Promise.resolve()
            .then(async () => {
              assert.ok(handler, 'unexpected spawned child without scripted test handler');
              session.append('turn/start', { turn: 1 });
              session.append('step/start', { turn: 1, step: 1 });
              const replyText = await handler(child, userMsg);
              session.append('assistant/message', {
                message: { role: 'assistant', content: [{ type: 'text', text: replyText }] },
                stream: [],
              }, { surfaceOp: 'append' });
              session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
            })
            .catch(err => {
              childErrors.push(err);
              session.append('turn/end', { turn: 1, reason: { kind: 'error', error: String(err) } });
            })
            .finally(() => idleResolve());
        },
      };
      // Real DSH composeFrom joins the child to the enclosing preset composition scope,
      // then applyChildComposition installs the trusted per-delegation toolFilter.allow.
      const childScope = createScope(presetHostScope.ctx, child, { parent: scopeOf(presetHostScope.ctx) });
      child.ctx = childScope.ctx;
      setup(child.ctx, child);
      liveAgents.add(child);
      ctx.emit('agent/created', { agent: child });
      return {
        agent: child,
        async dispose() {
          liveAgents.delete(child);
          ctx.emit('agent/disposed', { agent: child });
          await childScope.dispose();
        },
      };
    },
  });

  // Mount the exact deploy/codespaces/cordis.patch.yml plugins for preset-data-analyst via real Cordis plugin loader
  const { qResearchDelegation, qCriticDelegation } = parsedPatches['deploy/codespaces/cordis.patch.yml'];
  presetHostScope.ctx.plugin(analysisAgentsPlugin, { role: 'analyst' });
  presetHostScope.ctx.plugin(subagentToolPlugin, qResearchDelegation.config);
  presetHostScope.ctx.plugin(subagentToolPlugin, qCriticDelegation.config);
  await delay(20);

  // Create the real parent data-analyst Agent inside the preset scope
  const parentSession = sessions.create('parent-analyst-1', { meta: { cwd: project.workspace, agentPreset: 'data-analyst' } });
  // Provide the host AgentPresetRegistry lookup used by real childSessionMeta() and applyChildComposition()
  ctx.provide('agentPresets');
  ctx.set('agentPresets', {
    composedPreset: () => sessionProjections.stateOf(parentSession, 'agentPreset') ?? parentSession.header.agentPreset,
    composeFrom() {},
  });
  const parent = {
    id: parentSession.id,
    session: parentSession,
    options: {},
    ctx: null,
  };
  const parentScope = createScope(presetHostScope.ctx, parent, { parent: scopeOf(presetHostScope.ctx) });
  parent.ctx = parentScope.ctx;
  liveAgents.add(parent);
  ctx.emit('agent/created', { agent: parent });
  t.after(async () => {
    liveAgents.delete(parent);
    await parentScope.dispose();
    await presetHostScope.dispose();
  });

  // Verify parent has quant_research & quant_critic delegation tools and CANNOT call record_review itself
  assert.ok(parent.ctx.tools.get('quant_research', parent), 'parent data-analyst must see quant_research tool');
  assert.ok(parent.ctx.tools.get('quant_critic', parent), 'parent data-analyst must see quant_critic tool');
  const loadSkill = async agent => {
    const r = await execTool(agent, 'skill', { name: 'quant-research' });
    assert.equal(r.isError, false, r.error?.message);
  };
  await loadSkill(parent);
  const parentSelfReview = await execTool(parent, 'analysis_quant_experiments', {
    action: 'record_review',
    experimentId: 'exp_dummy',
    verdict: 'approved',
    reviewNotes: 'Parent attempting self-review',
  });
  assert.equal(parentSelfReview.isError, true);
  assert.match(parentSelfReview.error.message, /QUANT_ROLE_FORBIDDEN/);

  const baseUniverse = {
    market: 'cn_a',
    pool: 'csi300',
    startDate: server.histStart,
    endDate: server.histEnd,
  };

  // Step A: Parent delegates to real spawned `quant_research` child (from deploy/codespaces/cordis.patch.yml)
  let badExpId, goodExpId;
  childHandlers.push(async child => {
    assert.equal(child.session.header.origin, 'subagent');
    assert.equal(child.session.header.agentPreset, 'data-analyst');
    assert.equal(child.session.header.parentSession, parent.id);
    assert.equal(child.session.header.delegationDepth, 1);

    // Host toolFilter hides delegation & non-quant tools from spawned researcher
    assert.equal(child.ctx.tools.get('quant_research', child), undefined);
    assert.equal(child.ctx.tools.get('quant_critic', child), undefined);
    assert.equal(child.ctx.tools.get('analysis_create_chart', child), undefined);
    assert.ok(child.ctx.tools.get('analysis_quant_analyze', child));

    await loadSkill(child);
    const synced = await execTool(child, 'analysis_quant_sync_universe', {
      market: 'cn_a',
      pool: 'csi300',
      startDate: server.histStart,
      endDate: server.histEnd,
      includeFinancialPit: true,
    });
    assert.equal(synced.isError, false, synced.error?.message);

    const badRes = await execTool(child, 'analysis_quant_analyze', {
      universe: baseUniverse,
      mode: 'factor',
      hypothesis: 'Host-spawned researcher bad candidate',
      factor: { factorColumns: ['bad_alpha'], forwardHorizon: 1, quantiles: 3, combineMethod: 'equal' },
    });
    assert.equal(badRes.isError, false, badRes.error?.message);
    badExpId = badRes.value.experimentId;

    const goodRes = await execTool(child, 'analysis_quant_analyze', {
      universe: baseUniverse,
      mode: 'cn_portfolio_backtest',
      hypothesis: 'Host-spawned researcher good candidate',
      cnPortfolioBacktest: {
        scoreColumn: 'good_alpha',
        topK: 2,
        rebalanceDays: 1,
        forwardHorizon: 1,
        minListDays: 0,
        capitalTiers: [1e6, 1e7, 1e8],
        walkForwardSplits: 2,
        embargoPeriods: 1,
        runSensitivity: false,
      },
    });
    assert.equal(goodRes.isError, false, goodRes.error?.message);
    goodExpId = goodRes.value.experimentId;

    // Spawned researcher CANNOT self-approve or promote to paper trading!
    const selfRev = await execTool(child, 'analysis_quant_experiments', {
      action: 'record_review',
      experimentId: goodExpId,
      verdict: 'approved',
      reviewNotes: 'Spawned researcher attempting self-approval',
    });
    assert.equal(selfRev.isError, true);
    assert.match(selfRev.error.message, /QUANT_ROLE_FORBIDDEN/);

    const selfPromote = await execTool(child, 'analysis_quant_paper', {
      action: 'promote',
      experimentId: goodExpId,
    });
    assert.equal(selfPromote.isError, true);
    assert.match(selfPromote.error.message, /QUANT_ROLE_FORBIDDEN/);

    return JSON.stringify({ badExpId, goodExpId });
  });

  const researchRun = await execTool(parent, 'quant_research', {
    description: 'Run bad and good quant experiments',
    prompt: 'Sync CN A-share lake and evaluate bad_alpha and good_alpha.',
  });
  assert.equal(childErrors.length, 0, `quant_research child threw: ${childErrors[0]?.stack ?? childErrors[0]}`);
  assert.equal(researchRun.isError, false, researchRun.error?.message);
  assert.ok(badExpId && goodExpId);

  // Step B: Parent delegates to real spawned `quant_critic` child (from deploy/codespaces/cordis.patch.yml)
  childHandlers.push(async child => {
    assert.equal(child.session.header.origin, 'subagent');
    assert.equal(child.session.header.agentPreset, 'data-analyst');
    assert.equal(child.session.header.parentSession, parent.id);
    assert.equal(child.session.header.delegationDepth, 1);

    // Host toolFilter physically removes write/analyze/export/sync/delegation tools from spawned critic!
    for (const hidden of ['analysis_quant_analyze', 'analysis_quant_export', 'analysis_quant_sync_universe', 'quant_research', 'quant_critic', 'analysis_create_chart']) {
      assert.equal(child.ctx.tools.get(hidden, child), undefined, `spawned quant_critic must not see ${hidden}`);
    }
    assert.ok(child.ctx.tools.get('analysis_quant_experiments', child));

    await loadSkill(child);

    // 1. Force-approving bad experiment is blocked by backend 409 QUANT_CRITIC_REJECTED
    const forceBad = await execTool(child, 'analysis_quant_experiments', {
      action: 'record_review',
      experimentId: badExpId,
      verdict: 'approved',
      reviewNotes: 'Attempting to force-approve bad strategy',
    });
    assert.equal(forceBad.isError, true);
    assert.match(forceBad.error.message, /QUANT_CRITIC_REJECTED/);

    // 2. Properly reject bad experiment
    const rejBad = await execTool(child, 'analysis_quant_experiments', {
      action: 'record_review',
      experimentId: badExpId,
      verdict: 'rejected',
      reviewNotes: 'Spawned quant_critic rejected bad_alpha for failing multiple-testing & friction evidence.',
      triggeredRules: ['statistical_multiple_testing'],
    });
    assert.equal(rejBad.isError, false, rejBad.error?.message);
    assert.equal(rejBad.value.reviewStatus, 'rejected');

    // 3. Approve clean good experiment
    const appGood = await execTool(child, 'analysis_quant_experiments', {
      action: 'record_review',
      experimentId: goodExpId,
      verdict: 'approved',
      reviewNotes: 'Spawned quant_critic verified all 5 fail-closed red-team gates passed for good_alpha.',
    });
    assert.equal(appGood.isError, false, appGood.error?.message);
    assert.equal(appGood.value.reviewStatus, 'approved');

    // 4. Spawned critic CANNOT promote paper portfolios!
    const criticPromote = await execTool(child, 'analysis_quant_paper', {
      action: 'promote',
      experimentId: goodExpId,
    });
    assert.equal(criticPromote.isError, true);
    assert.match(criticPromote.error.message, /QUANT_ROLE_FORBIDDEN/);

    return JSON.stringify({ rejected: badExpId, approved: goodExpId });
  });

  const criticRun = await execTool(parent, 'quant_critic', {
    description: 'Independently audit bad and good experiments',
    prompt: `Audit ${badExpId} and ${goodExpId} under 5-veto fail-closed rules.`,
  });
  assert.equal(childErrors.length, 0, `quant_critic child threw: ${childErrors[0]?.stack ?? childErrors[0]}`);
  assert.equal(criticRun.isError, false, criticRun.error?.message);

  // Step C: Parent data-analyst promotes the critic-approved experiment (and rejected experiment remains blocked)
  const promoBad = await execTool(parent, 'analysis_quant_paper', {
    action: 'promote',
    experimentId: badExpId,
  });
  assert.equal(promoBad.isError, true);
  assert.match(promoBad.error.message, /QUANT_CRITIC_REJECTED/);

  const promoGood = await execTool(parent, 'analysis_quant_paper', {
    action: 'promote',
    experimentId: goodExpId,
    initialCapital: 1_000_000,
  });
  assert.equal(promoGood.isError, false, promoGood.error?.message);
  assert.equal(promoGood.value.status, 'active');
  assert.equal(promoGood.value.liveTradingEnabled, false);
});
