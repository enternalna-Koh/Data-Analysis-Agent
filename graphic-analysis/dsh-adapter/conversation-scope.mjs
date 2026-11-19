const normalize=path=>path?.replaceAll('\\','/').replace(/\/$/,'').toLowerCase();
export const sameWorkspace=(a,b)=>!!a&&!!b&&normalize(a)===normalize(b);

/** Forks and subagents inherit their ancestor's scope. Missing lineage is not an ordinary session. */
export function sessionModelProject(list,id,bindings){
  const seen=new Set();
  while(id&&!seen.has(id)){
    seen.add(id);
    const bound=bindings.get(id);if(bound)return bound.semanticProjectId;
    const row=list.byId[id];if(!row)return undefined;
    if(!row.parentId)return null;
    id=row.parentId;
  }
  return undefined;
}
export function sessionInScope(list,id,{workspace,semanticProjectId=null,bindings,knownIds}){
  if(!knownIds.has(id))return false;
  let row=list.byId[id];const seen=new Set();
  while(row?.origin==='subagent'&&row.parentId&&!seen.has(row.id)){seen.add(row.id);row=list.byId[row.parentId];}
  return sameWorkspace(row?.cwd,workspace)&&sessionModelProject(list,id,bindings)===semanticProjectId;
}

export function createConversationApi(request=fetch){
  const call=async(projectId,input)=>{
    const response=await request(`/api/analysis/v1/shared/model-sessions?workspaceId=${encodeURIComponent(projectId)}`,{
      credentials:'same-origin',signal:AbortSignal.timeout(30000),headers:{'content-type':'application/json'},
      ...(input?{method:'POST',body:JSON.stringify(input)}:{})});
    const body=await response.json();
    if(!response.ok||!body.ok)throw new Error(body.error?.message??'无法读取项目会话');
    return body.value;
  };
  return {list:projectId=>call(projectId),create:(projectId,semanticProjectId,operationId)=>call(projectId,{semanticProjectId,operationId})};
}
