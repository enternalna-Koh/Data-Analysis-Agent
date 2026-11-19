/** Data browser boundary: same-origin contracts only, no component or database internals. */
export class DataBrowserClient {
  async request(url, options = {}) {
    const response = await fetch(url, { ...options, credentials:'same-origin', signal:AbortSignal.timeout(30000), headers:{'content-type':'application/json',...options.headers} });
    const body = await response.json();
    if (!response.ok || !body.ok) throw Object.assign(new Error(body.error?.message ?? '数据请求失败'),{code:body.error?.code,status:response.status});
    return body.value;
  }
  async catalog(projectId,semanticProjectId) {
    const read=type=>this.request(`/api/analysis/v1/shared/${type}?workspaceId=${encodeURIComponent(projectId)}`);
    if(semanticProjectId){const [scoped,models,semanticProjects]=await Promise.all([read(`semantic-projects/${encodeURIComponent(semanticProjectId)}/catalog`),read('models'),read('semantic-projects')]);let remote=null,remoteError=null;if(scoped.project?.source?.kind==='connection')try{remote=await this.workflow(projectId,semanticProjectId,{action:'discover',connectionId:scoped.project.source.connectionId});}catch(e){remoteError=e.message;}return {...scoped,remote,remoteError,models:models.filter(m=>m.semanticProjectId===semanticProjectId),semanticProjects};}
    const [datasets,files,models,semanticProjects,connections]=await Promise.all(['datasets','files','models','semantic-projects','connections'].map(read));return {datasets,files,models,semanticProjects,connections};
  }
  saveSemanticProject(workspaceId,input){return this.request(`/api/analysis/v1/shared/semantic-projects?workspaceId=${encodeURIComponent(workspaceId)}`,{method:'POST',body:JSON.stringify(input)});}
  workflow(workspaceId,semanticProjectId,input){return this.request(`/api/analysis/v1/shared/semantic-workflow?workspaceId=${encodeURIComponent(workspaceId)}`,{method:'POST',body:JSON.stringify({...input,semanticProjectId})});}
  publication(input){return this.request('/api/analysis/v1/semantic/publication',{method:'POST',body:JSON.stringify(input)});}
  async builderDrafts(workspaceId,semanticProjectId){
    if(this.builderDraftsUnavailable)return [];
    const response=await fetch(`/api/analysis/v1/semantic/builder-drafts?workspaceId=${encodeURIComponent(workspaceId)}&semanticProjectId=${encodeURIComponent(semanticProjectId)}`,{credentials:'same-origin',signal:AbortSignal.timeout(30000)});
    if(response.status===404){this.builderDraftsUnavailable=true;return [];}
    const body=await response.json();if(!response.ok||!body.ok)throw new Error(body.error?.message??'构建草稿读取失败');return body.value;
  }
  modelRequest(workspaceId, action, input) { return this.request(`/api/analysis/v1/shared/models${action?'/'+action:''}?workspaceId=${encodeURIComponent(workspaceId)}`,{method:'POST',body:JSON.stringify(input)}); }
  getModel(workspaceId,id,version) { return this.request(`/api/analysis/v1/shared/models/${encodeURIComponent(id)}?workspaceId=${encodeURIComponent(workspaceId)}${version===undefined?'':`&version=${encodeURIComponent(version)}`}`); }
  schema(id, version) { return this.request(`/api/analysis/v1/shared/schema/${encodeURIComponent(id)}?version=${version}`); }
  preview(id, version, offset = 0) { return this.request('/api/analysis/v1/shared/query',{method:'POST',body:JSON.stringify({datasetId:id,version,offset,limit:100})}); }
  rpc(area, method, args) { return this.request(`/api/${area}/v1/rpc`,{method:'POST',body:JSON.stringify({method,args})}); }
  async openInGw(projectId, source) {
    const schema = await this.schema(source.id, source.currentVersion);
    const origin=schema.source;
    if(origin?.kind==='analysis-snapshot' && origin.projectId===projectId) {
      try {
        const existing=await this.rpc('analysis','document',{projectId,datasetId:origin.datasetId});
        if(existing.datasetVersion===origin.datasetVersion && existing.rowCount===schema.rowCount) return {datasetId:origin.datasetId,datasetVersion:existing.datasetVersion,reused:true};
      } catch(error) { if(error.code!=='DATASET_NOT_FOUND')throw error; }
    }
    if (schema.rowCount > 100000) throw new Error('当前 GW 导入上限为 100000 行，请先用 Briefer 生成汇总结果。');
    const rows = [];
    for (let offset=0;;offset+=100) { const page=await this.preview(source.id,schema.version,offset); rows.push(...page.rows); if(!page.hasMore)break; }
    if(rows.length !== schema.rowCount)throw new Error('读取行数与数据版本不一致，未导入 GW。');
    return this.rpc('analysis','import',{projectId,name:schema.name,rows,columnTypes:schema.columns.map(c=>({name:c.name,type:c.type})),operationId:`shared-browser:${projectId}:${source.id}:${schema.version}`});
  }
  async newNotebook(projectId, source, pending) {
    pending.operationId ??= crypto.randomUUID();
    pending.document ??= await this.rpc('briefer','create',{projectId,title:`${source.name} · 数据分析`,operationId:pending.operationId});
    pending.input ??= await this.rpc('briefer','import_shared_dataset',{projectId,documentId:pending.document.documentId,datasetId:source.id,datasetVersion:source.currentVersion,expectedRevision:pending.document.revision,operationId:`${pending.operationId}:input`});
    await this.rpc('briefer','open',{projectId,documentId:pending.document.documentId});
    return pending.document;
  }
}
