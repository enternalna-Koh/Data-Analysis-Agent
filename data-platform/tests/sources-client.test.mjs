import test from 'node:test';
import assert from 'node:assert/strict';
import { DataSourcesClient, connectionForm, connectionInput, connectionMissingFields, previewTable, tableSql, activeQuery, jobMetadata, requiresPartialConfirmation } from '../ui/sources-client.mjs';

test('editing a saved connection omits blank secrets and carries its revision', () => {
  const saved = { id: 'con_a', revision: 7, name: 'Warehouse', description: '', hasCredentials: true, config: { account: 'org-account', username: 'analyst', database: 'ANALYTICS', authType: 'keypair' } };
  const form = connectionForm(saved);
  assert.deepEqual(connectionMissingFields(form, saved), []);
  const input = connectionInput(form, saved);
  assert.equal(input.expectedRevision, 7);
  assert.deepEqual(input.credentials, {});
  assert.equal(Object.hasOwn(form, 'hasCredentials'), false);
  form.authType = 'password';
  assert.deepEqual(connectionMissingFields(form, saved), ['密码']);
});

test('credential payload sends only the selected authentication mode and preserves secret bytes', () => {
  const form = { ...connectionForm(), name: ' Warehouse ', account: ' org-account ', username: 'analyst', database: 'ANALYTICS', privateKey: 'PEM\ncontent\n', passphrase: ' key phrase ', password: ' password ' };
  const keypair = connectionInput(form);
  assert.equal(keypair.name, 'Warehouse');
  assert.equal(keypair.config.account, 'org-account');
  assert.deepEqual(keypair.credentials, { privateKey: 'PEM\ncontent\n', passphrase: ' key phrase ' });
  assert.deepEqual(connectionInput({ ...form, authType: 'password' }).credentials, { password: ' password ' });
});

test('test requests retain workspace authorization context and expose unsuccessful test results', async t => {
  let call;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    call = { url, options };
    return { ok: true, json: async () => ({ ok: true, value: { success: false, error: { message: 'Credentials rejected' } } }) };
  });
  const client = new DataSourcesClient('workspace/中文');
  const result = await client.test({ id: 'con_a' });
  assert.equal(call.url, '/api/analysis/v1/shared/connections/test?workspaceId=workspace%2F%E4%B8%AD%E6%96%87');
  assert.equal(call.options.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(call.options.body), { id: 'con_a' });
  assert.equal(result.success, false);
  assert.equal(result.error.message, 'Credentials rejected');
});

test('preview selects the dataset identity and its physical table rather than a duplicate display name', () => {
  const table = { name: 'Customers', physicalName: 'ds_customers_version_2', datasetId: 'data_2' };
  assert.deepEqual(previewTable({ provider: 'postgresql' }, 'chinook', 'public', table), { schema: 'public', name: 'ds_customers_version_2', datasetId: 'data_2' });
  assert.equal(tableSql({ provider: 'postgresql' }, 'chinook', 'public', table), 'SELECT *\nFROM "public"."ds_customers_version_2"\nLIMIT 100');
  assert.equal(tableSql({ provider: 'snowflake' }, 'Test"DB', 'Mixed Schema', { name: 'table"; --' }), 'SELECT *\nFROM "Test""DB"."Mixed Schema"."table""; --"\nLIMIT 100');
});

test('all query operations preserve workspace scope, encode IDs and pass explicit partial-result consent', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => ({ ok: true, value: { id: 'query_1' } }) }; });
  const client = new DataSourcesClient('workspace/2');
  const input = { kind: 'preview', table: { schema: 'public', name: 'ds_1', datasetId: 'd1' }, limit: 100, offset: 200 };
  await client.query('conn / 1', input);
  await client.queries();
  await client.queryJob('query/1');
  await client.cancelQuery('query/1');
  await client.materialize('query/1', { name: 'Customer sample', operationId: 'op1', acceptTruncated: true });
  assert.deepEqual(calls.map(call => call.url), [
    '/api/analysis/v1/shared/connections/conn%20%2F%201/queries?workspaceId=workspace%2F2',
    '/api/analysis/v1/shared/connection-queries?workspaceId=workspace%2F2',
    '/api/analysis/v1/shared/connection-queries/query%2F1?workspaceId=workspace%2F2',
    '/api/analysis/v1/shared/connection-queries/query%2F1/cancel?workspaceId=workspace%2F2',
    '/api/analysis/v1/shared/connection-queries/query%2F1/materialize?workspaceId=workspace%2F2',
  ]);
  assert.ok(calls.every(call => call.options.credentials === 'same-origin'));
  assert.deepEqual(JSON.parse(calls[0].options.body), input);
  assert.equal(calls[1].options.method, undefined);
  assert.deepEqual(JSON.parse(calls[3].options.body), {});
  assert.deepEqual(JSON.parse(calls[4].options.body), { name: 'Customer sample', operationId: 'op1', acceptTruncated: true });
});

test('query polling requests can be aborted when their dialog or workspace closes', async t => {
  let signal;
  t.mock.method(globalThis, 'fetch', async (_url, options) => { signal = options.signal; return { ok: true, json: async () => ({ ok: true, value: [] }) }; });
  const controller = new AbortController();
  await new DataSourcesClient('workspace1').queries({ signal: controller.signal });
  assert.equal(signal.aborted, false);
  controller.abort();
  assert.equal(signal.aborted, true);
});

test('the last page still requires partial-result confirmation and terminal jobs stop polling', () => {
  assert.equal(requiresPartialConfirmation({ truncated: false, offset: 200, rowCount: 3 }), true);
  assert.equal(requiresPartialConfirmation({ truncated: true, offset: 0 }), true);
  assert.equal(requiresPartialConfirmation({ truncated: false, offset: 0 }), false);
  for (const status of ['queued', 'running', 'cancelling']) assert.equal(activeQuery({ status }), true);
  for (const status of ['succeeded', 'failed', 'cancelled', 'interrupted']) assert.equal(activeQuery({ status }), false);
  assert.deepEqual(jobMetadata({ id: 'q1', status: 'succeeded', result: { columns: [{ name: 'account' }], rows: [{ account: 'private result' }], rowCount: 1, truncated: false } }), { id: 'q1', status: 'succeeded', rowCount: 1, truncated: false });
});

test('query failures retain the safe server message and are never presented as successful results', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 403, json: async () => ({ ok: false, error: { code: 'QUERY_NOT_ALLOWED', message: '仅允许只读查询' } }) }));
  await assert.rejects(new DataSourcesClient('workspace1').query('c1', { kind: 'query', sql: 'DELETE FROM data' }), error => error.code === 'QUERY_NOT_ALLOWED' && error.status === 403 && error.message === '仅允许只读查询');
});
