/** Keep native history in DSH; the data catalog owns only immutable project membership. */
export function createModelConversation({adapter,readWorkspace,resolveWorkspace,createSession,agentPreset='semantic-coordinator'}){
  return async({workspaceId,semanticProjectId,operationId})=>{
    const workspace=await readWorkspace(workspaceId);
    const binding=await adapter.reserveModelSession({workspaceId,semanticProjectId,operationId});
    const nativeWorkspace=await resolveWorkspace(workspace.workspace);
    // The host chooses the preset; request bodies cannot change the agent's privileges.
    const created=await createSession({workspaceId:nativeWorkspace.workspaceId,sessionId:binding.sessionId,agentPreset});
    if(created.sessionId!==binding.sessionId)throw new Error('会话创建结果与项目归属不一致');
    return binding;
  };
}
