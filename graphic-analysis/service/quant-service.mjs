import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { AnalysisError, API_PREFIX, check } from '../../analysis-contracts/index.mjs';
import { callQuantEngineEndpoint, needsQuantEngine, runQuantEngine } from './quant-engine-client.mjs';
import { FILE_LIMITS } from '../../analysis-contracts/files.mjs';
import { quantFileId, validateQuantResearch } from '../../analysis-contracts/quant-research.mjs';
import {
  validateQuantDsl,
  validateQuantExperimentQuery,
  validateQuantJobStatus,
  validateQuantLakeStatus,
  validateQuantPaperAction,
  validateQuantSyncUniverse,
} from '../../analysis-contracts/quant-v2.mjs';

const v2EndpointValidators = Object.freeze({
  'quant.sync_universe': validateQuantSyncUniverse,
  'quant.lake_status': validateQuantLakeStatus,
  'quant.validate_dsl': validateQuantDsl,
  'quant.job_status': validateQuantJobStatus,
  'quant.experiments': validateQuantExperimentQuery,
  'quant.paper': validateQuantPaperAction,
});

const projectPattern = /^p_[a-f0-9]{24}$/;
const fingerprint = /^[a-f0-9]{64}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const prefix = `${API_PREFIX}/quant/exports/`;

export const quantCharts = Object.freeze({
  backtest_equity: {
    outputName: 'quant_backtest_equity',
    chart: { name: '策略净值走势（基准摩擦）', mark: 'line', x: 'date', y: 'base_equity', color: 'period', aggregate: false, limit: -1 },
  },
  factor_quantiles: {
    outputName: 'quant_factor_quantiles',
    chart: { name: '因子分层年化收益', mark: 'bar', x: 'label', y: 'annReturn', color: 'factor', aggregate: false, limit: -1 },
  },
  portfolio_comparison: {
    outputName: 'quant_portfolio_comparison',
    chart: { name: '组合风险收益对比（OOS）', mark: 'point', x: 'annVol', y: 'cagr', color: 'method', details: 'method', aggregate: false, limit: -1 },
  },
  portfolio_risk_contrib: {
    outputName: 'quant_portfolio_risk_contrib',
    chart: { name: '组合资产风险贡献占比', mark: 'bar', x: 'asset', y: 'risk_contribution_pct', color: 'method', aggregate: false, limit: -1 },
  },
});

function buildNotebookHandoff(summary) {
  const charts = {};
  if (summary.backtest || summary.cnPortfolioBacktest) charts.backtest_equity = quantCharts.backtest_equity;
  if (summary.factor) charts.factor_quantiles = quantCharts.factor_quantiles;
  if (summary.portfolio) {
    charts.portfolio_comparison = quantCharts.portfolio_comparison;
    charts.portfolio_risk_contrib = quantCharts.portfolio_risk_contrib;
  }
  const primaryKey = (summary.backtest || summary.cnPortfolioBacktest) ? 'backtest_equity' : summary.factor ? 'factor_quantiles' : 'portfolio_comparison';
  return {
    primaryTable: primaryKey,
    outputName: charts[primaryKey]?.outputName ?? null,
    chart: charts[primaryKey]?.chart ?? null,
    charts,
  };
}

export class QuantService {
  constructor({ shared, analysis, timeoutMs = 30000, engineUrl = process.env.QUANT_ENGINE_URL, engineToken = process.env.QUANT_ENGINE_TOKEN, pollMs = 75 }) {
    this.shared = shared;
    this.analysis = analysis;
    this.timeoutMs = timeoutMs;
    this.engineUrl = engineUrl;
    this.engineToken = engineToken;
    this.pollMs = pollMs;
    this.controllers = new Set();
    this.active = 0;
    this.workers = new Set();
    this.disposed = false;
  }

  async scope(projectId) {
    check(typeof projectId === 'string' && projectPattern.test(projectId), 'PROJECT_SCOPE', '无效的项目范围。', {}, 403);
    await this.analysis.read(projectId);
  }

  async original(projectId, fileId, signal, download = false) {
    const missing = () => new AnalysisError('QUANT_FILE_NOT_FOUND', '当前项目没有这个量化数据或导出文件。', {}, 404);
    let original;
    try { original = await this.shared.readFile(projectId, fileId, { signal }); }
    catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error.status === 404 || (download && error.code === 'FILE_INTEGRITY_FAILED')) throw missing();
      if (error.code === 'FILE_INTEGRITY_FAILED') throw new AnalysisError('QUANT_FILE_CHANGED', '原文件校验失败。', {}, 409);
      throw new AnalysisError('QUANT_FILE_UNAVAILABLE', '项目文件服务无法读取该文件。', {}, 502);
    }
    const { file, bytes } = original;
    check(file?.workspaceId === projectId && (file.id ?? file.fileId) === fileId, 'PROJECT_SCOPE', '文件不属于当前项目。', {}, 403);
    check(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= FILE_LIMITS.bytes, 'INVALID_QUANT_FILE', '文件为空或超过 12 MB。', {}, 413);
    const sha256 = hash(bytes);
    if (file.sha256 !== sha256 || Number(file.sizeBytes) !== bytes.length) {
      if (download) throw missing();
      throw new AnalysisError('QUANT_FILE_CHANGED', '原文件指纹不一致。', {}, 409);
    }
    const filename = basename(String(file.filename ?? file.name ?? '').replaceAll('\\', '/'));
    check(/\.(csv|xlsx)$/i.test(filename) && filename.length <= 255, 'INVALID_QUANT_FILE', '请选择 CSV/XLSX 文件。');
    return { bytes, source: { fileId, filename, sha256, version: file.version ?? 1 } };
  }

  async call(method, { projectId, ...args }, { signal } = {}) {
    if (Object.hasOwn(v2EndpointValidators, method)) {
      v2EndpointValidators[method](args);
      signal?.throwIfAborted();
      await this.scope(projectId);
      check(!this.disposed, 'QUANT_UNAVAILABLE', '量化分析服务已停止。', {}, 503);
      return await callQuantEngineEndpoint({
        engineUrl: this.engineUrl,
        engineToken: this.engineToken,
        method,
        args,
        projectId,
        signal,
        timeoutMs: this.timeoutMs,
        controllers: this.controllers,
      });
    }
    const profile = method === 'quant.profile';
    check(profile || ['quant.analyze', 'quant.export'].includes(method), 'UNKNOWN_METHOD', '未知量化研究操作。', {}, 404);
    validateQuantResearch(args, { profile });
    signal?.throwIfAborted();
    await this.scope(projectId);
    check(!this.disposed, 'QUANT_UNAVAILABLE', '量化分析服务已停止。', {}, 503);
    check(this.active < 2, 'QUANT_BUSY', '量化分析繁忙，请稍后重试。', {}, 503);
    this.active++;
    try {
      const entries = [['current', args.fileId], ['benchmark', args.benchmarkFileId]].filter(([, id]) => id);
      const sources = Object.fromEntries(await Promise.all(entries.map(async ([kind, id]) => [kind, await this.original(projectId, id, signal)])));
      let result;
      if (this.engineUrl || needsQuantEngine(args)) {
        const engineResult = await runQuantEngine({ engineUrl: this.engineUrl, engineToken: this.engineToken,
          method, args, projectId, sources, signal, timeoutMs: this.timeoutMs, pollMs: this.pollMs, controllers: this.controllers });
        if (profile) return engineResult;
        if (method === 'quant.export' && engineResult.experimentId && !engineResult.redTeamReview && !engineResult.criticReview && this.engineUrl && this.engineToken) {
          try {
            const expRes = await callQuantEngineEndpoint({
              engineUrl: this.engineUrl,
              engineToken: this.engineToken,
              method: 'quant.experiments',
              args: { action: 'get', experimentId: engineResult.experimentId },
              projectId,
              signal,
              timeoutMs: Math.min(this.timeoutMs, 10000),
              controllers: this.controllers,
            });
            const exp = expRes?.experiment ?? expRes;
            if (exp?.redTeamReview) engineResult.redTeamReview = exp.redTeamReview;
            if (engineResult.criticPrecheck === undefined && exp?.criticPrecheck !== undefined) engineResult.criticPrecheck = exp.criticPrecheck;
            if (engineResult.trialsCount === undefined && exp?.trialsCount !== undefined) engineResult.trialsCount = exp.trialsCount;
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
          }
        }
        engineResult.warnings = [...new Set([...(engineResult.profile.warnings ?? []), ...['backtest', 'factor', 'portfolio', 'cnPortfolioBacktest'].flatMap(key => engineResult[key]?.warnings ?? [])])];
        engineResult.disclaimer = '历史回测与模拟不代表未来实盘收益，不构成投资建议，不执行自动交易。';
        for (const [key, original] of Object.entries(sources)) {
          const sourceProfile = key === 'current' ? engineResult.profile : engineResult.benchmarkProfile;
          if (sourceProfile) sourceProfile.source = { ...sourceProfile.source, ...original.source };
        }
        result = await this.run({ method, args, sources: {}, engineResult }, signal);
      } else result = await this.run({ method, args, sources }, signal);
      if (profile) return result;
      const bytes = Buffer.from(result.bytes);
      check(bytes.length > 0 && bytes.length <= FILE_LIMITS.bytes, 'QUANT_EXPORT_LIMIT', '生成结果超过 12 MB，请缩小标的或时间范围。', {}, 413);
      signal?.throwIfAborted();
      const sha256 = hash(bytes);
      const exported = method === 'quant.export';
      const filename = exported ? `quant-report-${sha256.slice(0, 16)}.xlsx` : `quant-analysis-${sha256.slice(0, 16)}.json`;
      // Persist exclusively in the project file catalog, never writing to a business DB table.
      let stored;
      try { stored = await this.shared.uploadFile(projectId, filename, bytes, exported ? xlsx : 'application/json', { signal }); }
      catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw new AnalysisError('QUANT_FILE_UNAVAILABLE', '不能保存量化结果到项目文件。', {}, 502);
      }
      check(
        stored.workspaceId === projectId && quantFileId.test(stored.fileId) && stored.sha256 === sha256 && Number(stored.sizeBytes) === bytes.length,
        'QUANT_FILE_CHANGED', '保存的量化产物未能通过范围与指纹校验。', {}, 502,
      );
      const file = { fileId: stored.fileId, version: stored.version ?? 1, filename, sha256, sizeBytes: bytes.length };
      if (exported) {
        return { ...result.summary, file: { ...file, downloadUrl: `${prefix}${file.fileId}?projectId=${encodeURIComponent(projectId)}&sha256=${sha256}` } };
      }
      return { ...result.summary, file, notebook: buildNotebookHandoff(result.summary) };
    } finally {
      this.active--;
    }
  }

  run(payload, signal) {
    signal?.throwIfAborted();
    check(!this.disposed, 'QUANT_UNAVAILABLE', '量化分析服务已停止。', {}, 503);
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../file-adapter/quant/worker.mjs', import.meta.url), {
        workerData: payload,
        resourceLimits: { maxOldGenerationSizeMb: 512 },
        execArgv: [],
      });
      this.workers.add(worker);
      let done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.workers.delete(worker);
        void worker.terminate();
        error ? reject(error) : resolve(value);
      };
      const abort = () => finish(signal.reason ?? new AnalysisError('QUANT_CANCELLED', '量化分析已取消。', {}, 409));
      const timer = setTimeout(() => finish(new AnalysisError('QUANT_TIMEOUT', '量化分析超时，请缩小文件或窗口范围后重试。', {}, 504)), this.timeoutMs);
      worker.once('message', message => (
        message.ok
          ? finish(null, message.value)
          : finish(new AnalysisError(message.error.code, message.error.message, message.error.details, message.error.status))
      ));
      const failed = () => finish(new AnalysisError('QUANT_PROCESSING_FAILED', '量化处理线程未完成。', {}, 500));
      worker.once('error', failed);
      worker.once('exit', failed);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  async download(projectId, fileId, sha256) {
    check(quantFileId.test(fileId) && fingerprint.test(sha256), 'QUANT_FILE_NOT_FOUND', '下载地址无效。', {}, 404);
    await this.scope(projectId);
    const { bytes, source } = await this.original(projectId, fileId, undefined, true);
    check(
      source.sha256 === sha256 && source.filename === `quant-report-${sha256.slice(0, 16)}.xlsx`,
      'QUANT_FILE_NOT_FOUND', '下载地址与当前项目量化产物不符。', {}, 404,
    );
    return { bytes, filename: source.filename };
  }

  dispose() {
    this.disposed = true;
    for (const controller of this.controllers) controller.abort(new AnalysisError('QUANT_CANCELLED', '量化分析服务已停止。', {}, 409));
    for (const worker of this.workers) void worker.terminate();
  }
}

/** Called by the existing authenticated analysis API, never exposed on internal data ports. */
export async function handleQuantDownload(service, req, res, url) {
  if (!url.pathname.startsWith(prefix)) return false;
  check(req.method === 'GET', 'QUANT_FILE_NOT_FOUND', '下载地址无效。', {}, 404);
  const { bytes, filename } = await service.download(url.searchParams.get('projectId'), url.pathname.slice(prefix.length), url.searchParams.get('sha256'));
  res.writeHead(200, {
    'Content-Type': xlsx,
    'Content-Length': bytes.length,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(bytes);
  return true;
}
