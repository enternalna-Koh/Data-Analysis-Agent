/** Browser-side client for the authenticated DSH data-platform proxy. */
export class SharedDataClient {
  constructor(base = '/api/analysis/v1/shared') { this.base = base; }
  async request(path, options = {}) {
    const response = await fetch(`${this.base}${path}`, { ...options, credentials:'same-origin', headers:{'content-type':'application/json',...(options.headers??{})} });
    const body = await response.json();
    if (!response.ok || !body.ok) throw Object.assign(new Error(body.error?.message ?? '共享数据请求失败'),{code:body.error?.code,status:response.status});
    return body.value;
  }
  listDatasets(workspaceId = 'default') { return this.request(`/datasets?workspaceId=${encodeURIComponent(workspaceId)}`); }
  listFiles(workspaceId = 'default') { return this.request(`/files?workspaceId=${encodeURIComponent(workspaceId)}`); }
  schema(datasetId, version) { return this.request(`/schema/${encodeURIComponent(datasetId)}${version?`?version=${version}`:''}`); }
  query(payload) { return this.request('/query',{method:'POST',body:JSON.stringify(payload)}); }
  async readAll(datasetId, version = 1) {
    const schema = await this.schema(datasetId, version), rows = [];
    let offset = 0;
    while (true) {
      const page = await this.query({datasetId,version,columns:schema.columns.map(c=>c.name),limit:1000,offset});
      rows.push(...page.rows); if (!page.hasMore) return {schema,rows}; offset += page.limit;
    }
  }
}
