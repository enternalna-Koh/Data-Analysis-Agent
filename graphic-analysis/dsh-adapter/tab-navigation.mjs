/** Tab-owned navigation preferences. They never authorize a project or Notebook. */
export const NOTEBOOK_TAB_CONTEXT='analysis-tab-context:v1';
const safeId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,160}$/.test(value);
const destination=value=>value&&safeId(value.projectId)&&safeId(value.sessionId)&&safeId(value.documentId)?{projectId:value.projectId,sessionId:value.sessionId,documentId:value.documentId}:null;
export function readConfirmedTabContext(storage=globalThis.sessionStorage){try{return destination(JSON.parse(storage?.getItem(NOTEBOOK_TAB_CONTEXT)||'null'));}catch{return null;}}
export function readNotebookDestination(href){
  const url=new URL(href,'http://localhost');
  if(url.searchParams.get('analysis')!=='notebook')return null;
  const value=destination(Object.fromEntries(['projectId','sessionId','documentId'].map(key=>[key,url.searchParams.get(key)])));
  if(!value)throw new Error('笔记本链接不完整，请从工作台重新打开。');
  return value;
}
export function notebookUrl(value,href=globalThis.location.href){
  const selected=destination(value);if(!selected)throw new Error('笔记本尚未完成连接');
  const url=new URL('/',href);url.searchParams.set('analysis','notebook');
  for(const [key,id]of Object.entries(selected))url.searchParams.set(key,id);
  return url.href;
}
export function notebookEventForTab(event,scope){
  if(!destination(scope)||!event||event.targetViewId||event.projectId!==scope.projectId)return false;
  return event.documentId===scope.documentId&&(!event.sessionId||event.sessionId===scope.sessionId);
}
export function createTabNavigation({storage=globalThis.sessionStorage,legacy=globalThis.localStorage}={}){
  const fallback=new Map();
  const get=key=>{try{if(storage)return storage.getItem(key)??null;}catch{}return fallback.get(key)??null;};
  const put=(key,value)=>{fallback.set(key,value);try{storage?.setItem(key,value);}catch{}};
  const recent=key=>{const own=get(key);if(own!==null)return own;let value;try{value=legacy?.getItem(key);}catch{}if(value)put(key,value);return value??null;};
  const remember=(key,value)=>{put(key,value);try{legacy?.setItem(key,value);}catch{}};
  return {
    project:()=>recent('analysis-current-project'),
    rememberProject:projectId=>remember('analysis-current-project',projectId),
    session:key=>recent(key),rememberSession:(key,sessionId)=>remember(key,sessionId),
    context(){try{return destination(JSON.parse(get(NOTEBOOK_TAB_CONTEXT)||'null'));}catch{return null;}},
    rememberContext(value){const selected=destination(value);if(!selected)throw new Error('笔记本连接信息不完整');put(NOTEBOOK_TAB_CONTEXT,JSON.stringify(selected));},
    clearContext(){fallback.delete(NOTEBOOK_TAB_CONTEXT);try{storage?.removeItem(NOTEBOOK_TAB_CONTEXT);}catch{}},
  };
}
/** Resolve an explicit URL against authenticated catalogs before selecting it. */
export async function resolveNotebookDestination(value,projects,read){
  const selected=destination(value);if(!selected)throw new Error('笔记本链接不完整');
  const project=projects.find(row=>row.id===selected.projectId);if(!project)throw new Error('找不到或无权访问笔记本所属工作区');
  const [documents,bindings,trash]=await Promise.all(['documents','session.notebooks','trash.list'].map(method=>read(method,{projectId:project.id})));
  const document=documents.find(row=>row.documentId===selected.documentId&&!row.deletedAt);
  const bound=bindings.find(row=>row.sessionId===selected.sessionId&&row.documentId===selected.documentId&&!row.deletedAt);
  const deleted=trash.some(row=>row.documentId===selected.documentId||row.sessionId===selected.sessionId||row.sessionIds?.includes(selected.sessionId));
  if(!document||!bound||deleted)throw new Error('笔记本链接与当前工作区会话绑定不一致，或笔记本已移入回收站');
  return {project,destination:selected};
}
