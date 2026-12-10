import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve, relative, extname, isAbsolute } from 'node:path';
import { API_PREFIX, check, failure } from '../../analysis-contracts/index.mjs';
import { handleFileHttp } from './file-http.mjs';
import { handleReportHttp } from './report-gateway.mjs';
import { handleSemrushDownload } from './semrush-service.mjs';
import { handleQuantDownload } from './quant-service.mjs';

const methods = new Set(['capabilities','chart.validate','chart.data','projects','view.register','view.report','view.ack','view.close','state','datasets','import','open','document','export','inspect','query','commit','create','update']);
const types = { '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8', '.json':'application/json; charset=utf-8', '.css':'text/css; charset=utf-8', '.woff2':'font/woff2', '.svg':'image/svg+xml' };
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' }); res.end(JSON.stringify(value)); };

/** Transport depends only on the service contract and an injected authentication check. */
export function createHttpAdapter({ service, files, reports, semrush, quant, assets, reject, onImport }) {
  const streams = new Set();
  const authorized = (req, res) => { const status = reject(req); if (!status) return true; json(res, status, { ok:false, error:{ code:'UNAUTHORIZED', message:'请通过 DSH 登录入口访问' } }); return false; };
  return {
    async api(req, res) {
      if (!authorized(req, res)) return;
      try {
        const url = new URL(req.url, 'http://localhost');
        if (reports && await handleReportHttp(reports, req, res, url)) return;
        if (semrush && await handleSemrushDownload(semrush, req, res, url)) return;
        if (quant && await handleQuantDownload(quant, req, res, url)) return;
        if (files && await handleFileHttp(files, req, res, url)) return;
        if (url.pathname === `${API_PREFIX}/events` && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-cache, no-transform', Connection:'keep-alive', 'X-Accel-Buffering':'no' });
          res.write(`data: ${JSON.stringify({ type:'connected' })}\n\n`);
          streams.add(res);
          const unsubscribe = service.subscribe(event => { if (!res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`); });
          for (const [projectId, barrier] of service.barriers) res.write(`data: ${JSON.stringify({ type:'prepare', projectId, barrierId:barrier.id, viewIds:[...barrier.pending] })}\n\n`);
          const timer = setInterval(() => res.write(': heartbeat\n\n'), 15000);
          res.on('close', () => { clearInterval(timer); unsubscribe(); streams.delete(res); });
          return;
        }
        check(url.pathname === `${API_PREFIX}/rpc` && req.method === 'POST', 'NOT_FOUND', '接口不存在', {}, 404);
        check(req.headers['content-type']?.startsWith('application/json'), 'INVALID_CONTENT_TYPE', '请求必须为 JSON', {}, 415);
        let size = 0; const chunks = [];
        for await (const chunk of req) { size += chunk.length; check(size <= 16 * 1024 * 1024, 'REQUEST_TOO_LARGE', '请求超过 16 MB', {}, 413); chunks.push(chunk); }
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const fileMethod = files && ['file.preview','file.import','file.export'].includes(input?.method);
        const reportMethod = reports && ['report.generate','report.list','report.sources'].includes(input?.method);
        check(input && (methods.has(input.method) || fileMethod || reportMethod), 'UNKNOWN_METHOD', '接口方法不存在', {}, 404);
        let value = await (reportMethod ? reports : fileMethod ? files : service).call(input.method, input.args);
        if(input.method==='import'&&onImport)value=await onImport(input.args,value);
        json(res, 200, { ok:true, value });
      } catch (error) { if (!res.headersSent) json(res, error.status ?? (error instanceof SyntaxError ? 400 : 500), failure(error)); else res.end(); }
    },
    async asset(req, res) {
      if (!authorized(req, res)) return;
      try {
        check(['GET','HEAD'].includes(req.method), 'METHOD_NOT_ALLOWED', '只读资源', {}, 405);
        const name = decodeURIComponent(new URL(req.url, 'http://localhost').pathname.slice('/features/graphic-analysis/'.length));
        const target = resolve(assets, name); const difference = relative(assets, target);
        check(difference && !difference.startsWith('..') && !isAbsolute(difference), 'NOT_FOUND', '资源不存在', {}, 404);
        const info = await stat(target); check(info.isFile(), 'NOT_FOUND', '资源不存在', {}, 404);
        res.writeHead(200, { 'Content-Type':types[extname(target)] ?? 'application/octet-stream', 'Content-Length':info.size, 'Cache-Control':'no-cache', 'X-Content-Type-Options':'nosniff' });
        if (req.method === 'HEAD') res.end(); else createReadStream(target).on('error', () => res.destroy()).pipe(res);
      } catch (error) { if (!res.headersSent) json(res, error.status ?? 404, failure(error)); else res.end(); }
    },
    dispose() { for (const res of streams) res.end(); streams.clear(); }
  };
}
