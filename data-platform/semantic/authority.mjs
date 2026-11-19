import { createHmac,timingSafeEqual } from 'node:crypto';
import { digest,check } from './definition.mjs';
import { validateActor } from './governance.mjs';
const header='x-dsh-semantic-authority';
const signature=(key,payload)=>createHmac('sha256',key).update(`dsh-semantic-agent-v1\n${payload}`).digest('hex');
export async function authorityHeader(input,actor,secrets){
  const payload=Buffer.from(JSON.stringify({actor:validateActor(actor),issuedAt:Date.now(),requestDigest:digest(input)})).toString('base64url');
  return {[header]:`${payload}.${signature(await secrets.internalToken(),payload)}`};
}
/** Only the DSH host adapter signs actor claims. Browser request bodies have no authority. */
export async function readAuthority(req,input,secrets){
  const value=req.headers?.[header];check(typeof value==='string'&&value.length<4000,'缺少受信的 Agent 岗位身份。','SEMANTIC_TRUSTED_ACTOR_REQUIRED',403);
  const [payload,mac,...extra]=value.split('.');check(!extra.length&&/^[a-f0-9]{64}$/.test(mac??''),'Agent 身份签名无效。','SEMANTIC_TRUSTED_ACTOR_REQUIRED',403);
  const expected=signature(await secrets.internalToken(),payload);
  check(timingSafeEqual(Buffer.from(mac),Buffer.from(expected)),'Agent 身份签名无效。','SEMANTIC_TRUSTED_ACTOR_REQUIRED',403);
  let claim;try{claim=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));}catch{check(false,'Agent 身份格式无效。','SEMANTIC_TRUSTED_ACTOR_REQUIRED',403);}
  check(Number.isFinite(claim.issuedAt)&&Math.abs(Date.now()-claim.issuedAt)<300000&&claim.requestDigest===digest(input),'Agent 身份已过期或与请求不匹配。','SEMANTIC_TRUSTED_ACTOR_REQUIRED',403);
  return validateActor(claim.actor);
}

const publicationHeader='x-dsh-semantic-publication';
export async function publicationAuthorityHeader(input,ownerSessionId,secrets){
  const payload=Buffer.from(JSON.stringify({ownerSessionId,issuedAt:Date.now(),requestDigest:digest(input)})).toString('base64url');
  return {[publicationHeader]:`${payload}.${signature(await secrets.internalToken(),`publication:${payload}`)}`};
}
export async function readPublicationAuthority(req,input,secrets){
  const value=req.headers?.[publicationHeader];
  check(typeof value==='string'&&value.length<4000,'发布需要工作台用户确认。','SEMANTIC_USER_CONFIRMATION_REQUIRED',403);
  const [payload,mac,...extra]=value.split('.');
  check(!extra.length&&/^[a-f0-9]{64}$/.test(mac??''),'发布确认无效。','SEMANTIC_USER_CONFIRMATION_REQUIRED',403);
  const expected=signature(await secrets.internalToken(),`publication:${payload}`);
  check(timingSafeEqual(Buffer.from(mac),Buffer.from(expected)),'发布确认无效。','SEMANTIC_USER_CONFIRMATION_REQUIRED',403);
  let claim;try{claim=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));}catch{check(false,'发布确认无效。','SEMANTIC_USER_CONFIRMATION_REQUIRED',403);}
  check(typeof claim.ownerSessionId==='string'&&claim.ownerSessionId&&Number.isFinite(claim.issuedAt)&&Math.abs(Date.now()-claim.issuedAt)<300000&&claim.requestDigest===digest(input),'发布确认已过期或内容已变化。','SEMANTIC_CONFIRMATION_STALE',409);
  return {source:'workbench',ownerSessionId:claim.ownerSessionId};
}

// Separate signature domain: analysis delegation cannot impersonate a UI approval.
export async function analysisPublicationAuthorityHeader(input,authorization,secrets){
  const payload=Buffer.from(JSON.stringify({...authorization,issuedAt:Date.now(),requestDigest:digest(input)})).toString('base64url');
  return {'x-dsh-analysis-publication':`${payload}.${signature(await secrets.internalToken(),`analysis-publication:${payload}`)}`};
}
export async function readAnalysisPublicationAuthority(req,input,secrets){
  const value=req.headers?.['x-dsh-analysis-publication'];
  check(typeof value==='string'&&value.length<6000,'需要受信的分析交接。','SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED',403);
  const [payload,mac,...extra]=value.split('.');
  check(!extra.length&&/^[a-f0-9]{64}$/.test(mac??''),'分析交接签名无效。','SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED',403);
  const expected=signature(await secrets.internalToken(),`analysis-publication:${payload}`);
  check(timingSafeEqual(Buffer.from(mac),Buffer.from(expected)),'分析交接签名无效。','SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED',403);
  let claim;try{claim=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));}catch{check(false,'分析交接格式无效。','SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED',403);}
  check(typeof claim.ownerSessionId==='string'&&claim.ownerSessionId&&/^amr_[a-f0-9]{32}$/.test(claim.requestId)&&claim.source&&Number.isFinite(claim.issuedAt)&&Math.abs(Date.now()-claim.issuedAt)<300000&&claim.requestDigest===digest(input),'分析交接已失效或请求发生变化。','SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED',403);
  return {source:'analysis-workflow',ownerSessionId:claim.ownerSessionId,requestId:claim.requestId,selectedSource:claim.source};
}
