import { normalizeDataset } from './dataset-normalizer.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { readdir } from 'node:fs/promises';
import { AnalysisError, check, object, text, operation, expectedRevision } from '../../analysis-contracts/index.mjs';
import { Repository } from './repository.mjs';
import { validatePayload } from '../../analysis-contracts/operations.mjs';
import { capabilities, validateToolkit } from '../../analysis-contracts/toolkit.mjs';
import { readChartData, validateChart } from './chart-tools.mjs';

const copy = value => structuredClone(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
// Public wire data must match the persisted/HTTP representation. GW creates optional
// properties with undefined values; DSH's native tool output rejects those on first import.
const datasetSummary = d => JSON.parse(JSON.stringify({ id: d.id, name: d.name, datasetVersion: d.datasetVersion, revision: d.revision, rowCount: d.rows.length, fields: d.fields, charts: d.charts.map(c => ({ id: c.chart.visId, name: c.chart.name, config: c.chart.config, encodings: c.chart.encodings, layout: c.chart.layout })) }));

export class AnalysisService {
  constructor({ directory, engine, prepareTimeoutMs = 10000, viewTtlMs = 45000 }) {
    this.repository = new Repository(directory); this.engine = engine;
    this.projects = new Map(); this.views = new Map(); this.listeners = new Set(); this.barriers = new Map();
    this.prepareTimeoutMs = prepareTimeoutMs; this.viewTtlMs = viewTtlMs;
  }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(type, data) { const event = { type, ...copy(data), at: now() }; for (const fn of this.listeners) { try { fn(event); } catch {} } }
  async initialize(cwd) {
    for (const file of await readdir(this.repository.directory).catch(() => [])) {
      if (!/^p_[a-f0-9]{24}\.json$/.test(file)) continue;
      const state = await this.repository.read(file.slice(0, -5));
      if (state?.format === 1) this.projects.set(state.id, { id: state.id, workspace: state.workspace, name: state.name });
    }
    return this.ensureProject(cwd);
  }
  async ensureProject(cwd) {
    const workspace = resolve(cwd);
    const id = `p_${hash(process.platform === 'win32' ? workspace.toLowerCase() : workspace).slice(0, 24)}`;
    const project = { id, workspace, name: workspace.split(/[\\/]/).at(-1) || workspace };
    if (!this.projects.has(id)) {
      await this.repository.transaction(id, state => ({ document: state ?? { ...project, format: 1, datasets: {}, operations: {}, commits: [] }, value: project }));
      this.projects.set(id, project); this.emit('projects', {});
    }
    return project;
  }
  async read(projectId) {
    check(this.projects.has(projectId), 'PROJECT_NOT_FOUND', '找不到分析项目', {}, 404);
    return this.repository.read(projectId);
  }
  dataset(state, datasetId) { const d = Object.hasOwn(state.datasets, datasetId) && state.datasets[datasetId]; check(d, 'DATASET_NOT_FOUND', '找不到数据集', {}, 404); return d; }
  chartOperation(fn) { try { return fn(); } catch (error) { if(error.code && error.details) throw error; throw new AnalysisError('INVALID_CHART', error.message); } }
  view(viewId, token) { const v = this.views.get(viewId); check(v && v.token === token, 'VIEW_NOT_FOUND', '面板已失效，请重新打开', {}, 409); return v; }
  online(view) { return view.online && Date.now() - view.lastSeen < this.viewTtlMs; }
  publicView(view) {
    const { token, lastSeen, ...safe } = view;
    return { ...copy(safe), online: this.online(view), stale: !this.online(view), lastSeenAt: new Date(lastSeen).toISOString() };
  }
  fingerprint(method, args) {
    const { viewToken, barrierId, ...stable } = args;
    return hash(JSON.stringify({ method, args: stable }));
  }
  cached(state, operationId, fingerprint) {
    const prior = Object.hasOwn(state.operations, operationId) && state.operations[operationId];
    if (!prior) return null;
    check(prior.fingerprint === fingerprint, 'OPERATION_ID_REUSED', 'operationId 已用于不同的操作', {}, 409);
    return copy(prior.result);
  }
  async write(projectId, method, args, update) {
    operation(args.operationId);
    const fingerprint = this.fingerprint(method, args);
    const result = await this.repository.transaction(projectId, async state => {
      check(state, 'PROJECT_NOT_FOUND', '项目不存在', {}, 404);
      const prior = this.cached(state, args.operationId, fingerprint);
      if (prior) return { value: { ...prior, duplicate: true } };
      const value = await update(state);
      state.operations[args.operationId] = { fingerprint, result: value };
      // IDs are retained with the project so retried imports cannot silently duplicate later.
      state.commits.push({ operationId: args.operationId, method, at: now(), datasetId: value.datasetId, revision: value.revision });
      state.commits = state.commits.slice(-100);
      return { document: state, value };
    });
    if (!result.duplicate) this.emit('changed', { projectId, datasetId: result.datasetId, revision: result.revision, operationId: args.operationId, originViewId: args.viewId ?? null });
    return result;
  }
  version(dataset, revision) {
    expectedRevision(revision);
    check(dataset.revision === revision, 'VERSION_CONFLICT', '分析已更新，请读取最新状态后重新决定修改内容', { expectedRevision: revision, actualRevision: dataset.revision }, 409);
  }
  async prepare(projectId) {
    check(!this.barriers.has(projectId), 'ANALYSIS_BUSY', '另一个分析操作正在等待草稿保存', {}, 409);
    const all = [...this.views.values()].filter(v => v.projectId === projectId);
    const offlineDraft = all.find(v => v.dirty && !this.online(v));
    check(!offlineDraft, 'DRAFT_CONFLICT', '有离线面板包含未保存草稿，请先恢复并保存该草稿', { viewId: offlineDraft?.id }, 409);
    const active = all.filter(v => this.online(v));
    const id = randomUUID();
    let settle;
    const barrier = { id, pending: new Set(active.map(v => v.id)), settled: false, settle: value => { if (!barrier.settled) { barrier.settled = true; settle(value); } } };
    const completion = new Promise(resolve => { settle = resolve; });
    this.barriers.set(projectId, barrier);
    if (!active.length) barrier.settle({ ok: true });
    const timeout = setTimeout(() => barrier.settle({ ok: false, message: '面板未确认草稿已保存；未执行 AI 修改' }), this.prepareTimeoutMs);
    this.emit('prepare', { projectId, barrierId: id, viewIds: [...barrier.pending] });
    const result = await completion;
    clearTimeout(timeout);
    if (!result.ok) { this.release(projectId, id); throw new AnalysisError('DRAFT_CONFLICT', result.message, {}, 409); }
    return id;
  }
  release(projectId, id) {
    if (this.barriers.get(projectId)?.id !== id) return;
    this.barriers.delete(projectId); this.emit('release', { projectId, barrierId: id });
  }
  async aiWrite(method, args, update) {
    const state = await this.read(args.projectId);
    const prior = this.cached(state, operation(args.operationId), this.fingerprint(method, args));
    if (prior) return { ...prior, duplicate: true };
    const barrierId = await this.prepare(args.projectId);
    try { return await this.write(args.projectId, method, args, update); }
    finally { this.release(args.projectId, barrierId); }
  }
  normalizeRows(input, format, columnTypes) { return normalizeDataset(input, format, value => this.engine.parseCsv(value), columnTypes); }
  async queryDataset(dataset, payload, { maximum = 100000 } = {}) {
    validatePayload('query', { query: payload });
    const limit = Math.min(payload.limit || maximum, maximum);
    let rows;
    try { rows = await this.engine.query(copy(dataset.rows), { ...payload, limit: limit + 1 }); }
    catch (error) { if (error.code && error.details) throw error; throw new AnalysisError('INVALID_QUERY', error.message); }
    const hasMore = rows.length > limit, offset = payload.offset ?? 0;
    rows = rows.slice(0, limit);
    return { datasetId: dataset.id, datasetVersion: dataset.datasetVersion, rows, limit, offset, returnedRowCount: rows.length, hasMore, nextOffset: hasMore ? offset + rows.length : null };
  }
  async call(method, args = {}, { signal } = {}) {
    signal?.throwIfAborted();
    object(args);
    // Reject malformed intent before prepare can flush a user's manual draft.
    validatePayload(method,args);
    validateToolkit(method,args);
    if (method === 'capabilities') return capabilities(args.topic);
    if (method === 'projects') return [...this.projects.values()];
    if (method === 'view.register') {
      if (args.sessionId !== undefined) text(args.sessionId, 'sessionId');
      await this.read(args.projectId);
      check(!this.barriers.has(args.projectId), 'ANALYSIS_BUSY', '正在同步分析状态，请稍后重新打开面板', {}, 409);
      const resumed = args.resume && this.views.get(args.resume.viewId);
      if (resumed && resumed.token === args.resume.viewToken && resumed.projectId === args.projectId) {
        resumed.online = true; resumed.lastSeen = Date.now(); resumed.sessionId = args.sessionId ?? resumed.sessionId ?? null;
        return { ...this.publicView(resumed), viewToken: resumed.token };
      }
      const view = { id: randomUUID(), token: randomUUID(), projectId: args.projectId, datasetId: args.datasetId ?? null, chartId: null, dirty: false, draftSequence: 0, savedRevision: null, displayedRevision: null, renderStatus: 'idle', error: null, lastSeen: Date.now(), online: true };
      view.sessionId = args.sessionId ?? null;
      this.views.set(view.id, view); return { ...this.publicView(view), viewToken: view.token };
    }
    if (method.startsWith('view.')) {
      const v = this.view(args.viewId, args.viewToken);
      if (method === 'view.report') {
        if (args.sessionId !== undefined) { text(args.sessionId, 'sessionId'); v.sessionId = args.sessionId; }
        const state = await this.read(v.projectId);
        if (args.datasetId) this.dataset(state, args.datasetId);
        if (Number.isSafeInteger(args.draftSequence) && args.draftSequence < v.draftSequence) return this.publicView(v);
        for (const key of ['datasetId', 'chartId', 'dirty', 'pendingInput', 'draftSequence', 'savedRevision', 'displayedRevision', 'renderStatus', 'error']) if (key in args) v[key] = copy(args[key]);
        v.online = true; v.lastSeen = Date.now(); return this.publicView(v);
      }
      if (method === 'view.ack') {
        const barrier = this.barriers.get(v.projectId);
        check(barrier?.id === args.barrierId && barrier.pending.has(v.id), 'STALE_PREPARE', '草稿确认请求已经失效', {}, 409);
        v.lastSeen = Date.now();
        if (!args.ok || v.dirty || v.pendingInput) barrier.settle({ ok: false, message: args.message || '面板仍有未保存修改' });
        else { barrier.pending.delete(v.id); if (!barrier.pending.size) barrier.settle({ ok: true }); }
        return { acknowledged: true };
      }
      if (method === 'view.close') {
        v.online = false;
        const barrier = this.barriers.get(v.projectId);
        if (barrier?.pending.has(v.id)) barrier.settle({ ok: false, message: '面板在草稿确认期间关闭' });
        if (!v.dirty) this.views.delete(v.id);
        return { closed: true, dirty: v.dirty };
      }
      throw new AnalysisError('UNKNOWN_METHOD', '未知面板操作');
    }
    const state = await this.read(args.projectId);
    if (method === 'state') return { project: this.projects.get(args.projectId), datasets: Object.values(state.datasets).map(datasetSummary), views: [...this.views.values()].filter(v => v.projectId === args.projectId && (!args.viewId || v.id === args.viewId)).map(v => this.publicView(v)), commits: state.commits.slice(-10) };
    if (method === 'datasets') return Object.values(state.datasets).map(datasetSummary);
    if (method === 'import') {
      const parsed = this.normalizeRows(args.content ?? args.rows, args.format ?? 'json', args.columnTypes);
      const name = text(args.name, '数据集名称');
      return this.write(args.projectId, method, args, doc => {
        signal?.throwIfAborted();
        const id = `ds_${randomUUID()}`;
        const first = this.engine.createChart({ x: [], name: '图表 1' }, parsed.fields, `chart_${randomUUID()}`);
        const d = { id, name, datasetVersion: 1, revision: 1, ...parsed, charts: [first] };
        doc.datasets[id] = d;
        return { datasetId: id, ...datasetSummary(d), saveStatus: 'saved', viewStatus: 'not_open' };
      });
    }
    if (method === 'open') {
      check(!args.chartId || args.datasetId, 'INVALID_ARGUMENT', '定位图表需要 datasetId');
      if (args.datasetId) {
        const d = this.dataset(state, args.datasetId);
        if (args.chartId) check(d.charts.some(c => c.chart.visId === args.chartId), 'CHART_NOT_FOUND', '图表不存在', {}, 404);
      }
      const active = [...this.views.values()].filter(v => v.projectId === args.projectId && this.online(v));
      if (args.viewId) check(active.some(v => v.id === args.viewId), 'VIEW_NOT_FOUND', '目标面板未在线或不属于当前项目', {}, 409);
      check(args.viewId || active.length < 2, 'VIEW_AMBIGUOUS', '存在多个分析面板，请指定 viewId', { viewIds: active.map(v => v.id) }, 409);
      const requestId = randomUUID();
      this.emit('open', { ...args, requestId, targetViewId: args.viewId ?? active[0]?.id ?? null });
      return { requestId, openStatus: 'requested', viewId: args.viewId ?? active[0]?.id ?? null, note: '请求已发出；请通过 analysis_get_state 确认面板和显示版本' };
    }
    const dataset = this.dataset(state, args.datasetId);
    if (method === 'document') return { ...datasetSummary(dataset), charts: copy(dataset.charts) };
    if (method === 'export') return { format: 'dsh-analysis-export-v1', dataset: copy(dataset) };
    if (method === 'chart.validate') return validateChart(this, dataset, args);
    if (method === 'chart.data') return readChartData(this, dataset, args);
    if (method === 'inspect') return { ...datasetSummary(dataset), fields: dataset.fields.map(f => ({ ...f, missing: dataset.rows.filter(r => r[f.fid] === null).length, sample: dataset.rows.slice(0, 5).map(r => r[f.fid]) })) };
    if (method === 'query') {
      if (args.datasetVersion !== undefined) check(args.datasetVersion === dataset.datasetVersion, 'DATASET_VERSION_CONFLICT', '数据版本不匹配', {}, 409);
      return this.queryDataset(dataset, args.query);
    }
    if (method === 'commit') {
      const v = this.view(args.viewId, args.viewToken);
      check(v.projectId === args.projectId, 'VIEW_PROJECT_MISMATCH', '面板与项目不匹配', {}, 409);
      const barrier = this.barriers.get(args.projectId);
      check(!barrier || barrier.id === args.barrierId && barrier.pending.has(v.id), 'ANALYSIS_BUSY', '分析正在等待其他面板确认，请稍后保存', {}, 409);
      check(Array.isArray(args.histories) && args.histories.length > 0 && args.histories.length <= 100, 'INVALID_CHARTS', '图表数量必须为 1 到 100');
      const result = await this.write(args.projectId, method, args, doc => {
        const d = this.dataset(doc, args.datasetId); this.version(d, args.expectedRevision);
        const charts = args.histories.map(history => {
          check(typeof history === 'string' && history.length > 0 && history.length <= 2000000, 'INVALID_HISTORY', '图表历史格式错误或超过 2 MB');
          const chart = this.chartOperation(() => this.engine.validateHistory(history));
          check(chart && typeof chart.visId === 'string' && chart.encodings && chart.config && chart.layout, 'INVALID_CHART', '图表状态不完整');
          return { history, chart };
        });
        check(new Set(charts.map(c => c.chart.visId)).size === charts.length, 'DUPLICATE_CHART', '图表 ID 重复');
        d.charts = charts; d.revision++;
        if (args.fields) {
          check(Array.isArray(args.fields) && args.fields.every(f => f && typeof f.name === 'string' && ['nominal','ordinal','quantitative','temporal'].includes(f.semanticType) && ['measure','dimension'].includes(f.analyticType)), 'INVALID_FIELDS', '字段元数据格式错误');
          check(JSON.stringify(args.fields.map(f => f.fid)) === JSON.stringify(d.fields.map(f => f.fid)), 'INVALID_FIELDS', '字段 ID 和顺序不能改变');
          d.fields = copy(args.fields);
        }
        return { datasetId: d.id, revision: d.revision, operationId: args.operationId, saveStatus: 'saved' };
      });
      v.savedRevision = result.revision; v.lastSeen = Date.now();
      return result;
    }
    if (method === 'create' || method === 'update') {
      expectedRevision(args.expectedRevision);
      return this.aiWrite(method, args, doc => {
        signal?.throwIfAborted();
        const d = this.dataset(doc, args.datasetId); this.version(d, args.expectedRevision);
        let entry;
        if (method === 'create') {
          check(d.charts.length < 100, 'CHART_LIMIT', '单个数据集最多 100 张图表');
          entry = this.chartOperation(() => this.engine.createChart(object(args.spec, 'spec'), d.fields, `chart_${randomUUID()}`));
          this.chartOperation(() => this.engine.validateHistory(entry.history)); d.charts.push(entry);
        } else {
          const index = d.charts.findIndex(c => c.chart.visId === args.chartId);
          check(index >= 0, 'CHART_NOT_FOUND', '图表不存在', {}, 404);
          entry = this.chartOperation(() => this.engine.updateChart(d.charts[index].history, object(args.changes, 'changes'), d.fields));
          this.chartOperation(() => this.engine.validateHistory(entry.history)); d.charts[index] = entry;
        }
        d.revision++;
        return { datasetId: d.id, chartId: entry.chart.visId, revision: d.revision, operationId: args.operationId, saveStatus: 'saved', viewStatus: [...this.views.values()].some(v => v.projectId === args.projectId && this.online(v)) ? 'pending' : 'not_open' };
      });
    }
    throw new AnalysisError('UNKNOWN_METHOD', `未知操作: ${method}`, {}, 404);
  }
}
