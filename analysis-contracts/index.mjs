/** Framework-independent wire contract shared by the service and both adapters. */
export const API_PREFIX = '/api/analysis/v1';
export const CONTRACT_VERSION = 1;
export class AnalysisError extends Error {
  constructor(code, message, details = {}, status = 400) {
    super(message); this.name = 'AnalysisError'; this.code = code; this.details = details; this.status = status;
  }
}
export function check(condition, code, message, details = {}, status = 400) {
  if (!condition) throw new AnalysisError(code, message, details, status);
}
export function object(value, label = '参数') {
  check(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_ARGUMENT', `${label}必须是对象`);
  return value;
}
export function text(value, label) {
  check(typeof value === 'string' && value.trim().length > 0 && value.length < 4096, 'INVALID_ARGUMENT', `${label}不能为空`);
  return value;
}
export function operation(value) { text(value, 'operationId'); check(!['__proto__','constructor','prototype'].includes(value), 'INVALID_ARGUMENT', 'operationId 使用了保留名称'); return value; }
export function expectedRevision(value) {
  check(Number.isSafeInteger(value) && value >= 0, 'INVALID_ARGUMENT', 'expectedRevision 必须是非负整数');
  return value;
}
export function failure(error) {
  return { ok: false, error: { code: error.code ?? 'INTERNAL_ERROR', message: error.message ?? '操作失败', details: error.details ?? {} } };
}
