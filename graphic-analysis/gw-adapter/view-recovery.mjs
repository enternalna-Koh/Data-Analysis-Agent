import { AnalysisError } from '../../analysis-contracts/index.mjs';

/** Re-establish the public view lease without replacing the editor or its draft. */
export async function recoverView(session, failedViewId) {
  if (session.closed) return;
  if (session.recovery) return session.recovery;
  if (session.view?.id !== failedViewId) return;
  session.state.reconnecting = true; session.notify();
  clearTimeout(session.saveTimer);
  session.recovery = (async () => {
    const view = await session.client.call('view.register', {projectId:session.projectId,sessionId:session.sessionId,resume:session.credentials()});
    if (session.closed) {
      await session.client.call('view.close',{viewId:view.id,viewToken:view.viewToken}).catch(()=>{});
      return;
    }
    session.view = view;
    session.sessionStorage.setItem(`analysis-view:${session.projectId}`,JSON.stringify({...session.credentials(),draftOwner:session.draftOwner}));
    if (session.state.error?.code === 'VIEW_NOT_FOUND') session.state.error = null;
    // Recheck the authoritative version before refreshing credentials on a pending write.
    if (session.state.datasetId) {
      const document = await session.client.call('document',{projectId:session.projectId,datasetId:session.state.datasetId});
      if (session.state.dirty && document.revision !== session.state.revision) {
        session.state.displayedRevision = null;
        session.fail(new AnalysisError('DRAFT_CONFLICT','连接已恢复，但服务端版本已改变。未保存草稿已保留，请先处理冲突。'));
      } else if (session.pendingRequest) Object.assign(session.pendingRequest,session.credentials());
    }
  })();
  try { await session.recovery; }
  finally { session.recovery = null; session.state.reconnecting = false; session.notify(); }
}
