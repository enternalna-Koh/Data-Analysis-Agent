export const DATA_API_PREFIX = '/api/data/v1';

export const methods = Object.freeze({
  workspaces: 'workspaces',
  files: 'files',
  datasets: 'datasets',
  schema: 'schema',
  query: 'query',
  registerResult: 'register_result',
  uploadFile: 'upload_file',
  ingestDataset: 'ingest_dataset',
});

export function requireWorkspace(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)) {
    const error = new Error('无效的工作区 ID');
    error.code = 'INVALID_WORKSPACE'; error.status = 400; throw error;
  }
  return value;
}

export function requireDataset(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)) {
    const error = new Error('无效的数据集 ID');
    error.code = 'INVALID_DATASET'; error.status = 400; throw error;
  }
  return value;
}
