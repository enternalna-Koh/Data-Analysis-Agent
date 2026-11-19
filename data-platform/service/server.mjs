import http from 'node:http';
import { DataRepository } from './repository.mjs';
import { DATA_API_PREFIX, requireDataset, requireWorkspace } from '../contracts/index.mjs';
import { FileStorage, validateUpload } from '../files.mjs';
import { readJsonBody as body } from './http-body.mjs';
import { ModelRepository } from '../models/repository.mjs';
import { modelRoute } from '../models/http.mjs';
import { ConnectionRepository } from '../connections/repository.mjs';
import { connectionRoute } from '../connections/http.mjs';
import { SemanticWorkflow } from '../semantic/service.mjs';
import { semanticRoute } from '../semantic/http.mjs';
import { readProjectFile } from './file-content.mjs';
import { RealtimeService } from '../realtime/service.mjs';
import { FileImports } from '../connections/file-imports.mjs';

const port = Number(process.env.DATA_PLATFORM_PORT ?? 8096);
const host = process.env.DATA_PLATFORM_HOST ?? '127.0.0.1';
const repository = new DataRepository();
const connections = new ConnectionRepository(repository);
connections.realtime = new RealtimeService({pool:repository.pool,secrets:connections.secrets});
const models = new ModelRepository(repository,{connections});
const semantic = new SemanticWorkflow({data:repository,models,connections});
const storage = new FileStorage();
connections.fileImports = new FileImports(connections,{storage});
const json = (res, status, value) => { res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}); res.end(JSON.stringify(value)); };
const error = (res, e) => json(res, e.status ?? 500, { ok:false, error:{ code:e.code ?? 'DATA_SERVICE_ERROR', message:e.message } });
async function bytes(req) { const chunks=[]; let size=0; for await (const chunk of req) { size += chunk.length; if (size > 12*1024*1024) throw Object.assign(new Error('file exceeds 12 MB'), {code:'FILE_TOO_LARGE',status:413}); chunks.push(chunk); } return Buffer.concat(chunks); }

const server = http.createServer(async (req,res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname === '/health' && req.method === 'GET') return json(res,200,{ok:true,value:await repository.health()});
    if (!url.pathname.startsWith(DATA_API_PREFIX)) return error(res,Object.assign(new Error('接口不存在'),{status:404,code:'NOT_FOUND'}));
    const parts = url.pathname.slice(DATA_API_PREFIX.length).split('/').filter(Boolean);
    const semanticResult = await semanticRoute(req, parts, url, semantic);
    if (semanticResult !== undefined) return json(res,200,{ok:true,value:semanticResult});
    const connectionResult = await connectionRoute(req, parts, url, connections);
    if (connectionResult !== undefined) return json(res,200,{ok:true,value:connectionResult});
    const modelResult = await modelRoute(req, parts, url, models);
    if (modelResult !== undefined) return json(res,200,{ok:true,value:modelResult});
    if (req.method === 'GET' && parts[0] === 'workspaces' && parts.length === 1) return json(res,200,{ok:true,value:await repository.workspaces()});
    if (req.method === 'GET' && parts[0] === 'workspaces' && parts[2] === 'files' && parts.length === 5 && parts[4] === 'content') {
      const { file, bytes: raw } = await readProjectFile(repository, storage, requireWorkspace(decodeURIComponent(parts[1])), decodeURIComponent(parts[3]));
      res.writeHead(200, { 'content-type':'application/octet-stream', 'cache-control':'no-store', 'content-length':raw.length,
        'x-file-name':encodeURIComponent(file.filename), 'x-file-sha256':file.sha256, 'x-file-version':String(file.version),
        'content-disposition':`attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`, 'x-content-type-options':'nosniff' });
      return res.end(raw);
    }
    if (req.method === 'GET' && parts[0] === 'workspaces' && parts[2] === 'files' && parts.length === 3) return json(res,200,{ok:true,value:await repository.files(requireWorkspace(decodeURIComponent(parts[1])))});
    if (req.method === 'GET' && parts[0] === 'workspaces' && parts[2] === 'datasets') return json(res,200,{ok:true,value:await repository.datasets(requireWorkspace(parts[1]))});
    if (req.method === 'GET' && parts[0] === 'datasets' && parts[2] === 'schema') return json(res,200,{ok:true,value:await repository.schema(requireDataset(parts[1]), url.searchParams.has('version') ? Number(url.searchParams.get('version')) : undefined)});
    if (req.method === 'POST' && parts[0] === 'query') return json(res,200,{ok:true,value:await repository.query(await body(req))});
    if (req.method === 'POST' && parts[0] === 'results') return json(res,201,{ok:true,value:await repository.registerResult(await body(req))});
    if (req.method === 'POST' && parts[0] === 'workspaces' && parts[2] === 'files' && parts.length === 3) {
      const workspaceId = requireWorkspace(decodeURIComponent(parts[1])); const raw = await bytes(req);
      const filename = req.headers['x-file-name-encoding'] === 'uri' ? decodeURIComponent(req.headers['x-file-name']) : req.headers['x-file-name'];
      const info = validateUpload(filename, raw);
      const fileId = `pending_${Date.now()}_${Math.random().toString(16).slice(2)}`; const storageKey = await storage.put(fileId,1,raw);
      try { const value = await repository.registerFile({workspaceId,filename:info.filename,mimeType:req.headers['content-type'],sizeBytes:raw.length,sha256:info.sha256,storageKey});
        if(value.idempotent) await storage.remove(storageKey);
        return json(res,201,{ok:true,value}); }
      catch (e) { await storage.remove(storageKey); throw e; }
    }
    if (req.method === 'POST' && parts[0] === 'datasets' && parts[1] === 'ingest') return json(res,201,{ok:true,value:await repository.ingestDataset(await body(req, 32 * 1024 * 1024))});
    return error(res,Object.assign(new Error('接口不存在'),{status:404,code:'NOT_FOUND'}));
  } catch (e) { error(res,e); }
});
await repository.migrate();
await models.migrate();
await connections.migrate();
await connections.fileImports.migrate();
await connections.recoverQueries();
await connections.realtime.migrate();
await connections.realtime.recover();
await semantic.migrate();
await models.projects.backfillBindings();
await semantic.recover();
server.listen(port, host, () => console.log(`Data platform: http://${host}:${port}`));
for(const signal of ['SIGINT','SIGTERM'])process.once(signal, async()=>{ server.close(); await connections.realtime.close(); await repository.close(); });
