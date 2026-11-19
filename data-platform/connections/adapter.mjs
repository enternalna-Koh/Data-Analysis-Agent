import { connectionSecrets } from './secrets.mjs';
export function connectionMethods(call,{secrets=connectionSecrets}={}) {
  const path=workspaceId=>`/api/data/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  const request=async(url,input,options={})=>call(url,{...options,...(input===undefined?{}:{method:'POST',body:JSON.stringify(input)}),headers:{'x-dsh-connection-service':await secrets.internalToken()}});
  return {
    listFileImportTargets:(workspaceId,options)=>request(`${path(workspaceId)}/file-import-targets`,undefined,options),
    importProjectFileToDatabase:(workspaceId,input,options)=>request(`${path(workspaceId)}/file-imports`,input,options),
    createImportDatabase:(workspaceId,input,options)=>request(`${path(workspaceId)}/file-import-databases`,input,options),
    listRealtimeSources:workspaceId=>request(`${path(workspaceId)}/realtime-sources`),
    controlRealtimeSource:(workspaceId,id,action,input)=>request(`${path(workspaceId)}/realtime-sources/${encodeURIComponent(id)}/${action}`,input??{}),
    listConnections:workspaceId=>request(`${path(workspaceId)}/connections`),
    saveConnection:input=>request(`${path(input.workspaceId)}/connections`,input),
    testConnection:(input,options)=>request(`${path(input.workspaceId)}/connections/test`,input,options),
    refreshConnection:(workspaceId,id,options)=>request(`${path(workspaceId)}/connections/${encodeURIComponent(id)}/refresh`,{},options),
    getConnectionSchema:(workspaceId,id)=>request(`${path(workspaceId)}/connections/${encodeURIComponent(id)}/schema`),
    listConnectionRefreshes:workspaceId=>request(`${path(workspaceId)}/connection-refreshes`),
    startConnectionQuery:(workspaceId,id,input)=>request(`${path(workspaceId)}/connections/${encodeURIComponent(id)}/queries`,input),
    listConnectionQueries:workspaceId=>request(`${path(workspaceId)}/connection-queries`),
    getConnectionQuery:(workspaceId,id)=>request(`${path(workspaceId)}/connection-queries/${encodeURIComponent(id)}`),
    cancelConnectionQuery:(workspaceId,id)=>request(`${path(workspaceId)}/connection-queries/${encodeURIComponent(id)}/cancel`,{}),
    materializeConnectionQuery:(workspaceId,id,input)=>request(`${path(workspaceId)}/connection-queries/${encodeURIComponent(id)}/materialize`,input),
  };
}
