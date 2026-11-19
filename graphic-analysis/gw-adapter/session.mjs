import { API_PREFIX, AnalysisError } from '../../analysis-contracts/index.mjs';
import { createEventChannel } from './events.mjs';
import { recoverView } from './view-recovery.mjs';

export class AnalysisClient {
  constructor(base = API_PREFIX, events) { this.base = base; this.events = events; }
  async call(method, args = {}) {
    let response;
    try {
      response = await fetch(`${this.base}/rpc`, { method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(30000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, args }) });
    } catch (error) {
      if (error.name === 'TimeoutError') throw new AnalysisError('REQUEST_TIMEOUT', '分析请求超时，请检查连接后重试');
      throw error;
    }
    const result = await response.json();
    if (!result.ok) throw new AnalysisError(result.error.code, result.error.message, result.error.details, response.status);
    return result.value;
  }
  subscribe(listener) {
    this.events ??= createEventChannel(`${this.base}/events`);
    return this.events.subscribe(listener);
  }
  subscribeStatus(listener) {
    this.events ??= createEventChannel(`${this.base}/events`);
    return this.events.subscribeStatus(listener);
  }
}

/** Ordinary state/data boundary: no React objects, GW stores, or DSH objects cross it. */
export class EditorSession {
  constructor({ client, projectId, sessionId, storage = globalThis.localStorage, sessionStorage = globalThis.sessionStorage, autosaveMs = 650, onState = () => {}, onDocument = () => {}, setLocked = () => {} }) {
    Object.assign(this, { client, projectId, sessionId, storage, sessionStorage, autosaveMs, onState, onDocument, setLocked });
    this.state = { datasetId: null, revision: null, dirty: false, renderStatus: 'idle', displayedRevision: null, chartId: null, error: null, draftSequence: 0, locked: false };
    this.ownOperations = new Set(); this.loaded = null; this.draft = null; this.closed = false; this.lockHolds = 0;
    this.initializing = true;
    this.ready = new Promise(resolve => { this.readyResolve = resolve; });
  }
  credentials() { return { viewId: this.view?.id, viewToken: this.view?.viewToken }; }
  args(extra = {}) { return { projectId: this.projectId, ...this.credentials(), ...extra }; }
  notify() { this.onState({ ...this.state }); }
  activate() { this.initializing = false; this.readyResolve(); }
  async start() {
    const resume = JSON.parse(this.sessionStorage.getItem(`analysis-view:${this.projectId}`) || 'null');
    this.view = await this.client.call('view.register', { projectId: this.projectId, sessionId: this.sessionId, resume });
    if (this.closed) { await this.client.call('view.close', this.credentials()).catch(() => {}); return this; }
    this.state.draftSequence = this.view.draftSequence ?? 0;
    this.draftOwner = resume?.draftOwner ?? resume?.viewId ?? this.view.id;
    this.sessionStorage.setItem(`analysis-view:${this.projectId}`, JSON.stringify({ ...this.credentials(), draftOwner:this.draftOwner }));
    this.unsubscribe = this.client.subscribe(event => { void this.event(event).catch(error => this.fail(error)); });
    this.heartbeat = setInterval(() => { if (!this.initializing) void this.report().catch(() => {}); }, 10000);
    return this;
  }
  key(datasetId = this.state.datasetId) { return `analysis-draft:${this.projectId}:${datasetId}:${this.draftOwner}`; }
  selectionKey() { return `analysis-selection:${this.projectId}`; }
  lock(value) { this.state.locked = value; this.setLocked(value); this.notify(); }
  fail(error) { this.state.error = { code: error.code ?? 'CLIENT_ERROR', message: error.message }; this.notify(); }
  persistDraft() {
    if (!this.draft) return;
    this.storage.setItem(this.key(), JSON.stringify({ ...this.draft, expectedRevision: this.state.revision }));
  }
  async report() {
    if (!this.view) return;
    const send = () => this.client.call('view.report', { ...this.credentials(), sessionId:this.sessionId, datasetId: this.state.datasetId, chartId: this.state.chartId, dirty: this.state.dirty, pendingInput: this.state.pendingInput ?? false, draftSequence: this.state.draftSequence, savedRevision: this.state.revision, displayedRevision: this.state.displayedRevision, renderStatus: this.state.renderStatus, error: this.state.error });
    const failedViewId=this.view.id;
    try { await send(); }
    catch(error) {
      if(error.code!=='VIEW_NOT_FOUND'||this.closed)throw error;
      await recoverView(this,failedViewId);
      if(!this.closed){await send();if(!this.state.dirty)await this.refresh();}
    }
  }
  async bindSession(sessionId) {
    this.sessionId = sessionId;
    if (this.view && !this.closed) await this.report();
  }
  async choose(datasetId, chartId) {
    if (this.state.locked) throw new AnalysisError('ANALYSIS_BUSY', '正在同步，请稍后切换');
    await this.flush();
    const document = await this.client.call('document', { projectId: this.projectId, datasetId });
    if (this.closed) return;
    this.loaded = document; this.draft = null;
    const selected = document.charts.find(c => c.chart.visId === chartId)?.chart.visId ?? document.charts[0]?.chart.visId;
    this.state = { ...this.state, datasetId, revision: document.revision, dirty: false, error: null, displayedRevision: null, renderStatus: 'loading', chartId: selected };
    const savedDraft = this.storage.getItem(this.key());
    if (savedDraft) {
      try {
        const draft = JSON.parse(savedDraft);
        if (draft.expectedRevision !== document.revision) {
          this.draft = draft; this.state.dirty = true;
          this.state.error = { code: 'DRAFT_CONFLICT', message: '存在未保存草稿，但服务端已更新。请导出草稿备份，或明确放弃草稿后加载最新版本。' };
        } else {
          this.draft = draft; this.state.dirty = true;
          this.onDocument({ ...document, charts: draft.histories.map(history => ({ history })), fields: draft.fields ?? document.fields }, this.state.chartId);
        }
      } catch (error) { this.state.dirty = true; this.state.error = { code: 'DRAFT_UNREADABLE', message: '本地草稿无法读取，已保留原始内容，请先导出备份。' }; }
    }
    if (!this.state.dirty || this.state.error) this.onDocument(document, this.state.chartId);
    this.storage.setItem(this.selectionKey(), JSON.stringify({ datasetId, chartId: this.state.chartId }));
    this.activate(); this.notify(); await this.report();
    if (this.draft && !this.state.error) this.scheduleSave();
  }
  attach(bridge) {
    this.bridge = bridge;
    const histories = this.draft && !this.state.error ? this.draft.histories : this.loaded?.charts.map(c => c.history);
    if (histories) bridge.load(histories, this.state.chartId);
  }
  changed(snapshot) {
    if (this.closed || !this.loaded) return;
    this.state.chartId = snapshot.chartId;
    this.storage.setItem(this.selectionKey(), JSON.stringify({ datasetId: this.state.datasetId, chartId: snapshot.chartId }));
    const baseline = this.draft?.histories ?? this.loaded.charts.map(c => c.history);
    if (JSON.stringify(snapshot.histories) !== JSON.stringify(baseline)) {
      if (this.state.locked) { this.fail(new AnalysisError('DRAFT_CONFLICT', '同步期间检测到新的手动编辑，已保留草稿')); }
      this.draft = { histories: snapshot.histories, fields: this.draft?.fields ?? this.loaded.fields };
      this.state.dirty = true; this.state.draftSequence++; this.state.displayedRevision = null;
      try { this.persistDraft(); } catch (error) { this.fail(error); }
      this.scheduleSave();
    }
    this.notify(); void this.report().catch(error => this.fail(error));
  }
  changeMeta(fid, patch) {
    const snapshot = this.bridge.snapshot();
    const fields = (this.draft?.fields ?? this.loaded.fields).map(f => f.fid === fid ? { ...f, ...patch, fid: f.fid } : f);
    this.draft = { histories: snapshot.histories, fields };
    this.state.dirty = true; this.state.draftSequence++; this.persistDraft(); this.notify(); this.scheduleSave();
    return fields;
  }
  scheduleSave() {
    clearTimeout(this.saveTimer);
    if (this.state.locked || this.state.error?.code === 'DRAFT_CONFLICT' || this.state.error?.code === 'VERSION_CONFLICT') return;
    this.saveTimer = setTimeout(() => { void this.flush().catch(error => this.fail(error)); }, this.autosaveMs);
  }
  async flush() {
    clearTimeout(this.saveTimer);
    if(this.recovery)await this.recovery;
    if (this.saving) { await this.saving; if (!this.state.dirty) return; }
    if (!this.state.dirty) return;
    if (['DRAFT_CONFLICT', 'VERSION_CONFLICT', 'DRAFT_UNREADABLE'].includes(this.state.error?.code)) throw new AnalysisError(this.state.error.code, this.state.error.message);
    this.saving = this.saveLoop();
    try { await this.saving; } finally { this.saving = null; }
  }
  async saveLoop() {
    while (this.state.dirty && this.draft) {
      const sequence = this.state.draftSequence;
      const draft = structuredClone(this.draft);
      const request = this.pendingRequest ?? { ...this.args(), datasetId: this.state.datasetId, expectedRevision: this.state.revision, operationId: crypto.randomUUID(), histories: draft.histories, fields: draft.fields };
      this.pendingRequest = request; this.ownOperations.add(request.operationId);
      try {
        let result;
        try { result = await this.client.call('commit', { ...request, barrierId: this.barrierId }); }
        catch(error) {
          if(error.code!=='VIEW_NOT_FOUND'||this.closed)throw error;
          await recoverView(this,request.viewId);
          if(this.closed)throw error;
          if(['DRAFT_CONFLICT','VERSION_CONFLICT'].includes(this.state.error?.code))throw new AnalysisError(this.state.error.code,this.state.error.message);
          Object.assign(request,this.credentials());
          result=await this.client.call('commit',{...request,barrierId:this.barrierId});
        }
        this.state.revision = result.revision;
        this.loaded = { ...this.loaded, revision: result.revision, fields: request.fields, charts: request.histories.map(history => ({ history })) };
        this.pendingRequest = null;
        if (sequence === this.state.draftSequence && JSON.stringify(this.draft.histories) === JSON.stringify(request.histories) && JSON.stringify(this.draft.fields) === JSON.stringify(request.fields)) {
          this.state.dirty = false; this.draft = null; this.storage.removeItem(this.key());
          if (this.state.renderStatus === 'idle') this.state.displayedRevision = result.revision;
        } else this.persistDraft();
        this.state.error = null; this.notify(); await this.report();
      } catch (error) {
        if (error.code === 'ANALYSIS_BUSY' && this.barrierId && request.barrierId !== this.barrierId) { request.barrierId = this.barrierId; continue; }
        if (error.code === 'VERSION_CONFLICT') this.pendingRequest = null;
        this.fail(error); await this.report().catch(() => {}); throw error;
      }
    }
  }
  async refresh() {
    if (!this.state.datasetId || this.closed) return;
    const sequence = this.state.draftSequence;
    const document = await this.client.call('document', { projectId: this.projectId, datasetId: this.state.datasetId });
    if (this.closed || this.state.dirty || sequence !== this.state.draftSequence) return;
    if (document.revision <= this.state.revision) return;
    this.loaded = document; this.state.revision = document.revision; this.state.error = null;
    if (!document.charts.some(c => c.chart.visId === this.state.chartId)) this.state.chartId = document.charts[0]?.chart.visId ?? null;
    this.state.displayedRevision = null; this.state.renderStatus = 'loading';
    this.onDocument(document, this.state.chartId);
    this.bridge?.load(document.charts.map(c => c.history), this.state.chartId);
    this.notify(); await this.report();
  }
  rendered(status) {
    if (this.closed || this.state.renderStatus === status) return;
    this.state.renderStatus = status;
    if (status === 'idle' && !this.state.dirty) this.state.displayedRevision = this.state.revision;
    if (status === 'computing' || status === 'rendering' || status === 'error') this.state.displayedRevision = null;
    this.notify(); void this.report().catch(() => {});
  }
  pendingInput(value) {
    if (this.closed || this.state.pendingInput === value) return;
    this.state.pendingInput = value; this.notify(); void this.report().catch(() => {});
  }
  async event(event) {
    if (this.closed) return;
    if (event.type === 'connected') {
      await this.ready; if (this.closed) return;
      // A release can have occurred while disconnected. Do not leave the editor locked forever.
      if (this.state.locked && Array.isArray(event.barriers) && !event.barriers.some(b => b.projectId === this.projectId && b.barrierId === this.barrierId)) {
        this.barrierId = null; this.lock(false);
      }
      await this.report();
      if (!this.state.locked) { if (this.state.dirty) this.scheduleSave(); else await this.refresh(); }
      return;
    }
    if (event.projectId !== this.projectId) return;
    if (event.type === 'prepare' && event.viewIds.includes(this.view?.id)) {
      await this.ready;
      if (this.closed) return;
      this.barrierId = event.barrierId; this.lock(true);
      try {
        if (this.bridge?.hasPendingInput()) throw new AnalysisError('DRAFT_CONFLICT', '请先确认或取消 Graphic Walker 中正在编辑的对话框，再进行 AI 修改');
        await this.flush(); await this.report();
        await this.client.call('view.ack', { ...this.credentials(), barrierId: event.barrierId, ok: !this.state.dirty });
      } catch (error) {
        await this.client.call('view.ack', { ...this.credentials(), barrierId: event.barrierId, ok: false, message: error.message }).catch(() => {});
      }
    } else if (event.type === 'release' && this.barrierId === event.barrierId) {
      this.barrierId = null; this.lock(false);
      if (!this.state.dirty) await this.refresh(); else this.scheduleSave();
    } else if (event.type === 'changed' && event.datasetId === this.state.datasetId && !this.ownOperations.has(event.operationId)) {
      if (this.state.dirty) this.fail(new AnalysisError('VERSION_CONFLICT', '服务端已有新版本，当前草稿已保留；请先处理冲突'));
      else if (!this.state.locked) await this.refresh();
    } else if (event.type === 'open' && (!event.targetViewId || event.targetViewId === this.view?.id) && event.datasetId) {
      if (event.datasetId === this.state.datasetId && event.chartId) {
        // The create response can arrive before the release-triggered refresh finishes.
        // Load the chart before selecting it; refresh still preserves local drafts.
        await this.refresh();
        this.bridge?.select(event.chartId);
      }
      else await this.choose(event.datasetId, event.chartId);
    }
  }
  async discardDraft() {
    if (this.state.locked) throw new AnalysisError('ANALYSIS_BUSY', '同步期间不能丢弃草稿');
    this.storage.removeItem(this.key()); this.state.dirty = false; this.draft = null; this.pendingRequest = null; this.state.error = null;
    const id = this.state.datasetId; this.state.revision = null; await this.choose(id);
    this.bridge?.load(this.loaded.charts.map(c => c.history), this.state.chartId);
  }
  async close() {
    if (this.closed) return;
    this.closed = true; clearTimeout(this.saveTimer); clearInterval(this.heartbeat); this.unsubscribe?.();
    this.readyResolve();
    try { await this.flush(); } catch {}
    await this.report().catch(() => {});
    await this.client.call('view.close', this.credentials()).catch(() => {});
  }
}
