/** DSH 0.2 owns Session lifetimes, while each view owns its selection. */
export function createAnalysisSessionView(sessions) {
  let reference, snapshot, filter, createConversation;
  const listeners = new Set();
  const emit = () => { snapshot = undefined; for (const listener of listeners) listener(); };
  const permitted=id=>!filter||filter(sessions.list.getSnapshot(),id);
  const unsubscribe = sessions.list.subscribe(()=>{if(reference&&!permitted(reference.sessionId))clear();else emit();});
  const list = {
    getSnapshot: () => {
      if(snapshot)return snapshot;
      const all=sessions.list.getSnapshot();
      if(!filter)return snapshot={...all,current:reference?.sessionId};
      const byId=Object.fromEntries(Object.entries(all.byId).filter(([id])=>permitted(id)));
      return snapshot={...all,ids:all.ids.filter(id=>byId[id]),byId,current:reference?.sessionId,
        projectionsBySession:Object.fromEntries(Object.entries(all.projectionsBySession??{}).filter(([id])=>byId[id]))};
    },
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const clear = () => { const previous = reference; reference = undefined; emit(); previous?.release(); };
  return {
    list,
    catalog:sessions.list,
    get reference() { return reference; },
    setFilter(predicate){filter=predicate;if(reference&&!permitted(reference.sessionId))clear();else emit();},
    setNewConversationHandler(handler){createConversation=handler;},
    newConversation(){if(!createConversation)throw new Error('会话范围尚未就绪，请重新打开工作台');return createConversation();},
    create: options => sessions.create(options),
    refresh: () => sessions.refresh(),
    scope: id => sessions.scope(id),
    open(id) {
      if(!permitted(id))throw new Error('此会话不属于当前项目');
      if (reference?.sessionId === id) return;
      const next = sessions.retain(id, { source: 'analysisWorkbench' });
      const previous = reference; reference = next; emit(); previous?.release();
      // The native Conversation presents open failures; never leave a rejected promise unobserved.
      void next.ready.catch(() => {});
    },
    clear,
    dispose() { clear(); unsubscribe(); listeners.clear(); },
  };
}
