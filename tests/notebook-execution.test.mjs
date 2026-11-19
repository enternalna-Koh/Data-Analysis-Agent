import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { registerLocalExecution, executeLocalItem } from '../integrations/briefer-extensions/local-execution.js'
import { OutputStore } from '../integrations/briefer-extensions/local-outputs.js'
import { platformSource, dataframeInputCode, nativeSQLResult, runPlatformQuery } from '../integrations/briefer-extensions/local-platform-sql.js'

const local = process.env.BRIEFER_LOCAL_ONLY; process.env.BRIEFER_LOCAL_ONLY = 'true'
test.after(() => { if (local === undefined) delete process.env.BRIEFER_LOCAL_ONLY; else process.env.BRIEFER_LOCAL_ONLY = local })
function setup(renderer) {
  const documentId = randomUUID(), values = { renderer }, block = { getAttribute: key => values[key], setAttribute: (key, value) => { values[key] = value } }
  const item = { item: {}, status: { _tag: 'running' }, getStatus() { return this.status }, setCompleted(status) { this.status = { _tag: 'completed', status } }, getBlockId() { return 'block' } }
  const batch = { aborted: false, *[Symbol.iterator]() { yield item }, abort() { this.aborted = true } }
  return { documentId, item, block, batch, values, tag: 'python' }
}
test('completion is deferred until a fixed output is captured', async () => {
  const context = setup(), events = []
  const unregister = registerLocalExecution(context.documentId, context.batch, { capture: async () => { assert.equal(context.item.getStatus()._tag, 'running'); events.push('capture') } })
  await executeLocalItem(context, async item => { events.push('code'); item.setCompleted('success') })
  unregister(); assert.deepEqual(events, ['code', 'capture']); assert.equal(context.item.getStatus().status, 'success')
})
test('failed capture fails the current item and stops later execution', async () => {
  const context = setup()
  const unregister = registerLocalExecution(context.documentId, context.batch, { capture: async () => { throw new Error('capture failed') } })
  await executeLocalItem(context, async item => item.setCompleted('success')); unregister()
  assert.equal(context.item.getStatus().status, 'error'); assert.equal(context.batch.aborted, true)
})
test('GW execution cannot fall through to the native chart engine', async () => {
  const context = setup('gw'); let native = false, rendered = false
  const unregister = registerLocalExecution(context.documentId, context.batch, { visualize: async () => { rendered = true } })
  await executeLocalItem(context, async () => { native = true }); unregister()
  assert.equal(native, false); assert.equal(rendered, true); assert.equal(context.item.getStatus().status, 'success')
  const missing = setup('gw'); await executeLocalItem(missing, async () => { native = true })
  assert.equal(native, false); assert.equal(missing.item.getStatus().status, 'error')
})
test('cancellation during capture never marks an output run successful', async () => {
  const context = setup()
  const unregister = registerLocalExecution(context.documentId, context.batch, { capture: async () => { context.item.status = { _tag: 'aborting' } } })
  await executeLocalItem(context, async item => item.setCompleted('success')); unregister()
  assert.equal(context.item.getStatus().status, 'aborted'); assert.equal(context.batch.aborted, true)
})

test('stale upstream input blocks SQL and Python before either executor or capture runs', async () => {
  for (const tag of ['python', 'sql']) {
    const context = { ...setup(), tag }, events = [], blockers = [{ blockId: 'upstream', reason: 'stale' }]
    const unregister = registerLocalExecution(context.documentId, context.batch, {
      start: async () => { context.values.notebookExecution = { staleInputs: true, blockedBy: blockers } },
      execute: async () => { events.push('platform-execute') },
      capture: async () => { events.push('capture') },
      fail: async (_context, error) => { events.push(error.code); assert.deepEqual(error.blockedBy, blockers) },
      settled: async (_context, status) => events.push(`settled:${status}`),
    })
    try { await executeLocalItem(context, async () => events.push('native-execute')) }
    finally { unregister() }
    assert.deepEqual(events, ['STALE_UPSTREAM', 'settled:error'])
    assert.equal(context.item.status.status, 'error'); assert.equal(context.batch.aborted, true)
  }
})

test('cancelling while start is being persisted never invokes the native executor', async () => {
  const context = setup(); let executed = false
  const unregister = registerLocalExecution(context.documentId, context.batch, { start: async () => { context.item.status = { _tag: 'aborting' } } })
  try { await executeLocalItem(context, async () => { executed = true }) } finally { unregister() }
  assert.equal(executed, false); assert.equal(context.item.status.status, 'aborted'); assert.equal(context.batch.aborted, true)
})

test('failure-persistence exceptions cannot strand a native item in running status', async () => {
  for (const phase of ['start', 'capture', 'settled']) {
    const context = setup(), events = []
    const unregister = registerLocalExecution(context.documentId, context.batch, {
      start: async () => { if (phase === 'start') throw new Error('start failed') },
      capture: async () => { if (phase === 'capture') throw new Error('capture failed') },
      settled: async (_context, status) => { events.push(status); if (phase === 'settled') throw new Error('settle failed') },
      fail: async () => { throw new Error('failure persistence failed') },
    })
    try { await assert.rejects(executeLocalItem(context, async item => item.setCompleted('success')), error => error instanceof AggregateError && error.errors[0].message === 'failure persistence failed') }
    finally { unregister() }
    assert.equal(context.item.status.status, 'error', phase); assert.equal(context.batch.aborted, true, phase)
    assert.equal(events.length, 1, 'settlement must still be attempted after an earlier reporting failure')
  }
})

test('cancellation settlement and failure persistence errors still finish as aborted', async () => {
  const context = setup(); let settled = 0
  const unregister = registerLocalExecution(context.documentId, context.batch, {
    capture: async () => {},
    settled: async () => { if (++settled === 1) context.item.status = { _tag: 'aborting' }; else throw new Error('cancel settlement failed') },
    fail: async () => { throw new Error('cancel persistence failed') },
  })
  try { await assert.rejects(executeLocalItem(context, async item => item.setCompleted('success')), AggregateError) } finally { unregister() }
  assert.equal(settled, 2); assert.equal(context.item.status.status, 'aborted'); assert.equal(context.batch.aborted, true)
})

test('a batch abort error still closes the failed current item', async () => {
  const context = setup(); context.batch.abort = () => { throw new Error('abort failed') }
  const unregister = registerLocalExecution(context.documentId, context.batch, {})
  try { await assert.rejects(executeLocalItem(context, async item => item.setCompleted('error')), /abort failed/) } finally { unregister() }
  assert.equal(context.item.status.status, 'error')
})
test('per-block fixed output survives a later overwrite and is scoped to its document', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-notebook-output-'))
  try {
    const store = new OutputStore(directory), workspaceId = randomUUID(), documentId = randomUUID(), runId = randomUUID()
    const first = await store.put({ workspaceId, documentId, runId, producerBlockId: 'first' }, { name: 'data', rowCount: 1, columns: [{ key: 'amount', type: 'int64' }], rows: [{ amount: 17 }] })
    const later = await store.put({ workspaceId, documentId, runId, producerBlockId: 'later' }, { name: 'data', rowCount: 1, columns: [{ key: 'amount', type: 'int64' }], rows: [{ amount: 19 }] })
    assert.notEqual(first.outputId, later.outputId); assert.deepEqual((await store.read(workspaceId, documentId, first.outputId)).rows, [{ amount: 17 }])
    assert.equal(first.columns[0].fid, 'amount'); assert.equal(first.columns[0].type, 'number')
    assert.equal(await store.read(workspaceId, randomUUID(), first.outputId), null)
    assert.equal((await store.list(workspaceId, documentId, runId)).length, 2)
    await assert.rejects(store.read(workspaceId, documentId, '../escape'))
  } finally { await rm(directory, { recursive: true, force: true }) }
})
test('connection references cannot escape the Notebook project; data input contains no token', () => {
  const project = 'p_1234567890abcdef12345678'
  assert.deepEqual(platformSource('platform:default:builtin-postgres', project), { workspaceId: 'default', connectionId: 'builtin-postgres' })
  assert.throws(() => platformSource('platform:p_aaaaaaaaaaaaaaaaaaaaaaaa:builtin-postgres', project))
  assert.equal(platformSource('native-source', project), null)
  const code = dataframeInputCode('orders', { columns: [{ name: 'amount', type: 'number' }], rows: [{ amount: 3 }] })
  assert.match(code, /orders = _nida_pd.DataFrame/); assert.doesNotMatch(code, /TOKEN|authorization|x-dsh/)
  assert.throws(() => dataframeInputCode('bad;exec()', { rows: [], columns: [] }))
  assert.equal(nativeSQLResult({ rowCount: 1, rows: [{ value: 3 }], columns: [{ name: 'value', type: 'number' }] }).columns[0].type, 'float64')
})
test('platform SQL rejects partial data and returns complete results only', async () => {
  const oldURL = process.env.DATA_PLATFORM_API_URL, oldToken = process.env.DATA_CONNECTION_SERVICE_TOKEN
  process.env.DATA_PLATFORM_API_URL = 'http://localhost:8096'; process.env.DATA_CONNECTION_SERVICE_TOKEN = 'test-token'
  try {
    const context = setup(), source = { workspaceId: 'default', connectionId: 'builtin-postgres' }
    const fetcher = async (url, args) => { assert.equal(args.headers['x-dsh-connection-service'], 'test-token'); return { ok: true, json: async () => ({ ok: true, value: { id: 'job', status: 'succeeded', result: { truncated: true, rows: [], columns: [] } } }) } }
    await assert.rejects(runPlatformQuery({ source, sql: 'SELECT 1', item: context.item, fetcher }), error => error.code === 'INCOMPLETE_RESULT')
  } finally {
    for (const [key, value] of [['DATA_PLATFORM_API_URL', oldURL], ['DATA_CONNECTION_SERVICE_TOKEN', oldToken]]) if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
})
