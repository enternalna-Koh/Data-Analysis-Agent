const methods = new Set(['report.sources', 'report.generate', 'report.list']);
const filterKeys = ['lines', 'stations', 'instances', 'issues'];

export function workbookSources(value) {
  const seen = new Set();
  return (Array.isArray(value?.files) ? value.files : []).filter(file => {
    if (typeof file?.fileId !== 'string' || !file.fileId || typeof file.filename !== 'string' || !/\.(xlsx|xls)$/i.test(file.filename)) return false;
    if (file.ready === false || (file.status !== undefined && file.status !== 'ready') || seen.has(file.fileId)) return false;
    seen.add(file.fileId);
    return true;
  });
}

export function isReportDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// One value per line preserves punctuation inside the exact alarm description.
export function reportFilters(input = {}) {
  const filters = {};
  for (const key of filterKeys) {
    const values = [...new Set(String(input[key] ?? '').split(/\r?\n/).map(value => value.trim()).filter(Boolean))];
    if (values.length) filters[key] = values;
  }
  return filters;
}

export function reportRequest({projectId, fileId, date, shift, sheet, filters, layout='template'}, files) {
  if (!projectId) throw new Error('请先选择项目。');
  if (!files.some(file => file.fileId === fileId)) throw new Error('请选择当前项目可用的 Excel 原始文件。');
  if (!isReportDate(date)) throw new Error('请选择有效的工作日。');
  if (!['白班', '夜班'].includes(shift)) throw new Error('请选择白班或夜班。');
  if (!['template', 'standard'].includes(layout)) throw new Error('请选择有效的报表格式。');
  const selectedFilters = reportFilters(filters);
  return {projectId, fileId, date, shift, layout, ...(typeof sheet==='string'&&sheet.trim()?{sheet:sheet.trim()}:{}), ...(Object.keys(selectedFilters).length ? {filters:selectedFilters} : {})};
}

// Reports persisted before layout was introduced used the standard generator.
export function reportLayout(report) {
  return report?.layout === 'template' ? 'template' : 'standard';
}

export function reportCoverage(report) {
  if (reportLayout(report) !== 'template') return null;
  const coverage = report?.templateCoverage;
  if (!coverage || ![coverage.matchedRows, coverage.unmatchedRows, coverage.totalRows].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  if (coverage.matchedRows + coverage.unmatchedRows !== coverage.totalRows) return null;
  const added = Object.fromEntries(['addedIssueCount', 'addedStationCount'].filter(key => Number.isSafeInteger(coverage[key]) && coverage[key] >= 0).map(key => [key, coverage[key]]));
  return {matchedRows:coverage.matchedRows, unmatchedRows:coverage.unmatchedRows, totalRows:coverage.totalRows, ...added};
}

export function reportDownload(file) {
  // Downloads use this application's authenticated report route only.
  if (typeof file?.downloadUrl !== 'string' || !/^\/api\/analysis\/v1\/reports\/[A-Za-z0-9_-]+\/(summary|details)\?/.test(file.downloadUrl) || /[\r\n\\]/.test(file.downloadUrl)) return null;
  return {href:file.downloadUrl, filename:typeof file.filename === 'string' ? file.filename : ''};
}

// Fetch in the signed-in page before handing a local blob to the browser.
// Navigation downloads may cross the private hosting gateway's login redirects.
export async function fetchReportDownload(file, {signal,fetchImpl=globalThis.fetch}={}) {
  const download=reportDownload(file);
  if(!download)throw new Error('报表下载地址无效，请刷新历史报表。');
  const timeout=AbortSignal.timeout(60000);
  const response=await fetchImpl(download.href,{credentials:'same-origin',cache:'no-store',signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(response.status===401||response.status===403)throw Object.assign(new Error('登录状态已失效，请重新登录后重试。'),{code:'UNAUTHORIZED'});
  if(!response.ok)throw new Error('报表下载失败，请刷新历史报表后重试。');
  if(!response.headers.get('content-type')?.startsWith('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'))throw new Error('未收到 Excel 文件，请刷新网页并确认登录后重试。');
  const blob=await response.blob();
  if(blob.size===0||(Number.isSafeInteger(file.byteLength)&&file.byteLength>0&&blob.size!==file.byteLength))throw new Error('报表下载不完整，请重新下载。');
  return {...download,blob};
}

export function reportError(error, fallback = '报表操作失败，请稍后重试。') {
  const messages = {
    REPORT_NO_DATA:'所选工作日、班次和筛选条件没有匹配记录，请核对条件。没有生成空报表。',
    REPORT_TIMEOUT:'等待报表生成超时。请先刷新历史报表，确认是否已生成，再重试。',
    NETWORK_ERROR:'连接失败，请检查网络后重试。已填写的条件会保留。',
    UNAUTHORIZED:'登录状态已失效，请重新登录后重试。',
    PROJECT_FILE_NOT_FOUND:'所选文件已不可用，请刷新文件列表后重新选择。',
    FILE_NOT_FOUND:'所选文件已不可用，请刷新文件列表后重新选择。',
    SHEET_REQUIRED:'源文件包含多个工作表，请填写要分析的完整工作表名称后重试。不会自动选择第一张表。',
    REPORT_SHEET_REQUIRED:'源文件包含多个工作表，请填写要分析的完整工作表名称后重试。不会自动选择第一张表。',
    REPORT_INVALID_SOURCE:'此文件不符合报警明细格式，请选择包含工作日、班次、线体、工站、通道、异常描述和停机秒数的原始文件。',
  };
  if (messages[error?.code]) return messages[error.code];
  // Business validation text is useful; implementation paths/IDs/stacks are not.
  const message = typeof error?.message === 'string' ? error.message : '';
  if (message && message.length <= 240 && !/[\r\n]|(?:[A-Za-z]:[\\/])|\/home\/|\bat \w+|\b(?:p_|file_)[a-f0-9]{16,}|\b[a-f0-9]{8}-[a-f0-9-]{27,}\b/i.test(message)) return message;
  return fallback;
}

export async function reportRpc(method, args, {signal, fetchImpl = globalThis.fetch} = {}) {
  if (!methods.has(method)) throw new Error('不支持的报表操作。');
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, {once:true});
  if (signal?.aborted) abort();
  const timer = setTimeout(() => {timedOut = true; controller.abort();}, method === 'report.generate' ? 120000 : 60000);
  try {
    const response = await fetchImpl('/api/analysis/v1/rpc', {
      method:'POST', headers:{'Content-Type':'application/json'}, signal:controller.signal,
      body:JSON.stringify({method, args}),
    });
    const data = await response.json();
    if (!response.ok || !data?.ok) throw Object.assign(new Error(data?.error?.message ?? '报表服务暂不可用，请稍后重试。'), data?.error ?? {});
    return data.value;
  } catch (error) {
    if (timedOut) throw Object.assign(new Error('等待报表服务超时。'), {code:method === 'report.generate' ? 'REPORT_TIMEOUT' : 'NETWORK_ERROR'});
    if (error instanceof TypeError) throw Object.assign(new Error('无法连接报表服务。'), {code:'NETWORK_ERROR'});
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
