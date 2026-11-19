export class ConnectionError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
export function check(value, message, code = 'INVALID_CONNECTION', status = 400) {
  if (!value) throw new ConnectionError(code, message, status);
}
/** Never pass SDK, crypto, SQL, or arbitrary exception text across the API boundary. */
export function safeError(error) {
  const validation = {INVALID_WORKSPACE:['无效的工作区 ID。',400],INVALID_JSON:['请求必须是有效的 UTF-8 JSON。',400],REQUEST_TOO_LARGE:['请求超过大小限制。',413]};
  if(validation[error?.code])return new ConnectionError(error.code,...validation[error.code]);
  return error instanceof ConnectionError ? error : new ConnectionError('CONNECTION_FAILED', '连接操作失败，请检查账户、凭据、角色权限和网络设置。', 502);
}
export const publicError = error => { const safe = safeError(error); return {code:safe.code,message:safe.message}; };
