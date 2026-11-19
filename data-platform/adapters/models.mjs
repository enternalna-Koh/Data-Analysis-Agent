/** Shared by GW and Briefer; no database or notebook implementation dependency. */
export function modelMethods(call) {
  const path=(workspaceId,id='')=>`/api/data/v1/workspaces/${encodeURIComponent(workspaceId)}/models${id?`/${encodeURIComponent(id)}`:''}`;
  const post=(url,payload)=>call(url,{method:'POST',body:JSON.stringify(payload)});
  return {
    listModels:workspaceId=>call(path(workspaceId)),
    listSemanticProjects:workspaceId=>call(path(workspaceId).replace(/models$/,'semantic-projects')),
    semanticProjectCatalog:(workspaceId,id)=>call(`${path(workspaceId).replace(/models$/,'semantic-projects')}/${encodeURIComponent(id)}/catalog`),
    saveSemanticProject:payload=>post(path(payload.workspaceId).replace(/models$/,'semantic-projects'),payload),
    listModelSessions:workspaceId=>call(path(workspaceId).replace(/models$/,'model-sessions')),
    reserveModelSession:payload=>post(path(payload.workspaceId).replace(/models$/,'model-sessions'),payload),
    modelSource:payload=>post(`${path(payload.workspaceId)}/source`,payload),
    queryModelDraft:payload=>post(`${path(payload.workspaceId)}/validate-draft`,payload),
    previewModel:payload=>post(`${path(payload.workspaceId,payload.modelId)}/preview`,payload),
    getModel:(workspaceId,id,version)=>call(`${path(workspaceId,id)}${version?`?version=${version}`:''}`),
    saveModel:payload=>post(path(payload.workspaceId),payload),
    queryModel:payload=>post(`${path(payload.workspaceId,payload.modelId)}/query`,payload),
    materializeModel:payload=>post(`${path(payload.workspaceId,payload.modelId)}/materialize`,payload),
  };
}
