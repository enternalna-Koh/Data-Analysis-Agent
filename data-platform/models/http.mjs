import { readJsonBody } from '../service/http-body.mjs';
/** Return undefined only when this route does not belong to the model module. */
export async function modelRoute(req, parts, url, models) {
  if(req.method==='GET'&&parts[0]==='workspaces'&&parts[2]==='semantic-projects'&&parts[4]==='catalog'&&parts.length===5)return models.projects.catalog(parts[1],parts[3]);
  if(parts[0]==='workspaces'&&parts[2]==='model-sessions'&&parts.length===3){
    if(req.method==='GET')return models.projects.sessions(parts[1]);
    if(req.method==='POST')return models.projects.reserveSession({...await readJsonBody(req),workspaceId:parts[1]});
  }
  if(parts[0]==='workspaces'&&parts[2]==='semantic-projects'&&parts.length===3){
    if(req.method==='GET')return models.projects.list(parts[1]);
    if(req.method==='POST')return models.projects.save({...await readJsonBody(req),workspaceId:parts[1]});
  }
  const workspaceId = parts[1];
  if (parts[0] !== 'workspaces' || parts[2] !== 'models') return undefined;
  if (req.method === 'GET' && parts.length === 3) return models.list(workspaceId);
  if (req.method === 'POST' && parts.length === 3) return models.save({...await readJsonBody(req),workspaceId});
  if(req.method==='POST'&&parts.length===4&&parts[3]==='source')return models.source({...await readJsonBody(req),workspaceId});
  if(req.method==='POST'&&parts.length===4&&parts[3]==='validate-draft')return models.queryDraft({...await readJsonBody(req),workspaceId});
  if (req.method === 'GET' && parts.length === 4) return models.get(workspaceId,parts[3],url.searchParams.has('version')?Number(url.searchParams.get('version')):undefined);
  if (req.method === 'POST' && parts.length === 5 && ['query','materialize','preview'].includes(parts[4])) return models[parts[4]]({...await readJsonBody(req),workspaceId,modelId:parts[3]});
}
