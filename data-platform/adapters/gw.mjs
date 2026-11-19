import { modelMethods } from './models.mjs';
import { connectionMethods } from '../connections/adapter.mjs';
import { semanticMethods } from '../semantic/adapter.mjs';
import { fileMethods } from './files.mjs';
/** GW boundary: only data-directory/query contracts are exposed to Graphic Walker. */
export function createGwDataAdapter({ baseUrl, fetcher = fetch } = {}) {
  const call = async (path, options = {}) => {
    const response = await fetcher(`${baseUrl}${path}`, { ...options, headers:{'content-type':'application/json',...(options.headers??{})} });
    const value = await response.json();
    if (!response.ok || !value.ok) throw Object.assign(new Error(value.error?.message ?? '数据服务请求失败'), { code:value.error?.code, status:response.status });
    return value.value;
  };
  return Object.freeze({
    ...modelMethods(call),
    ...connectionMethods(call),
    ...semanticMethods(call),
    ...fileMethods({ call, baseUrl, fetcher }),
    listDatasets: workspaceId => call(`/api/data/v1/workspaces/${encodeURIComponent(workspaceId)}/datasets`),
    getSchema: (datasetId, version) => call(`/api/data/v1/datasets/${encodeURIComponent(datasetId)}/schema${version ? `?version=${version}` : ''}`),
    query: payload => call('/api/data/v1/query', {method:'POST',body:JSON.stringify(payload)}),
    ingestDataset: payload => call('/api/data/v1/datasets/ingest', {method:'POST',body:JSON.stringify(payload)}),
  });
}
