import { parentPort, workerData } from 'node:worker_threads';
import { inspectWorkbook, importSheet, exportWorkbook } from './excel.mjs';
try {
  const { method, payload } = workerData;
  const value = method === 'inspect' ? inspectWorkbook(payload.bytes, payload.options) : method === 'import' ? importSheet(payload.bytes, payload.options) : method === 'export' ? exportWorkbook(payload) : (() => { throw new Error('未知文件操作'); })();
  parentPort.postMessage({ ok: true, value });
} catch (error) { parentPort.postMessage({ ok: false, error: { code: error.code ?? 'FILE_PROCESSING_FAILED', message: error.message, details: error.details ?? {} } }); }
