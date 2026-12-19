import { setTimeout as delay } from 'node:timers/promises';
import { AnalysisError, check } from '../../analysis-contracts/index.mjs';

const factorKeys = ['dslExpressions', 'neutralizeFactors', 'orthogonalize', 'rebalanceMode', 'bufferPct', 'embargoPeriods', 'trialsCountOverride'];
const portfolioKeys = ['groupConstraints', 'views', 'turnoverPenalty', 'riskAversion', 'tau', 'cvarAlpha', 'riskFreeMode', 'riskFreeRateUnit', 'volTargetOverlay', 'stressScenarios', 'customStressScenarios', 'bootstrapSamples', 'executionTiming'];
export function needsQuantEngine(args) {
  return Boolean(args.universe || args.mode === 'cn_portfolio_backtest' || args.cnPortfolioBacktest
    || factorKeys.some(key => args.factor?.[key] !== undefined)
    || ['ridge', 'lightgbm'].includes(args.factor?.combineMethod)
    || args.backtest?.embargoPeriods !== undefined
    || portfolioKeys.some(key => args.portfolio?.[key] !== undefined)
    || args.portfolio?.methods?.some(method => ['hrp', 'black_litterman', 'min_cvar', 'mvo_turnover'].includes(method)));
}

const unavailable = () => new AnalysisError('QUANT_ENGINE_UNAVAILABLE', '量化 Python 引擎不可用，请检查服务地址与认证配置。', {}, 503);
function engineError(error, status = 400) {
  if (!error?.code || !error?.message) return unavailable();
  if (error.code === 'UNAUTHORIZED') return unavailable();
  const mapped = {
    QUANT_JOB_TIMEOUT: ['QUANT_TIMEOUT', 504],
    QUANT_JOB_CANCELLED: ['QUANT_CANCELLED', 409],
    QUANT_LAKE_UNAVAILABLE: ['QUANT_LAKE_UNAVAILABLE', 503],
    QUANT_ENGINE_UNAVAILABLE: ['QUANT_ENGINE_UNAVAILABLE', 503],
  }[error.code];
  // The engine returns domain details only; client input bytes and transport credentials stay private.
  return new AnalysisError(mapped?.[0] ?? error.code, error.message, error.details ?? {}, mapped?.[1] ?? status);
}

function transport(file, args, benchmark = false) {
  return {
    kind: 'file', fileId: file.source.fileId, filename: file.source.filename,
    sha256: file.source.sha256, contentBase64: file.bytes.toString('base64'),
    ...(benchmark ? { sheet: args.benchmarkSheet, matrixValueKind: args.benchmarkMatrixValueKind }
      : { sheet: args.sheet, matrixValueKind: args.matrixValueKind }),
  };
}

function resolveEngineBase(engineUrl, engineToken) {
  check(engineUrl && engineToken, 'QUANT_ENGINE_UNAVAILABLE', 'V2 请求需要配置 QUANT_ENGINE_URL 和 QUANT_ENGINE_TOKEN。', {}, 503);
  let base;
  try { base = new URL(engineUrl); } catch { throw unavailable(); }
  check(['http:', 'https:'].includes(base.protocol) && !base.username && !base.password && !base.search && !base.hash,
    'QUANT_ENGINE_UNAVAILABLE', '量化引擎地址配置无效。', {}, 503);
  return base;
}

function createEngineSession({ engineUrl, engineToken, signal, timeoutMs = 30000, controllers }) {
  const base = resolveEngineBase(engineUrl, engineToken);
  const controller = new AbortController();
  controllers?.add(controller);
  const abort = () => controller.abort(new AnalysisError('QUANT_CANCELLED', '量化分析已取消。', {}, 409));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new AnalysisError('QUANT_TIMEOUT', '量化分析超时，请缩小文件或窗口范围后重试。', {}, 504)), timeoutMs);
  const request = async (path, body, requestSignal = controller.signal) => {
    const response = await fetch(new URL(path, base), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: requestSignal,
      headers: { Authorization: 'Bearer ' + engineToken, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    if (!response.ok || value.ok !== true) throw engineError(value.error, response.status);
    return value;
  };
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controllers?.delete(controller);
  };
  return { controller, request, cleanup };
}

function resolveEndpoint(method, args = {}, projectId) {
  if (method === 'quant.sync_universe') return { path: '/v2/quant/lake/sync', body: { ...args } };
  if (method === 'quant.lake_status') {
    const query = args?.market ? `?market=${encodeURIComponent(args.market)}` : '';
    return { path: `/v2/quant/lake/status${query}`, body: undefined };
  }
  if (method === 'quant.validate_dsl') return { path: '/v2/quant/dsl/validate', body: { ...args } };
  if (method === 'quant.job_status') {
    check(typeof args?.jobId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(args.jobId), 'INVALID_QUANT_PARAMS', 'jobStatus.jobId 必须是合法的任务编号。');
    check(typeof projectId === 'string' && projectId.trim().length > 0, 'PROJECT_SCOPE', '查询量化任务状态必须绑定有效项目范围。', {}, 403);
    return { path: `/v2/quant/jobs/${encodeURIComponent(args.jobId)}?projectId=${encodeURIComponent(projectId)}`, body: undefined };
  }
  if (method === 'quant.experiments') {
    const body = { ...args };
    if (projectId !== undefined) body.projectId = projectId;
    return { path: '/v2/quant/experiments', body };
  }
  if (method === 'quant.paper') {
    const body = { ...args };
    if (projectId !== undefined) body.projectId = projectId;
    return { path: '/v2/quant/paper', body };
  }
  throw new AnalysisError('UNKNOWN_METHOD', '未知量化引擎端点操作。', { method }, 404);
}

export async function callQuantEngineEndpoint({ engineUrl, engineToken, method, args = {}, projectId, signal, timeoutMs = 30000, controllers }) {
  const endpoint = resolveEndpoint(method, args, projectId);
  const { controller, request, cleanup } = createEngineSession({ engineUrl, engineToken, signal, timeoutMs, controllers });
  try {
    controller.signal.throwIfAborted();
    const value = await request(endpoint.path, endpoint.body);
    if (method === 'quant.lake_status' && args?.market && value.market === undefined) {
      return { ...value, market: args.market };
    }
    return value;
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (error instanceof AnalysisError) throw error;
    throw unavailable();
  } finally {
    cleanup();
  }
}

export async function runQuantEngine({ engineUrl, engineToken, method, args, projectId, sources, signal, timeoutMs, pollMs = 75, controllers }) {
  const { controller, request, cleanup } = createEngineSession({ engineUrl, engineToken, signal, timeoutMs, controllers });
  let jobId, completed = false;
  try {
    controller.signal.throwIfAborted();
    const payload = { ...args };
    delete payload.fileId;
    delete payload.universe;
    payload.source = args.universe ? { kind: 'universe', universe: args.universe } : transport(sources.current, args);
    if (sources?.benchmark) {
      payload.benchmarkSource = transport(sources.benchmark, args, true);
      for (const key of ['benchmarkFileId', 'benchmarkSheet', 'benchmarkMatrixValueKind']) delete payload[key];
    }
    if (method === 'quant.profile') return (await request('/v2/quant/profile', payload)).profile;
    if (projectId) payload.projectId = projectId;
    const jobQuery = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    const submitted = await request('/v2/quant/jobs', payload);
    jobId = submitted.jobId;
    check(typeof jobId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(jobId), 'QUANT_ENGINE_UNAVAILABLE', '引擎返回了无效任务编号。', {}, 502);
    while (true) {
      const job = await request('/v2/quant/jobs/' + encodeURIComponent(jobId) + jobQuery);
      if (job.status === 'completed') {
        check(job.result?.format === 2 && job.result.profile, 'QUANT_ENGINE_UNAVAILABLE', '引擎结果格式无效。', {}, 502);
        completed = true;
        const pick = key => (job[key] !== undefined && (job[key] !== null || job.result[key] === undefined) ? { [key]: job[key] } : {});
        return {
          ...job.result,
          ...pick('experimentId'),
          ...pick('trialsCount'),
          ...pick('criticPrecheck'),
          ...pick('redTeamReview'),
          ...pick('registryStatus'),
          ...pick('registryWarning'),
        };
      }
      if (['failed', 'cancelled'].includes(job.status)) throw engineError(job.error ?? { code: 'QUANT_JOB_CANCELLED', message: '量化任务已取消。' }, 400);
      await delay(pollMs, undefined, { signal: controller.signal });
    }
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (error instanceof AnalysisError) throw error;
    throw unavailable();
  } finally {
    cleanup();
    if (jobId && !completed) {
      const cancelQuery = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
      await request('/v2/quant/jobs/' + encodeURIComponent(jobId) + '/cancel' + cancelQuery, {}, AbortSignal.timeout(1500)).catch(() => {});
    }
  }
}
