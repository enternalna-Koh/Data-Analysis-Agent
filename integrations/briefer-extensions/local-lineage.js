import { createHash } from 'node:crypto'

const canonical = value => JSON.stringify((function normalize(value) {
  return Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value
})(value))
const hash = value => createHash('sha256').update(canonical(value)).digest('hex')
const idOf = source => source.blockId ?? source.id
const code = source => ['python', 'sql'].includes(source.language)
const preceding = (sources, blockId) => sources.slice(0, sources.findIndex(source => idOf(source) === blockId)).filter(code)

// Keep the existing source fingerprint format so saved outputs remain readable.
export function codeFingerprint(sources, blockId) {
  const index = sources.findIndex(source => idOf(source) === blockId)
  return hash(sources.slice(0, index + 1).filter(code).map(source => ({ id: idOf(source), language: source.language,
    source: source.source, dataSourceId: source.dataSourceId ?? null, dataframeName: source.dataframeName ?? null,
    isFileDataSource: source.isFileDataSource ?? null, ...(source.outputName ? { outputName: source.outputName } : {}) })))
}

export function dependencyFingerprint(sources, blockId, states) {
  return hash(preceding(sources, blockId).map(source => {
    const state = states.get(idOf(source))
    return { blockId: idOf(source), executionId: state?.executionId ?? null, status: state?.status ?? 'unknown' }
  }))
}

export function executionIsCurrent(state, sources, blockId, states) {
  return !!state && state.status === 'succeeded' && !state.staleInputs &&
    state.sourceFingerprint === codeFingerprint(sources, blockId) &&
    (!state.dependencyFingerprint || state.dependencyFingerprint === dependencyFingerprint(sources, blockId, states))
}

export function beginExecution(sources, blockId, states, executionId, runId) {
  const blockedBy = preceding(sources, blockId).filter(source => !executionIsCurrent(states.get(idOf(source)), sources, idOf(source), states)).map(source => {
    const state = states.get(idOf(source))
    return { blockId: idOf(source), status: state?.status ?? 'unknown', reason: state?.status === 'succeeded' ? 'stale' : state?.status ?? 'not-executed' }
  })
  return { executionId, runId, status: 'running', sourceFingerprint: codeFingerprint(sources, blockId),
    dependencyFingerprint: dependencyFingerprint(sources, blockId, states),
    staleInputs: blockedBy.length > 0, blockedBy }
}

export function outputIsCurrent(output, sources, states) {
  if (!output || !sources.some(source => idOf(source) === output.producerBlockId) ||
    output.sourceFingerprint !== codeFingerprint(sources, output.producerBlockId)) return false
  const state = states.get(output.producerBlockId)
  // Existing notebooks acquire execution lineage when their cells next run.
  // Historical snapshots can still be explicitly pinned regardless of freshness.
  if (!output.executionId) return !!state?.legacy && executionIsCurrent(state, sources, output.producerBlockId, states)
  return output.executionId === state?.executionId && executionIsCurrent(state, sources, output.producerBlockId, states)
}

export function legacyExecution(source, attributes, sources) {
  const reference = attributes.notebookOutputs?.[0]
  const result = attributes.result
  const failed = Array.isArray(result) ? result.some(output => output?.type === 'error') : result && result.type !== 'success'
  const unfinished = Date.parse(attributes.startQueryTime) > Date.parse(attributes.lastQueryTime)
  return { legacy: true, executionId: `legacy:${reference?.runId ?? attributes.lastQueryTime ?? 'unexecuted'}`,
    status: !attributes.lastQueryTime ? 'unknown' : failed ? 'failed' : unfinished ? 'unknown' : 'succeeded',
    sourceFingerprint: reference?.sourceFingerprint ?? (attributes.lastQuery === source.source ? codeFingerprint(sources, idOf(source)) : '') }
}
