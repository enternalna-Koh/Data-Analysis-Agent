// Narrow queue hook. Briefer remains the only SQL/Python executor.
const handlers = new Map()

// A durable terminal record may become visible just before its document lock is
// released. Clients must still wait during that final persistence window.
export function visibleRunStatus(status, isActive) {
  return isActive && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status) ? 'capturing' : status
}

export function registerLocalExecution(documentId, batch, hooks) {
  const entry = { items: new Set([...batch].map(item => item.item)), hooks }
  const entries = handlers.get(documentId) ?? new Set()
  entries.add(entry); handlers.set(documentId, entries)
  return () => { entries.delete(entry); if (!entries.size) handlers.delete(documentId) }
}

export async function executeLocalItem(context, execute) {
  if (process.env['BRIEFER_LOCAL_ONLY'] !== 'true') return execute(context.item)
  const { item, block, batch } = context
  const entry = [...(handlers.get(context.documentId) ?? [])].find(value => value.items.has(item.item))
  const isGW = block?.getAttribute('renderer') === 'gw'
  if (!entry) {
    // Never let a GW carrier fall through to Briefer's native chart computation.
    if (isGW) { block.setAttribute('error', 'GW execution was not registered; run the block again.'); item.setCompleted('error'); return }
    return execute(item)
  }
  let completion = null
  const reportingErrors = []
  const aborting = () => item.getStatus()._tag === 'aborting'
  const reportFailure = async error => {
    completion = aborting() ? 'aborted' : 'error'
    if (isGW) block.setAttribute('error', error.message)
    // Persistence failure must not leave the native queue item running. Keep
    // that error for the caller, but finish the item and abort its batch first.
    try { await entry.hooks.fail?.(context, error) }
    catch (reportingError) { reportingErrors.push(reportingError) }
  }
  const deferred = new Proxy(item, {
    get(target, key) {
      if (key === 'setCompleted') return value => { completion = value }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  try {
    await entry.hooks.start?.(context)
    const execution = block?.getAttribute('notebookExecution')
    if (aborting()) completion = 'aborted'
    else if (['python', 'sql'].includes(context.tag) && execution?.staleInputs) {
      throw Object.assign(new Error('上游单元格尚未运行、执行失败、已取消或结果已过期。请先从上游重新运行，再执行当前单元格。'), { code: 'STALE_UPSTREAM', blockedBy: execution.blockedBy ?? [] })
    }
    else if (isGW) { await entry.hooks.visualize(context); completion = 'success' }
    else {
      const handled = await entry.hooks.execute?.({ ...context, item: deferred })
      if (!handled) await execute(deferred)
      if (completion === 'success' && ['python', 'sql'].includes(context.tag)) await entry.hooks.capture(context)
    }
    if (aborting()) completion = 'aborted'
    completion ??= 'error'
  } catch (error) {
    await reportFailure(error)
  }
  try { await entry.hooks.settled?.(context, completion) }
  catch (error) {
    await reportFailure(error)
  }
  if (aborting() && completion !== 'aborted') {
    completion = 'aborted'
    try { await entry.hooks.settled?.(context, completion) }
    catch (error) { await reportFailure(error) }
  }
  try { if (completion !== 'success') batch.abort() }
  finally { item.setCompleted(completion) }
  if (reportingErrors.length) throw new AggregateError(reportingErrors, 'Execution completed, but its failure details could not be persisted')
}
