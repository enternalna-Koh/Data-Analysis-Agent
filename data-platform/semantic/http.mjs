import { readJsonBody } from '../service/http-body.mjs';
import { ConnectionError,safeError } from '../connections/errors.mjs';
import { readAuthority,readPublicationAuthority,readAnalysisPublicationAuthority } from './authority.mjs';
export async function semanticRoute(req,parts,_url,workflow){
  if(parts[0]!=='workspaces'||!['semantic-workflow','semantic-agent-workflow','semantic-user-publication','semantic-analysis-publication'].includes(parts[2]))return undefined;
  try{
    await workflow.connections.secrets.authorize(req);
    if(req.method!=='POST'||parts.length!==3)throw new ConnectionError('NOT_FOUND','语义工作流接口不存在。',404);
    const input={...await readJsonBody(req,256000),workspaceId:decodeURIComponent(parts[1])};
    const actor=parts[2]==='semantic-agent-workflow'?await readAuthority(req,input,workflow.connections.secrets):undefined;
    const userConfirmation=parts[2]==='semantic-user-publication'?await readPublicationAuthority(req,input,workflow.connections.secrets):parts[2]==='semantic-analysis-publication'?await readAnalysisPublicationAuthority(req,input,workflow.connections.secrets):undefined;
    if(userConfirmation&&input.action!=='publish')throw new ConnectionError('SEMANTIC_ROLE_FORBIDDEN','用户发布入口仅允许确认当前发布。',403);
    return await workflow.execute(input,{actor,userConfirmation});
  }catch(error){if(error instanceof ConnectionError||error.code?.startsWith('SEMANTIC_')||error.code?.startsWith('MODEL_')||error.status===409)throw error;throw safeError(error);}
}
