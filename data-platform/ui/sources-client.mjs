const prefix = '/api/analysis/v1/shared';

export class DataSourcesClient {
  constructor(workspaceId) { this.workspaceId = workspaceId; }
  async request(path, input, { signal } = {}) {
    const response = await fetch(`${prefix}/${path}?workspaceId=${encodeURIComponent(this.workspaceId)}`, {
      credentials: 'same-origin',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
      headers: { 'content-type': 'application/json' },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }),
    });
    let body;
    try { body = await response.json(); }
    catch { throw new Error('服务暂时无法响应，请稍后重试。'); }
    if (!response.ok || !body.ok) throw Object.assign(new Error(body.error?.message ?? '数据源请求失败'), { code: body.error?.code, status: response.status });
    return body.value;
  }
  connections() { return this.request('connections'); }
  fileImportTargets() { return this.request('file-import-targets'); }
  createImportDatabase(input) { return this.request('file-import-databases', input); }
  realtimeSources(options) { return this.request('realtime-sources',undefined,options); }
  realtimeControl(id,action,input) { return this.request(`realtime-sources/${encodeURIComponent(id)}/${action}`,input); }
  save(input) { return this.request('connections', input); }
  test(input) { return this.request('connections/test', input); }
  refresh(id) { return this.request(`connections/${encodeURIComponent(id)}/refresh`, {}); }
  schema(id) { return this.request(`connections/${encodeURIComponent(id)}/schema`); }
  history() { return this.request('connection-refreshes'); }
  query(id, input) { return this.request(`connections/${encodeURIComponent(id)}/queries`, input); }
  queries(options) { return this.request('connection-queries', undefined, options); }
  queryJob(id, options) { return this.request(`connection-queries/${encodeURIComponent(id)}`, undefined, options); }
  cancelQuery(id) { return this.request(`connection-queries/${encodeURIComponent(id)}/cancel`, {}); }
  materialize(id, input) { return this.request(`connection-queries/${encodeURIComponent(id)}/materialize`, input); }
  async semanticProjects() {
    const [projects, models] = await Promise.all([this.request('semantic-projects'), this.request('models')]);
    return projects.map(project => ({ ...project, modelCount: models.filter(model => model.semanticProjectId === project.id).length }));
  }
}

export const activeQuery = job => ['queued', 'running', 'cancelling'].includes(job?.status);
export const queryStatusLabels = { queued: '排队中', running: '执行中', cancelling: '正在取消', succeeded: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
export const requiresPartialConfirmation = result => !!result?.truncated || Number(result?.offset || 0) > 0;
export function previewTable(connection, database, schema, table) {
  return { ...(connection.provider === 'snowflake' && database ? { database } : {}), schema, name: table.physicalName || table.name, ...(table.datasetId ? { datasetId: table.datasetId } : {}) };
}
export function tableSql(connection, database, schema, table) {
  const selected = previewTable(connection, database, schema, table);
  return `SELECT *\nFROM ${[selected.database, selected.schema, selected.name].filter(value => value != null && value !== '').map(value => `"${String(value).replaceAll('"', '""')}"`).join('.')}\nLIMIT 100`;
}
export function jobMetadata(job) {
  const { result, ...metadata } = job;
  return { ...metadata, ...(result ? { rowCount: result.rowCount, truncated: result.truncated } : {}) };
}

export function connectionForm(connection,provider=connection?.provider??'snowflake') {
  return {
    name: connection?.name ?? '', description: connection?.description ?? '',
    provider,host:'',port:5432,sslMode:'verify-full',account: '', username: '', database: '', warehouse: '', schema: provider==='postgresql'?'public':'', role: '', authType: provider==='postgresql'?'password':'keypair',
    fileImportEnabled: false, databaseCreationEnabled: false,
    ...connection?.config, allowedSchemasText: connection?.config?.allowedSchemas?.join('\n') ?? '', allowedImportSchemasText: connection?.config?.allowedImportSchemas?.join('\n') ?? '', privateKey: '', passphrase: '', password: '',
  };
}

export function connectionInput(form, connection) {
  const provider=form.provider??'snowflake';
  const keys=provider==='postgresql'?['host','username','database','schema','authType','sslMode']:['account','username','database','warehouse','schema','role','authType'];
  const config = Object.fromEntries(keys.map(key => [key, String(form[key] ?? '').trim()]));
  if(provider==='postgresql'){
    config.port=Number(form.port);
    // Sending a singleton explicitly also lets an edit narrow a previous multi-schema grant.
    const schemaText=String(form.allowedSchemasText??'').trim();
    config.allowedSchemas=schemaText?schemaText.split(/\r?\n/).map(name=>name.trim()).filter(Boolean):[config.schema];
    config.fileImportEnabled = form.fileImportEnabled === true;
    config.databaseCreationEnabled = form.databaseCreationEnabled === true;
    const importSchemasText=String(form.allowedImportSchemasText??'').trim();
    config.allowedImportSchemas=importSchemasText?importSchemasText.split(/\r?\n/).map(name=>name.trim()).filter(Boolean):[config.schema];
  }
  const secretKeys = config.authType === 'password' ? ['password'] : ['privateKey', 'passphrase'];
  const credentials = Object.fromEntries(secretKeys.filter(key => form[key] !== '').map(key => [key, form[key]]));
  return { ...(connection?.id ? { id: connection.id, ...(connection.revision == null ? {} : { expectedRevision: connection.revision }) } : {}), name: form.name.trim(), description: form.description.trim(), provider, config, credentials };
}

export function connectionMissingFields(form, connection) {
  const fields=[['name', '连接名称'], ...(form.provider==='postgresql'?[['host','Host'],['schema','Schema']]:[['account','Account']]), ['username', 'Username'], ['database', 'Database']];
  const missing = fields.filter(([key]) => !form[key]?.trim()).map(([, label]) => label);
  const keepsCredentials = connection?.hasCredentials && connection.config.authType === form.authType;
  if (!keepsCredentials && !(form.authType === 'password' ? form.password : form.privateKey)?.trim()) missing.push(form.authType === 'password' ? '密码' : '私钥');
  return missing;
}
