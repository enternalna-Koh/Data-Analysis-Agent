import { readJsonBody } from '../service/http-body.mjs';
import { safeError, ConnectionError } from './errors.mjs';

export async function connectionRoute(req,parts,_url,connections) {
  if(parts[0]!=='workspaces'||!['connections','connection-refreshes','connection-queries','realtime-sources','file-import-targets','file-imports','file-import-databases'].includes(parts[2]))return undefined;
  const controller=new AbortController();const abort=()=>controller.abort();
  req.once?.('aborted',abort);req.socket?.once('close',abort);
  try {
    await connections.secrets.authorize(req);
    const workspaceId=decodeURIComponent(parts[1]);
    if(parts.length===3&&parts[2]==='file-import-targets'&&req.method==='GET')return await connections.fileImports.targets(workspaceId);
    if(parts.length===3&&parts[2]==='file-imports'&&req.method==='POST')return await connections.fileImports.importFile(workspaceId,await readJsonBody(req,64000));
    if(parts.length===3&&parts[2]==='file-import-databases'&&req.method==='POST')return await connections.fileImports.createDatabase(workspaceId,await readJsonBody(req,10000));
    if(parts[2]==='realtime-sources') {
      if(req.method==='GET'&&parts.length===3)return await connections.realtime.list(workspaceId);
      if(req.method==='POST'&&parts.length===5&&parts[4]==='start')return await connections.realtime.start(workspaceId,parts[3],await readJsonBody(req,1000));
      if(req.method==='POST'&&parts.length===5&&parts[4]==='stop')return await connections.realtime.stop(workspaceId,parts[3]);
    }
    if(req.method==='GET'&&parts[2]==='connection-refreshes'&&parts.length===3)return await connections.history(workspaceId);
    if(parts[2]==='connection-queries') {
      if(req.method==='GET'&&parts.length===3)return await connections.queryJobs(workspaceId);
      if(req.method==='GET'&&parts.length===4)return await connections.queryJob(workspaceId,parts[3]);
      if(req.method==='POST'&&parts.length===5&&parts[4]==='cancel')return await connections.cancelQuery(workspaceId,parts[3]);
      if(req.method==='POST'&&parts.length===5&&parts[4]==='materialize')return await connections.materializeQuery(workspaceId,parts[3],await readJsonBody(req,64000));
    }
    if(parts[2]==='connections') {
      if(req.method==='GET'&&parts.length===3)return await connections.list(workspaceId);
      if(req.method==='POST'&&parts.length===3)return await connections.save({...await readJsonBody(req,64000),workspaceId});
      if(req.method==='POST'&&parts[3]==='test'&&parts.length===4)return await connections.test({...await readJsonBody(req,64000),workspaceId},{signal:controller.signal});
      if(req.method==='GET'&&parts[4]==='schema'&&parts.length===5)return await connections.schema(workspaceId,parts[3]);
      if(req.method==='POST'&&parts[4]==='refresh'&&parts.length===5)return await connections.refresh(workspaceId,parts[3],{signal:controller.signal});
      if(req.method==='POST'&&parts[4]==='queries'&&parts.length===5)return await connections.startQuery(workspaceId,parts[3],await readJsonBody(req,64000));
    }
    throw new ConnectionError('NOT_FOUND','连接接口不存在。',404);
  } catch(error) {throw safeError(error);} finally {req.off?.('aborted',abort);req.socket?.off('close',abort);}
}
