import { parentPort, workerData } from 'node:worker_threads';
import { AnalysisError } from '../../../analysis-contracts/index.mjs';
import { analyzeQuant, profileQuant } from './index.mjs';
import { buildNotebookTables, buildCompactSummary } from './result-format.mjs';

const { method, sources, args, engineResult } = workerData;


try {
  if (method === 'quant.profile') {
    parentPort.postMessage({ ok: true, value: profileQuant(sources.current, args) });
  } else {
    const result = engineResult ?? analyzeQuant(sources, args);
    const summary = buildCompactSummary(result);
    let bytes;
    if (method === 'quant.export') {
      const { exportQuantWorkbook } = await import('./workbook-export.mjs');
      bytes = await exportQuantWorkbook(result, args);
    } else {
      const tables = buildNotebookTables(result);
      bytes = Buffer.from(JSON.stringify({
        format: result.format === 2 ? 2 : 1,
        ...summary,
        tables,
      }));
    }
    parentPort.postMessage({ ok: true, value: { summary, bytes } });
  }
} catch (error) {
  const safe = error instanceof AnalysisError
    ? { code: error.code, message: error.message, details: error.details, status: error.status }
    : { code: 'QUANT_PROCESSING_FAILED', message: '量化文件处理失败，未写入分析结果。', details: {}, status: 500 };
  parentPort.postMessage({ ok: false, error: safe });
}
