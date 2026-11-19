// Connections remain owned by data-platform. Its service token never enters code or the browser.
const abortError = () => Object.assign(new Error('Query cancelled'), { code: 'CANCELLED' })
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
export function platformSource(value, projectId) {
  if (!String(value ?? '').startsWith('platform:')) return null
  const match = /^platform:(default|p_[a-f0-9]{24}):([a-zA-Z0-9_-]{1,128})$/.exec(value)
  if (!match || !['default', projectId].includes(match[1])) throw Object.assign(new Error('Connection is outside this notebook project'), { code: 'SOURCE_NOT_FOUND' })
  return { workspaceId: match[1], connectionId: match[2] }
}
export function nativeColumns(columns) { return columns.map(column => ({ name: column.name ?? column.key, type: column.type === 'number' ? 'float64' : column.type === 'boolean' ? 'bool' : column.type === 'date' ? 'datetime64[ns]' : 'object' })) }
export function nativeSQLResult(output, page = 0, size = 50) {
  return { version: 3, type: 'success', columns: nativeColumns(output.columns), count: output.rowCount,
    rows: output.rows.slice(page * size, (page + 1) * size), page, pageSize: size, pageCount: Math.max(1, Math.ceil(output.rowCount / size)),
    dashboardPage: 0, dashboardPageSize: 6, dashboardPageCount: Math.max(1, Math.ceil(output.rowCount / 6)), dashboardRows: output.rows.slice(0, 6) }
}
export async function runPlatformQuery({ source, sql, item, fetcher = fetch, now = Date.now, wait = sleep }) {
  const origin = process.env['DATA_PLATFORM_API_URL']
  const token = process.env['DATA_CONNECTION_SERVICE_TOKEN']
  if (!origin || !token) throw new Error('Data Sources service is not configured for Notebook SQL')
  const base = `${origin.replace(/\/$/, '')}/api/data/v1/workspaces/${encodeURIComponent(source.workspaceId)}`
  const call = async (path, payload) => {
    const response = await fetcher(base + path, { method: payload ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-dsh-connection-service': token }, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(15000) })
    const envelope = await response.json()
    if (!response.ok || envelope.ok === false) throw Object.assign(new Error(envelope.error?.message ?? 'Connection query failed'), { code: envelope.error?.code })
    return envelope.value ?? envelope
  }
  if (item.getStatus()._tag === 'aborting') throw abortError()
  let job = await call(`/connections/${encodeURIComponent(source.connectionId)}/queries`, { kind: 'query', sql, limit: 10000 })
  let cancelReason = null
  const deadline = now() + 120000
  while (['queued', 'running', 'cancelling'].includes(job.status)) {
    if ((item.getStatus()._tag === 'aborting' || now() > deadline) && !cancelReason) {
      cancelReason = item.getStatus()._tag === 'aborting' ? 'user' : 'timeout'
      await call(`/connection-queries/${job.id}/cancel`, {})
    }
    if (now() > deadline + 30000) throw Object.assign(new Error('Connection cancellation could not be confirmed'), { code: 'CANCELLATION_UNCONFIRMED' })
    await wait(200)
    job = await call(`/connection-queries/${job.id}`)
  }
  // User cancellation remains cancellation even if it races with the deadline.
  // A timeout-driven cancellation must remain a failed timeout, not pretend the
  // user requested it. Preserve the connector's already-sanitized error code.
  if (cancelReason === 'user' || item.getStatus()._tag === 'aborting') throw abortError()
  if (cancelReason === 'timeout') throw Object.assign(new Error('Connection query exceeded 120 seconds; cancellation was requested.'), { code: 'CONNECTION_TIMEOUT' })
  if (job.status === 'cancelled') throw abortError()
  if (job.status !== 'succeeded' || !job.result) throw Object.assign(new Error(job.error?.message ?? `Connection query ${job.status}`), { code: job.error?.code ?? 'CONNECTION_QUERY_FAILED' })
  if (job.result.truncated) throw Object.assign(new Error('Query exceeds the 10,000-row Notebook connection limit. Aggregate or add an explicit SQL LIMIT before using this result.'), { code: 'INCOMPLETE_RESULT' })
  return { ...job.result, queryJobId: job.id, connectionId: source.connectionId, connectionWorkspaceId: source.workspaceId }
}

export function dataframeInputCode(name, result) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name ?? '')) throw new Error('Invalid DataFrame name')
  const payload = Buffer.from(JSON.stringify({ rows: result.rows, columns: result.columns })).toString('base64')
  return `import json as _nida_json, base64 as _nida_b64\nimport pandas as _nida_pd\n_nida_payload = _nida_json.loads(_nida_b64.b64decode(${JSON.stringify(payload)}).decode('utf-8'))\n${name} = _nida_pd.DataFrame(_nida_payload['rows'], columns=[c['name'] for c in _nida_payload['columns']])\nfor _nida_column in _nida_payload['columns']:\n    if _nida_column['type'] == 'number':\n        ${name}[_nida_column['name']] = _nida_pd.to_numeric(${name}[_nida_column['name']])\n    elif _nida_column['type'] == 'date':\n        ${name}[_nida_column['name']] = _nida_pd.to_datetime(${name}[_nida_column['name']], errors='raise')\ndel _nida_payload\n`
}
