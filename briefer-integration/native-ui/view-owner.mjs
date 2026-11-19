// sessionStorage is copied when a browser tab is duplicated. A Web Lock belongs
// to the live document instead, and is released by the browser on reload/close.
// Claim the recovery pointer before registering it so another page never rotates
// the token of an active view, even briefly during startup.
export async function acquireNativeViewOwner(projectId,viewId,{restore=false,locks=globalThis.navigator?.locks}={}) {
  if(!locks?.request){
    if(restore)throw Object.assign(new Error('当前浏览器无法安全确认旧面板归属，请使用支持 Web Locks 的浏览器恢复笔记本。原草稿已保留。'),{code:'VIEW_OWNERSHIP_UNAVAILABLE'});
    return {viewId,lockProtocol:0,release:async()=>{}};
  }
  let unlock,settle,fail;
  const held=new Promise(resolve=>{unlock=resolve});
  const acquired=new Promise((resolve,reject)=>{settle=resolve;fail=reject});
  const request=locks.request(`briefer-native-view-owner:${projectId}:${viewId}`,{mode:'exclusive',ifAvailable:true},async lock=>{
    if(!lock){settle(null);return}
    settle({viewId,lockProtocol:1,release:()=>{unlock();return request}});
    await held;
  });
  request.catch(fail);
  return acquired;
}
