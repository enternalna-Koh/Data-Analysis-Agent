import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import engine from '../graphic-analysis/dist/engine.cjs';
import { AnalysisError } from '../analysis-contracts/index.mjs';
import { AnalysisService } from '../graphic-analysis/service/analysis-service.mjs';
import { FileService } from '../graphic-analysis/service/file-service.mjs';
import { createAnalysisTools } from '../graphic-analysis/dsh-adapter/tools.mjs';
import { createSessionAttachmentResolver } from '../graphic-analysis/dsh-adapter/session-attachments.mjs';
import { createProjectAttachments } from '../graphic-analysis/dsh-adapter/project-attachments.mjs';
import { createSharedFileBridge } from '../data-platform/integration/file-bridge.mjs';
import { validateUpload } from '../data-platform/files.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function workbook(amount = 12) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['订单号', '日期', '金额'], ['00123', '2026-01-01', amount], ['00456', '2026-02-01', 8],
  ]), '销售');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['说明'], ['仅用于测试']]), '说明');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

/** Mock only the authenticated persistence API; parser, import service and adapters are real. */
function persistentFiles(analysis) {
  const records = new Map(), datasets = new Map();
  let uploadCalls = 0;
  return {
    records, datasets, get uploadCalls() { return uploadCalls; },
    async uploadFile(workspaceId, filename, bytes) {
      await analysis.read(workspaceId);
      const validated = validateUpload(filename, bytes); uploadCalls++;
      const prior = [...records.values()].find(r => r.workspaceId === workspaceId && r.filename === validated.filename && r.sha256 === validated.sha256);
      if (prior) return { fileId: prior.id, workspaceId, filename: prior.filename, sha256: prior.sha256, sizeBytes: prior.sizeBytes, version: 1, idempotent: true };
      const id = `file_${randomUUID().replaceAll('-', '')}`;
      const record = { id, workspaceId, filename: validated.filename, name: validated.filename, sizeBytes: bytes.length, sha256: validated.sha256, version: 1, status: 'ready', bytes: Buffer.from(bytes) };
      records.set(id, record);
      return { fileId: id, workspaceId, filename: record.filename, sha256: record.sha256, sizeBytes: record.sizeBytes, version: 1 };
    },
    async listFiles(workspaceId) {
      await analysis.read(workspaceId);
      return [...records.values()].filter(r => r.workspaceId === workspaceId).map(({ bytes, ...metadata }) => metadata);
    },
    async readFile(workspaceId, fileId) {
      await analysis.read(workspaceId);
      const record = records.get(fileId);
      if (!record || record.workspaceId !== workspaceId) throw new AnalysisError('FILE_NOT_FOUND', '文件不属于当前项目', {}, 404);
      const { bytes, ...file } = record;
      return { file, bytes: Buffer.from(bytes) };
    },
    async listDatasets(workspaceId) { return [...datasets.values()].filter(d => d.workspaceId === workspaceId); },
    async ingestDataset(payload) {
      await analysis.read(payload.workspaceId);
      const old = [...datasets.values()].find(d => d.operationId === payload.operationId);
      if (old) return old;
      const id = `ds_${randomUUID().replaceAll('-', '')}`;
      const result = { ...payload, id, datasetId: id, currentVersion: 1, datasetVersion: 1, rowCount: payload.rows.length, status: 'ready' };
      datasets.set(id, result); return result;
    },
  };
}

async function fixture(t, uploads = [{ filename: '聊天销售.xlsx', bytes: workbook() }]) {
  await mkdir(resolve('.runtime'), { recursive: true });
  const directory = await mkdtemp(resolve('.runtime/chat-project-files-test-'));
  const cwd = join(directory, 'session', 'nested'); await mkdir(cwd, { recursive: true });
  const analysis = new AnalysisService({ directory: join(directory, 'analysis'), engine });
  const project = await analysis.initialize(cwd);
  const shared = persistentFiles(analysis);
  const stored = new Map();
  const events = [];
  const current = { header: { id: `test-${randomUUID()}`, cwd, isSeeded: false }, snapshotEvents: () => events };
  const sessions = new Map([[current.header.id, current]]);
  const refKey = ref => `${ref.attachmentId}:${ref.name}`;
  let attachmentReads = 0;
  for (const upload of uploads) {
    const ref = { attachmentId: `sha256:${sha(upload.bytes)}`, name: upload.filename, bytes: upload.bytes.length };
    stored.set(refKey(ref), upload.bytes);
    events.push({ seq: events.length, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] } });
  }
  const nativeAttachments = {
    fileHostPath: ref => join(directory, 'host-attachments', ref.attachmentId.slice(7), ref.name),
    async *readFileStream(ref) {
      attachmentReads++; const bytes = stored.get(refKey(ref));
      if (!bytes) throw new AnalysisError('ATTACHMENT_NOT_FOUND', '附件不存在');
      yield bytes;
    },
  };
  const resolver = createSessionAttachmentResolver({ attachments: nativeAttachments, sessions });
  const fileServices = [];
  t.after(() => { for (const service of fileServices) service.dispose(); });
  class HarnessError extends Error { constructor(message, code) { super(message); this.code = code; } }
  function runtime() {
    const files = new FileService({ analysis }); fileServices.push(files);
    const bridge = createSharedFileBridge({ files, analysis, shared });
    const gateway = { files: bridge, project: path => analysis.ensureProject(path), call: (...args) => analysis.call(...args) };
    const attachments = createProjectAttachments({ resolver, project: gateway.project, files: bridge });
    gateway.attachments = attachments;
    gateway.beforeTool = exec => attachments.sync(exec.agent.session, { signal: exec.signal });
    const tools = createAnalysisTools(gateway, cwd, { defineTool: value => value, HarnessError });
    return { files, bridge, attachments, invoke: (name, args = {}, selectedSession = current) => tools.find(tool => tool.name === name).execute(args, { agent: { session: selectedSession } }) };
  }
  return { directory, cwd, analysis, project, shared, current, events, sessions, stored, nativeAttachments, resolver, runtime, get attachmentReads() { return attachmentReads; } };
}

test('accepted XLSX chat upload is archived automatically and persistent file ID previews/imports through source tools', async t => {
  const f = await fixture(t); const r = f.runtime();
  const listed = await r.invoke('analysis_list_files');
  assert.equal(listed.files.length, 1);
  const file = listed.files[0]; assert.match(file.fileId, /^file_[a-f0-9]{32}$/); assert.equal(file.persistent, true);
  assert.equal(file.filename, '聊天销售.xlsx'); assert.equal(file.sha256, sha(workbook()));
  assert.deepEqual((await f.shared.readFile(f.project.id, file.fileId)).bytes, workbook());
  const sheets = await r.invoke('analysis_preview_file', { fileId: file.fileId });
  assert.equal(sheets.fileId, file.fileId); assert.equal(sheets.persistent, true); assert.equal(sheets.requiresSheet, true); assert.equal(sheets.sheets.length, 2);
  const preview = await r.invoke('analysis_preview_file', { fileId: file.fileId, options: { sheet: '销售' } });
  assert.deepEqual(preview.rows.map(row => row.金额), [12, 8]); assert.equal(preview.rows[0].订单号, '00123');
  const args = { fileId: file.fileId, name: '聊天销售分析', options: { sheet: '销售' }, operationId: randomUUID() };
  const imported = await r.invoke('analysis_import', args);
  assert.equal(imported.rowCount, 2); assert.equal(imported.source.sha256, file.sha256);
  const exported = await f.analysis.call('export', { projectId: f.project.id, datasetId: imported.id });
  assert.deepEqual(exported.dataset.rows.map(row => row.f3), [12, 8]); assert.equal(exported.dataset.rows[0].f1, '00123');
  assert.equal(f.shared.datasets.size, 1); assert.equal(imported.shared.fileId, file.fileId);
  const repeated = await r.invoke('analysis_import', args);
  assert.equal(repeated.duplicate, true); assert.equal(f.shared.datasets.size, 1);
});

test('project file survives expired temporary cache and new bridge/archive instances with a different session', async t => {
  const f = await fixture(t); const first = f.runtime();
  const fileId = (await first.invoke('analysis_list_files')).files[0].fileId;
  await first.invoke('analysis_preview_file', { fileId, options: { sheet: '销售' } });
  for (const entry of first.files.files.values()) entry.expiresAt = 0;
  first.files.prune(); assert.equal(first.files.files.size, 0);
  assert.equal((await first.invoke('analysis_preview_file', { fileId, options: { sheet: '销售' } })).rows[0].金额, 12);
  first.files.dispose();
  const fresh = f.runtime();
  const newSession = { header: { id: `reopened-${randomUUID()}`, cwd: f.cwd, isSeeded: false }, snapshotEvents: () => [] }; f.sessions.set(newSession.header.id, newSession);
  const preview = await fresh.invoke('analysis_preview_file', { fileId, options: { sheet: '销售' } }, newSession);
  assert.equal(preview.fileId, fileId); assert.equal(preview.rows[0].订单号, '00123');
  assert.equal(f.shared.records.size, 1); assert.equal(f.attachmentReads, 1);
});

test('CSV chat upload is persisted and imported by its project file ID', async t => {
  const csv = Buffer.from('category,amount\nA,17\nB,23\n');
  const f = await fixture(t, [{ filename: 'sales.csv', bytes: csv }]); const r = f.runtime();
  const file = (await r.invoke('analysis_list_files')).files[0];
  const result = await r.invoke('analysis_import', { fileId: file.fileId, name: 'CSV 文件分析', operationId: randomUUID() });
  assert.equal(result.rowCount, 2);
  const { dataset } = await f.analysis.call('export', { projectId: f.project.id, datasetId: result.id });
  assert.deepEqual(dataset.rows.map(row => row.f2), [17, 23]);
  assert.deepEqual((await f.shared.readFile(f.project.id, file.fileId)).bytes, csv);
  await assert.rejects(r.invoke('analysis_preview_file', { fileId: file.fileId }), { code: 'INVALID_IMPORT' });
});

test('same filename with different content persists as distinct IDs; ambiguous filename is rejected', async t => {
  const f = await fixture(t, [{ filename: '重复.xlsx', bytes: workbook(12) }, { filename: '重复.xlsx', bytes: workbook(77) }]); const r = f.runtime();
  const files = (await r.invoke('analysis_list_files')).files;
  assert.equal(files.length, 2); assert.notEqual(files[0].fileId, files[1].fileId); assert.notEqual(files[0].sha256, files[1].sha256);
  await assert.rejects(r.invoke('analysis_preview_file', { path: '重复.xlsx', options: { sheet: '销售' } }), { code: 'ATTACHMENT_AMBIGUOUS' });
  const values = [];
  for (const file of files) values.push((await r.invoke('analysis_preview_file', { fileId: file.fileId, options: { sheet: '销售' } })).rows[0].金额);
  assert.deepEqual(values.sort((a, b) => a - b), [12, 77]);
});

test('foreign attachment IDs, arbitrary host paths and other-project file IDs remain unauthorized', async t => {
  const f = await fixture(t); const r = f.runtime();
  const file = (await r.invoke('analysis_list_files')).files[0];
  const foreignId = `sha256:${sha(Buffer.from('foreign'))}`;
  await assert.rejects(r.invoke('analysis_preview_file', { attachmentId: foreignId }), { code: 'ATTACHMENT_NOT_FOUND' });
  const hostFile = join(f.directory, 'outside-workspace.xlsx'); await writeFile(hostFile, workbook());
  await assert.rejects(r.invoke('analysis_preview_file', { path: hostFile }), { code: 'FILE_OUTSIDE_WORKSPACE' });
  const otherCwd = join(f.directory, 'other-project'); await mkdir(otherCwd);
  const other = { header: { id: `other-${randomUUID()}`, cwd: otherCwd, isSeeded: false }, snapshotEvents: () => [] }; f.sessions.set(other.header.id, other);
  await assert.rejects(r.invoke('analysis_preview_file', { fileId: file.fileId }, other), { code: 'FILE_NOT_FOUND' });
  assert.equal((await r.invoke('analysis_list_files', {}, other)).files.length, 0);
});

test('archival is idempotent under concurrent sync, replay and archive-service recreation', async t => {
  const f = await fixture(t); const r = f.runtime();
  const results = await Promise.all([r.attachments.sync(f.current), r.attachments.sync(f.current), r.attachments.sync(f.current)]);
  assert.equal(new Set(results.map(items => items[0].fileId)).size, 1);
  assert.equal(f.shared.records.size, 1); assert.equal(f.shared.uploadCalls, 1); assert.equal(f.attachmentReads, 1);
  await r.attachments.sync(f.current);
  const restarted = f.runtime();
  const after = await restarted.attachments.sync(f.current);
  assert.equal(after[0].fileId, results[0][0].fileId); assert.equal(f.shared.records.size, 1); assert.equal(f.shared.uploadCalls, 1); assert.equal(f.attachmentReads, 1);
});

test('repeated and concurrent persistent previews release only their own temporary parser copies, including failures', async t => {
  const f = await fixture(t); const r = f.runtime();
  const fileId = (await r.invoke('analysis_list_files')).files[0].fileId;
  const legacy = await r.files.upload(f.project.id, '仍在使用的临时上传.xlsx', workbook());
  const assertRetainedOnlyLegacy = () => assert.deepEqual([...r.files.files.keys()], [legacy.fileId]);
  for (let repeat = 0; repeat < 3; repeat++) {
    const previews = await Promise.all([
      r.invoke('analysis_preview_file', { fileId, options: { sheet: '销售' } }),
      r.invoke('analysis_preview_file', { fileId, options: { sheet: '销售' } }),
    ]);
    assert.deepEqual(previews.map(value => value.rows[0].金额), [12, 12]);
    assertRetainedOnlyLegacy();
  }
  const outcomes = await Promise.allSettled([
    r.invoke('analysis_preview_file', { fileId, options: { sheet: '销售' } }),
    r.invoke('analysis_preview_file', { fileId, options: { sheet: '不存在的工作表' } }),
  ]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].status, 'rejected'); assert.equal(outcomes[1].reason.code, 'SHEET_NOT_FOUND');
  assertRetainedOnlyLegacy();
  await assert.rejects(r.invoke('analysis_import', { fileId, name: '失败导入', operationId: randomUUID() }), { code: 'SHEET_REQUIRED' });
  assertRetainedOnlyLegacy();
  assert.equal(f.shared.records.size, 1);
  assert.deepEqual((await f.shared.readFile(f.project.id, fileId)).bytes, workbook());
});
