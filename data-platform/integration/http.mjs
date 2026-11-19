const PROXY_PREFIX = '/api/analysis/v1/shared';
import { readJsonBody } from '../service/http-body.mjs';
import { safeError } from '../connections/errors.mjs';

const json = (res, status, value) => { res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}); res.end(JSON.stringify(value)); };
const fail = (res, e) => json(res, e.status ?? 500, {ok:false,error:{code:e.code ?? 'DATA_SERVICE_ERROR',message:e.message}});

/** Authenticated DSH host proxy. The browser never receives database credentials. */
export function createSharedDataHttp({ adapter, reject, createModelSession }) {
  return async function handle(req, res) {
    const rejected = reject(req); if (rejected) return json(res,rejected,{ok:false,error:{code:'UNAUTHORIZED',message:'请通过当前网站入口访问'}});
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!url.pathname.startsWith(PROXY_PREFIX)) return fail(res,Object.assign(new Error('接口不存在'),{code:'NOT_FOUND',status:404}));
      const parts = url.pathname.slice(PROXY_PREFIX.length).split('/').filter(Boolean);
      const workspaceId = url.searchParams.get('workspaceId') || 'default';
      if(parts[0]==='semantic-workflow'&&parts.length===1&&req.method==='POST')return json(res,200,{ok:true,value:await adapter.semanticWorkflow({...await readJsonBody(req,256000),workspaceId})});
      if(['connections','connection-refreshes','connection-queries','realtime-sources','file-import-targets','file-import-databases'].includes(parts[0])) {
        const controller=new AbortController(),abort=()=>controller.abort();
        req.once?.('aborted',abort);res.once?.('close',abort);
        try {
          let value;
          if(req.method==='GET'&&parts[0]==='realtime-sources'&&parts.length===1)value=await adapter.listRealtimeSources(workspaceId);
          else if(req.method==='GET'&&parts[0]==='file-import-targets'&&parts.length===1)value=await adapter.listFileImportTargets(workspaceId);
          else if(req.method==='POST'&&parts[0]==='file-import-databases'&&parts.length===1)value=await adapter.createImportDatabase(workspaceId,await readJsonBody(req,64000));
          else if(req.method==='POST'&&parts[0]==='realtime-sources'&&parts.length===3&&['start','stop'].includes(parts[2]))value=await adapter.controlRealtimeSource(workspaceId,decodeURIComponent(parts[1]),parts[2],await readJsonBody(req,1000));
          else if(req.method==='GET'&&parts[0]==='connection-refreshes'&&parts.length===1)value=await adapter.listConnectionRefreshes(workspaceId);
          else if(parts[0]==='connections'&&req.method==='GET'&&parts.length===1)value=await adapter.listConnections(workspaceId);
          else if(parts[0]==='connections'&&req.method==='POST'&&parts.length===1)value=await adapter.saveConnection({...await readJsonBody(req,64000),workspaceId});
          else if(parts[0]==='connections'&&req.method==='POST'&&parts[1]==='test'&&parts.length===2)value=await adapter.testConnection({...await readJsonBody(req,64000),workspaceId},{signal:controller.signal});
          else if(parts[0]==='connections'&&req.method==='POST'&&parts[2]==='refresh'&&parts.length===3)value=await adapter.refreshConnection(workspaceId,decodeURIComponent(parts[1]),{signal:controller.signal});
          else if(parts[0]==='connections'&&req.method==='GET'&&parts[2]==='schema'&&parts.length===3)value=await adapter.getConnectionSchema(workspaceId,decodeURIComponent(parts[1]));
          else if(parts[0]==='connections'&&req.method==='POST'&&parts[2]==='queries'&&parts.length===3)value=await adapter.startConnectionQuery(workspaceId,decodeURIComponent(parts[1]),await readJsonBody(req,64000));
          else if(parts[0]==='connection-queries'&&req.method==='GET'&&parts.length===1)value=await adapter.listConnectionQueries(workspaceId);
          else if(parts[0]==='connection-queries'&&req.method==='GET'&&parts.length===2)value=await adapter.getConnectionQuery(workspaceId,decodeURIComponent(parts[1]));
          else if(parts[0]==='connection-queries'&&req.method==='POST'&&parts[2]==='cancel'&&parts.length===3)value=await adapter.cancelConnectionQuery(workspaceId,decodeURIComponent(parts[1]));
          else if(parts[0]==='connection-queries'&&req.method==='POST'&&parts[2]==='materialize'&&parts.length===3)value=await adapter.materializeConnectionQuery(workspaceId,decodeURIComponent(parts[1]),await readJsonBody(req,64000));
          else return fail(res,{status:404,code:'NOT_FOUND',message:'连接接口不存在。'});
          return json(res,200,{ok:true,value});
        } catch(error) {
          // Adapter errors are already sanitized by the internal connection route.
          return fail(res,error.code && Number.isInteger(error.status) ? error : safeError(error));
        } finally {req.off?.('aborted',abort);res.off?.('close',abort);}
      }
      if(parts[0]==='model-sessions'&&parts.length===1){
        if(req.method==='GET')return json(res,200,{ok:true,value:await adapter.listModelSessions(workspaceId)});
        if(req.method==='POST'&&createModelSession){
          let body='';for await(const chunk of req){body+=chunk;if(body.length>10000)throw Object.assign(new Error('会话请求过大'),{status:413});}
          return json(res,200,{ok:true,value:await createModelSession({...JSON.parse(body),workspaceId})});
        }
        throw Object.assign(new Error('会话接口不可用'),{status:404,code:'NOT_FOUND'});
      }
      const catalog = async method => {
        const own = await adapter[method](workspaceId);
        if (workspaceId === 'default') return own;
        const global = await adapter[method]('default');
        const ids = new Set(own.map(item => item.id));
        return [...own, ...global.filter(item => !ids.has(item.id))];
      };
      if (req.method === 'GET' && parts[0] === 'datasets') return json(res,200,{ok:true,value:await catalog('listDatasets')});
      if (req.method === 'GET' && parts[0] === 'files') return json(res,200,{ok:true,value:await catalog('listFiles')});
      if (req.method === 'GET' && parts[0] === 'models' && parts.length===1) return json(res,200,{ok:true,value:await adapter.listModels(workspaceId)});
      if (req.method === 'GET' && parts[0] === 'models' && parts.length===2) return json(res,200,{ok:true,value:await adapter.getModel(workspaceId,decodeURIComponent(parts[1]),url.searchParams.has('version')?Number(url.searchParams.get('version')):undefined)});
      if(req.method==='GET'&&parts[0]==='semantic-projects'&&parts.length===3&&parts[2]==='catalog')return json(res,200,{ok:true,value:await adapter.semanticProjectCatalog(workspaceId,decodeURIComponent(parts[1]))});
      if(req.method==='GET'&&parts[0]==='semantic-projects'&&parts.length===1)return json(res,200,{ok:true,value:await adapter.listSemanticProjects(workspaceId)});
      if (req.method === 'POST' && ['models','semantic-projects'].includes(parts[0])) {
        let text=''; for await (const chunk of req) { text+=chunk; if(text.length>100000)throw Object.assign(new Error('模型请求过大'),{code:'REQUEST_TOO_LARGE',status:413}); }
        const input={...JSON.parse(text),workspaceId};
        const method=parts[0]==='semantic-projects'&&parts.length===1?'saveSemanticProject':parts[1]==='source'?'modelSource':parts[1]==='preview'?'previewModel':parts[1]==='query'?'queryModel':parts[1]==='materialize'?'materializeModel':parts.length===1?'saveModel':null;
        if(!method)throw Object.assign(new Error('模型接口不存在'),{code:'NOT_FOUND',status:404});
        return json(res,200,{ok:true,value:await adapter[method](input)});
      }
      if (req.method === 'GET' && parts[0] === 'schema' && parts[1]) return json(res,200,{ok:true,value:await adapter.getSchema(decodeURIComponent(parts[1]),url.searchParams.has('version')?Number(url.searchParams.get('version')):undefined)});
      if (req.method === 'POST' && parts[0] === 'query') {
        let text=''; for await (const chunk of req) { text += chunk; if (text.length > 2_000_000) throw Object.assign(new Error('请求超过 2 MB'),{code:'REQUEST_TOO_LARGE',status:413}); }
        return json(res,200,{ok:true,value:await adapter.query(JSON.parse(text))});
      }
      return fail(res,Object.assign(new Error('接口不存在'),{code:'NOT_FOUND',status:404}));
    } catch (e) { return fail(res,e); }
  };
}
