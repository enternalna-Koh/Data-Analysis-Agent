import { Worker } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import { AnalysisError, check, text, operation } from '../../analysis-contracts/index.mjs';
import { FILE_LIMITS, validateSheetOptions, validateExportOptions } from '../../analysis-contracts/files.mjs';
import { validatePayload } from '../../analysis-contracts/operations.mjs';
import { readChartData } from './chart-tools.mjs';

export class FileService {
  constructor({ analysis, ttlMs = FILE_LIMITS.ttlMs, timeoutMs = 25000 }) {
    this.analysis = analysis; this.ttlMs = ttlMs; this.timeoutMs = timeoutMs; this.files = new Map(); this.jobs = new Set();
    this.timer = setInterval(() => this.prune(), Math.min(ttlMs, 60000)); this.timer.unref();
  }
  prune() { for (const [id, file] of this.files) if (file.expiresAt <= Date.now()) this.files.delete(id); }
  retain(file) {
    this.prune();
    const total = [...this.files.values()].reduce((sum, f) => sum + f.bytes.length, 0);
    check(total + file.bytes.length <= 64 * 1024 * 1024 && this.files.size < 100, 'FILE_CAPACITY', '临时文件空间已满，请等待过期或减少文件大小');
    const fileId = randomUUID(); this.files.set(fileId, { ...file, expiresAt: Date.now() + this.ttlMs });
    return { fileId, filename: file.filename, byteLength: file.bytes.length, expiresAt: new Date(this.files.get(fileId).expiresAt).toISOString() };
  }
  async upload(projectId, filename, bytes) {
    await this.analysis.read(projectId); text(filename, '文件名');
    check(/\.(xlsx|xls)$/i.test(filename), 'UNSUPPORTED_FILE', 'Excel 导入支持 .xlsx / .xls');
    check(bytes.length > 0 && bytes.length <= FILE_LIMITS.bytes, 'FILE_TOO_LARGE', 'Excel 文件不能为空且不能超过 12 MB');
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
    const isOle = bytes.subarray(0,8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]));
    check(/\.xlsx$/i.test(filename) ? isZip : isOle, 'INVALID_EXCEL', '文件内容与扩展名不匹配；请使用真正的 XLSX 或 Excel 97–2003 XLS 文件');
    return this.retain({ projectId, filename: filename.replace(/^.*[\\/]/,''), bytes: Buffer.from(bytes), kind: 'upload', digest: createHash('sha256').update(bytes).digest('hex') });
  }
  async get(projectId, fileId, kind) {
    await this.analysis.read(projectId); this.prune();
    const file = this.files.get(fileId);
    check(file && file.projectId === projectId && file.kind === kind, 'FILE_NOT_FOUND', '文件不存在、已过期或不属于当前项目', {}, 404);
    return file;
  }
  async run(method, payload, signal) {
    signal?.throwIfAborted();
    check(this.jobs.size < 2, 'FILE_BUSY', '正在处理其他文件，请稍后重试', {}, 409);
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../file-adapter/worker.mjs', import.meta.url), { workerData: { method, payload }, resourceLimits: { maxOldGenerationSizeMb: 512 }, execArgv: [] });
      this.jobs.add(worker); let done = false;
      const finish = (error, value) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); this.jobs.delete(worker); void worker.terminate(); error ? reject(error) : resolve(value); };
      const abort = () => finish(signal.reason ?? new AnalysisError('CANCELLED','文件处理已取消'));
      const timer = setTimeout(() => finish(new AnalysisError('FILE_TIMEOUT','文件处理超时，请缩小数据范围')), this.timeoutMs);
      worker.once('message', result => result.ok ? finish(null, result.value) : finish(new AnalysisError(result.error.code, result.error.message, result.error.details)));
      worker.once('error', error => finish(new AnalysisError('FILE_PROCESSING_FAILED', `文件处理失败：${error.message}`)));
      worker.once('exit', code => { if (!done) finish(new AnalysisError('FILE_PROCESSING_FAILED', `文件处理线程提前结束（${code}）`)); });
      signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    });
  }
  async call(method, args, { signal } = {}) {
    if (method === 'file.preview' || method === 'file.import') {
      validateSheetOptions(args.options ?? {});
      const file = await this.get(args.projectId, args.fileId, 'upload');
      if (method === 'file.preview') return { fileId: args.fileId, filename: file.filename, ...(await this.run('inspect', { bytes: file.bytes, options: args.options ?? {} }, signal)) };
      operation(args.operationId); text(args.name, '数据集名称');
      const parsed = await this.run('import', { bytes: file.bytes, options: args.options ?? {} }, signal);
      const value = await this.analysis.call('import', { projectId: args.projectId, name: args.name, rows: parsed.rows, columnTypes: parsed.columnTypes, operationId: args.operationId }, { signal });
      return { ...value, warnings: parsed.warnings, source: { filename: file.filename, sheet: parsed.selectedSheet, sha256: file.digest } };
    }
    check(method === 'file.export', 'UNKNOWN_METHOD', '未知文件方法');
    const { projectId, ...options } = args; validateExportOptions(options);
    const archive = await this.analysis.call('export', { projectId, datasetId: args.datasetId }, { signal });
    const dataset = archive.dataset;
    check(args.datasetVersion === undefined || args.datasetVersion === dataset.datasetVersion, 'VERSION_CONFLICT', '数据版本已改变，请重新读取状态', {}, 409);
    let rows = dataset.rows, columns = dataset.fields.map(f => ({ key: f.fid, name: f.name, type: f.dataType })), chartResult;
    if (args.scope === 'chart') {
      chartResult = await readChartData(this.analysis, dataset, { ...args, limit: FILE_LIMITS.rows, offset: 0 });
      check(!chartResult.hasMore, 'EXPORT_LIMIT', '图表结果超过 100000 行，未生成截断文件');
      rows = chartResult.rows; columns = chartResult.columns;
      check(columns.length > 0, 'EMPTY_EXPORT', '图表没有可导出的字段');
    }
    if (args.scope === 'query') {
      validatePayload('query', { query: args.query });
      check(args.query.limit === undefined && args.query.offset === undefined, 'INVALID_EXPORT', '导出完整查询结果时不要传 limit/offset；请用筛选控制范围');
      const result = await this.analysis.queryDataset(dataset, { ...args.query, limit: FILE_LIMITS.rows + 1 }, { maximum: FILE_LIMITS.rows + 1 });
      rows = result.rows; check(rows.length <= FILE_LIMITS.rows, 'EXPORT_LIMIT', '查询结果超过 100000 行，未生成截断文件');
      const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
      check(keys.length > 0, 'EMPTY_EXPORT', '查询没有返回数据，无法推断导出列');
      columns = keys.map(key => ({ key, name: dataset.fields.find(f => f.fid === key)?.name ?? key }));
    }
    const bytes = Buffer.from(await this.run('export', { columns, rows, sheetName: args.sheetName ?? '数据' }, signal));
    const filename = (args.filename ?? `${dataset.name}.xlsx`).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    check(/\.xlsx$/i.test(filename) && filename.length < 200, 'INVALID_EXPORT', '导出文件名应以 .xlsx 结尾且少于 200 个字符');
    const artifact = this.retain({ projectId, filename, bytes, kind: 'export' });
    return { ...artifact, datasetId: dataset.id, datasetVersion: dataset.datasetVersion, rowCount: rows.length, scope: args.scope ?? 'dataset', ...(chartResult ? { chartId: chartResult.chartId, revision: chartResult.revision, basedOn: 'saved', chartLimit: chartResult.chartLimit, resultKind: chartResult.resultKind } : {}), downloadUrl: `/api/analysis/v1/files/${artifact.fileId}?projectId=${encodeURIComponent(projectId)}` };
  }
  dispose() { clearInterval(this.timer); this.files.clear(); for (const worker of this.jobs) void worker.terminate(); this.jobs.clear(); }
}
