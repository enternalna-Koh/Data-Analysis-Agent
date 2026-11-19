import { API_PREFIX, check } from '../../analysis-contracts/index.mjs';
import { FILE_LIMITS } from '../../analysis-contracts/files.mjs';

/** Called only after the host HTTP adapter has authenticated the request. */
export async function handleFileHttp(files, req, res, url) {
  if (!url.pathname.startsWith(`${API_PREFIX}/files`)) return false;
  const projectId = url.searchParams.get('projectId');
  if (url.pathname === `${API_PREFIX}/files` && req.method === 'POST') {
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; check(size <= FILE_LIMITS.bytes, 'FILE_TOO_LARGE', '文件超过 12 MB', {}, 413); chunks.push(chunk); }
    const value = await files.upload(projectId, url.searchParams.get('filename'), Buffer.concat(chunks));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ ok: true, value }));
    return true;
  }
  const id = url.pathname.slice(`${API_PREFIX}/files/`.length);
  check(req.method === 'GET' && /^[a-f0-9-]{36}$/.test(id), 'NOT_FOUND', '文件接口不存在', {}, 404);
  const file = await files.get(projectId, id, 'export');
  res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Length': file.bytes.length, 'Content-Disposition': `attachment; filename="analysis.xlsx"; filename*=UTF-8''${encodeURIComponent(file.filename)}`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(file.bytes); return true;
}
