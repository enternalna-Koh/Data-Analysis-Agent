/** Resolve tool scope from the DSH session workspace and its registered GW views. */
export async function analysisContext(service, workspace, sessionId) {
  const project = await service.ensureProject(workspace);
  if (!sessionId) return { project };
  const state = await service.call('state', { projectId: project.id });
  const views = state.views.filter(v => v.online && v.sessionId === sessionId);
  return { project, viewId: views.length === 1 ? views[0].id : undefined };
}
