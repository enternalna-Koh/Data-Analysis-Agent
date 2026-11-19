import test from 'node:test'
import assert from 'node:assert/strict'
import { beginExecution, codeFingerprint, outputIsCurrent, legacyExecution } from '../integrations/briefer-extensions/local-lineage.js'
import { sqlMode, usesPlatformSQL } from '../integrations/briefer-extensions/local-sql-mode.js'
import { registerLocalExecution, executeLocalItem, visibleRunStatus } from '../integrations/briefer-extensions/local-execution.js'
import { selectCaptureNames, captureOwnershipHint, outputOwnershipHint, hasVerifiedOutputOwnership } from '../integrations/briefer-extensions/local-outputs.js'

const sources = () => [
  { id: 'input', language: 'python', source: 'value += 1\norders = pd.DataFrame({"amount": [value]})' },
  { id: 'derived', language: 'python', source: 'totals = orders.assign(doubled=orders.amount * 2)' },
  { id: 'chart', language: 'gw', source: '' },
]
test('implicit kernel captures cannot claim producer ownership even when their execution is current', () => {
  const source = { id: 'cell', language: 'python', source: 'print("retains globals")' }
  const output = { producerBlockId: 'cell', name: 'monthly', outputOwnershipHint: captureOwnershipHint(source, 'monthly') }
  assert.equal(output.outputOwnershipHint, 'implicit-python')
  assert.equal(hasVerifiedOutputOwnership(output, [source]), false)
  assert.equal(outputOwnershipHint({ producerBlockId: 'cell', name: 'monthly' }, [source]), 'implicit-python')
  assert.equal(hasVerifiedOutputOwnership({ producerBlockId: 'unknown', name: 'monthly' }, [source]), false)
})
test('only declared Python output and the SQL result variable have confirmed capture ownership', () => {
  const python = { id: 'python', language: 'python', outputName: 'monthly' }
  const sql = { id: 'sql', language: 'sql', dataframeName: 'monthly' }
  assert.equal(captureOwnershipHint(python, 'monthly'), 'explicit-python')
  assert.equal(captureOwnershipHint(python, 'other'), 'implicit-python')
  assert.equal(captureOwnershipHint(sql, 'monthly'), 'sql-result')
  assert.equal(captureOwnershipHint(sql, 'other'), 'unverified')
  assert.equal(hasVerifiedOutputOwnership({ producerBlockId: 'python', name: 'monthly' }, [python, sql]), true)
  assert.equal(hasVerifiedOutputOwnership({ producerBlockId: 'sql', name: 'monthly' }, [python, sql]), true)
  assert.equal(hasVerifiedOutputOwnership({ producerBlockId: 'python', name: 'monthly', outputOwnershipHint: 'implicit-python' }, [{ ...python, outputName: 'monthly' }]), false)
})
function completed(sources, states, blockId, executionId, status = 'succeeded') {
  const state = { ...beginExecution(sources, blockId, states, executionId, `run:${executionId}`), status }
  states.set(blockId, state)
  return { producerBlockId: blockId, sourceFingerprint: state.sourceFingerprint, executionId, name: blockId, outputId: `output:${executionId}` }
}

test('a same-source upstream rerun invalidates derived results until the derived cell reruns', () => {
  const document = sources(), states = new Map()
  const firstInput = completed(document, states, 'input', 'input:1')
  const derived = completed(document, states, 'derived', 'derived:1')
  assert(outputIsCurrent(derived, document, states))
  const nextInput = completed(document, states, 'input', 'input:2')
  assert(outputIsCurrent(nextInput, document, states))
  assert.equal(outputIsCurrent(firstInput, document, states), false)
  assert.equal(outputIsCurrent(derived, document, states), false)
  const refreshed = completed(document, states, 'derived', 'derived:2')
  assert(outputIsCurrent(refreshed, document, states))
})

test('a failed or cancelled producer cannot rebind a previous success as current', () => {
  for (const status of ['running', 'failed', 'cancelled']) {
    const document = sources(), states = new Map()
    const successful = completed(document, states, 'input', 'input:1')
    const derived = completed(document, states, 'derived', 'derived:1')
    completed(document, states, 'input', 'input:2', status)
    assert.equal(outputIsCurrent(successful, document, states), false, status)
    assert.equal(outputIsCurrent(derived, document, states), false, status)
  }
})

test('running downstream after an unexecuted upstream edit preserves stale input evidence', () => {
  const document = sources(), states = new Map()
  completed(document, states, 'input', 'input:1')
  completed(document, states, 'derived', 'derived:1')
  document[0].source = 'orders = pd.DataFrame({"amount": [999]})'
  const derivedFromOldKernel = completed(document, states, 'derived', 'derived:2')
  assert.equal(derivedFromOldKernel.sourceFingerprint, codeFingerprint(document, 'derived'))
  assert.equal(states.get('derived').staleInputs, true)
  assert.equal(outputIsCurrent(derivedFromOldKernel, document, states), false)
  completed(document, states, 'input', 'input:2')
  assert(outputIsCurrent(completed(document, states, 'derived', 'derived:3'), document, states))
})

test('execution readiness names the unfinished, failed and stale preceding cells', () => {
  const document = sources(), states = new Map()
  assert.deepEqual(beginExecution(document, 'derived', states, 'd1', 'r1').blockedBy, [{ blockId: 'input', status: 'unknown', reason: 'not-executed' }])
  completed(document, states, 'input', 'a1', 'failed')
  assert.deepEqual(beginExecution(document, 'derived', states, 'd2', 'r2').blockedBy, [{ blockId: 'input', status: 'failed', reason: 'failed' }])
  completed(document, states, 'input', 'a2')
  document[0].source += '\n# edited'
  assert.deepEqual(beginExecution(document, 'derived', states, 'd3', 'r3').blockedBy, [{ blockId: 'input', status: 'succeeded', reason: 'stale' }])
})

test('scalar-only cells also invalidate downstream DataFrames without emitting their own table', () => {
  const document = [{ id: 'parameter', language: 'python', source: 'threshold += 1' }, ...sources()]
  const states = new Map()
  completed(document, states, 'parameter', 'parameter:1')
  const data = completed(document, states, 'input', 'input:1')
  completed(document, states, 'parameter', 'parameter:2')
  assert.equal(outputIsCurrent(data, document, states), false)
})

test('saved legacy outputs remain readable until their producer executes under tracked lineage', () => {
  const document = sources(), reference = { producerBlockId: 'input', outputId: 'old', runId: 'old-run', sourceFingerprint: codeFingerprint(document, 'input') }
  const state = legacyExecution(document[0], { lastQueryTime: '2026-10-12T00:00:00Z', lastQuery: document[0].source, notebookOutputs: [reference], result: [] }, document)
  const states = new Map([['input', state]])
  assert(outputIsCurrent(reference, document, states))
  completed(document, states, 'input', 'new')
  assert.equal(outputIsCurrent(reference, document, states), false)
})

test('legacy failed and unknown executions retain readable history without claiming a fresh result', () => {
  const document = sources(), reference = { producerBlockId: 'input', outputId: 'old', runId: 'old-run', sourceFingerprint: codeFingerprint(document, 'input') }
  for (const attributes of [
    { lastQueryTime: '2026-10-12T00:00:00Z', lastQuery: document[0].source, notebookOutputs: [reference], result: [{ type: 'error', evalue: 'failed rerun' }] },
    { lastQueryTime: '2026-10-12T00:00:00Z', lastQuery: document[0].source, notebookOutputs: [reference], result: { type: 'syntax-error' } },
    { startQueryTime: '2026-10-12T00:01:00Z', lastQueryTime: '2026-10-12T00:00:00Z', lastQuery: document[0].source, notebookOutputs: [reference], result: [] },
    { notebookOutputs: [reference] },
  ]) {
    const state = legacyExecution(document[0], attributes, document)
    assert.equal(outputIsCurrent(reference, document, new Map([['input', state]])), false)
  }
  assert.equal(outputIsCurrent(reference, document, new Map()), false)
})

test('source-only SQL edits preserve their connection and explicit local mode clears it', () => {
  const remote = { dataSourceId: 'platform:default:builtin-postgres', isFileDataSource: false }
  assert.deepEqual(sqlMode(remote, { source: 'SELECT 2' }), remote)
  const local = sqlMode(remote, { isFileDataSource: true, source: 'SELECT * FROM orders' })
  assert.deepEqual(local, { dataSourceId: null, isFileDataSource: true })
  assert.equal(usesPlatformSQL(local, 'sql'), false)
  assert.equal(usesPlatformSQL({ ...remote, isFileDataSource: true }, 'sql'), false, 'old inconsistent documents must still honor explicit local mode')
  assert.equal(usesPlatformSQL(remote, 'sql'), true)
  assert.equal(usesPlatformSQL(remote, 'python'), false)
  assert.deepEqual(sqlMode(local, { dataSourceId: remote.dataSourceId }), remote)
  assert.deepEqual(sqlMode(null, {}), local)
})

test('unbound Python never captures kernel globals, including new or previously attributed frames', () => {
  const prior = Array.from({ length: 15 }, (_, index) => ({ name: `old_${index}`, blockId: 'prior' }))
  const previousNames = new Set(prior.map(frame => frame.name))
  const frames = new Map([...prior, { name: 'analysis_result', blockId: 'analysis' }].map(frame => [frame.name, frame]))
  const selected = selectCaptureNames(frames, 'analysis', previousNames)
  assert.deepEqual(selected, [])
  assert.deepEqual(selectCaptureNames(frames, 'analysis', previousNames, 'old_14'), ['old_14'])
  assert.deepEqual(selectCaptureNames(frames, 'analysis', previousNames, 'missing'), ['missing'], 'an explicit name must be validated in the kernel, not replaced with another result')
})

test('changing the explicit Python output name invalidates the previous selected snapshot', () => {
  const document = sources(), states = new Map()
  document[0].outputName = 'orders'
  const output = completed(document, states, 'input', 'input:1')
  document[0].outputName = 'other_result'
  assert.equal(outputIsCurrent(output, document, states), false)
})

test('native errors settle lineage before marking the item complete, including failures without thrown errors', async () => {
  const previous = process.env.BRIEFER_LOCAL_ONLY
  process.env.BRIEFER_LOCAL_ONLY = 'true'
  try {
    const events = [], item = { item: {}, status: { _tag: 'running' }, getStatus() { return this.status }, setCompleted(value) { events.push(`completed:${value}`); this.status = { _tag: 'completed', status: value } } }
    const batch = { *[Symbol.iterator]() { yield item }, abort() { events.push('abort') } }
    const unregister = registerLocalExecution('lineage-error', batch, {
      start: async () => events.push('running'),
      settled: async (_context, status) => events.push(`settled:${status}`),
    })
    try {
      await executeLocalItem({ documentId: 'lineage-error', item, block: { getAttribute() {} }, batch, tag: 'python' }, async deferred => deferred.setCompleted('error'))
      assert.deepEqual(events, ['running', 'settled:error', 'abort', 'completed:error'])
    } finally { unregister() }
  } finally {
    if (previous === undefined) delete process.env.BRIEFER_LOCAL_ONLY
    else process.env.BRIEFER_LOCAL_ONLY = previous
  }
})

test('cancellation while storing lineage cannot finish as a successful output', async () => {
  const previous = process.env.BRIEFER_LOCAL_ONLY
  process.env.BRIEFER_LOCAL_ONLY = 'true'
  try {
    const settled = [], item = { item: {}, status: { _tag: 'running' }, getStatus() { return this.status }, setCompleted(value) { this.status = { _tag: 'completed', status: value } } }
    const batch = { *[Symbol.iterator]() { yield item }, abort() {} }
    const unregister = registerLocalExecution('lineage-cancel', batch, {
      capture: async () => {},
      settled: async (_context, status) => { settled.push(status); item.status = { _tag: 'aborting' } },
    })
    try {
      await executeLocalItem({ documentId: 'lineage-cancel', item, block: { getAttribute() {} }, batch, tag: 'python' }, async deferred => deferred.setCompleted('success'))
      assert.deepEqual(settled, ['success', 'aborted'])
      assert.equal(item.status.status, 'aborted')
    } finally { unregister() }
  } finally {
    if (previous === undefined) delete process.env.BRIEFER_LOCAL_ONLY
    else process.env.BRIEFER_LOCAL_ONLY = previous
  }
})

test('a persisted terminal run is publicly ready only after its document lock is released', () => {
  const active = new Map(), run = { runId: 'persisting-run', status: 'running' }
  active.set(run.runId, run)
  for (const terminal of ['succeeded', 'failed', 'cancelled', 'interrupted']) {
    run.status = terminal // The persisted record is now readable, but finish still owns the lock.
    assert.equal(visibleRunStatus(run.status, active.has(run.runId)), 'capturing')
    assert.equal(run.status, terminal, 'presentation must not overwrite the real outcome or cancellation semantics')
    active.delete(run.runId)
    assert.equal(visibleRunStatus(run.status, active.has(run.runId)), terminal)
    active.set(run.runId, run)
  }
  assert.equal(visibleRunStatus('cancelling', true), 'cancelling')
  assert.equal(visibleRunStatus('queued', true), 'queued')
  assert.equal(visibleRunStatus('running', true), 'running')
})
