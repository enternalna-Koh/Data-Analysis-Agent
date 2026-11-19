/**
 * Join accepted DSH user messages to the project-file bridge. This module only
 * reads typed durable file references, never filenames or paths in prose.
 * `sync` owns import idempotency and may read the session's accepted history.
 */
export function acceptedFileReferences(event) {
  if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user' || !Array.isArray(event.data.content)) return [];
  const seen = new Set(), refs = [];
  for (const part of event.data.content) {
    const ref = part?.type === 'file' ? part.attachment : undefined;
    if (!ref || typeof ref.attachmentId !== 'string' || !ref.attachmentId || typeof ref.name !== 'string' || !ref.name || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) continue;
    const key = JSON.stringify([ref.attachmentId, ref.name, ref.bytes]);
    if (seen.has(key)) continue;
    seen.add(key); refs.push(Object.freeze({ attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes }));
  }
  return refs;
}

// Live DSH Session.id is a getter over header.id. Also accept the persisted
// header-shaped session views used by attachment recovery and contract tests.
const identity = session => typeof session === 'string' ? session : String(session?.id ?? session?.header?.id ?? '');
const stopped = () => Object.assign(new Error('上传文件同步已停止。'), { code: 'ATTACHMENT_SYNC_DISPOSED' });
const failure = (error, entry, job) => Object.assign(new Error(`上传文件自动导入失败：${error?.message ?? String(error)}`, { cause: error }), {
  code: 'ATTACHMENT_SYNC_FAILED',
  details: { sessionId: entry.id, messageId: job.messageId, attachmentIds: job.attachments.map(ref => ref.attachmentId), causeCode: error?.code },
});

/**
 * @param {object} ctx Cordis context with on(event, listener).
 * @param {object} options
 * @param {(session: object, job: {attachments: readonly object[], messageId: string|undefined, seq: number|undefined, signal: AbortSignal}) => Promise<unknown>} options.sync
 * @param {(session: object, state: object) => unknown} [options.onState]
 * @returns {{ensure: Function, getState: Function, dispose: Function}}
 *
 * Events start one attempt immediately. A failure pauses the session's queue;
 * ensure retries that failed job once per explicit barrier call, then rejects
 * if it still fails. There is no timer or automatic retry loop. Successful jobs
 * are not replayed. The bridge must make partial imports safe to retry.
 */
export function createAttachmentLifecycle(ctx, { sync, onState } = {}) {
  if (typeof sync !== 'function') throw new TypeError('attachment lifecycle requires a sync callback');
  const entries = new Map(), unsubscribers = [];
  let disposed = false;
  const stateOf = entry => Object.freeze({
    sessionId: entry.id, status: entry.disposed ? 'disposed' : entry.error ? 'failed' : entry.running ? 'syncing' : entry.completed ? 'ready' : 'idle',
    pending: entry.jobs.length, completed: entry.completed,
    error: entry.error ? { code: entry.error.code, message: entry.error.message, details: entry.error.details } : null,
    lastFailure: entry.lastFailure,
  });
  const notify = entry => {
    if (!onState) return;
    try {
      Promise.resolve(onState(entry.session, stateOf(entry))).catch(error => ctx.logger?.warn?.(`Attachment sync state observer failed: ${error?.message ?? error}`));
    } catch (error) { ctx.logger?.warn?.(`Attachment sync state observer failed: ${error?.message ?? error}`); }
  };
  const entryFor = session => {
    const id = identity(session);
    if (!id) throw new TypeError('attachment lifecycle requires a session id');
    let entry = entries.get(id);
    if (!entry) {
      entry = { id, session, jobs: [], seen: new Set(), completed: 0, running: null, error: null, lastFailure: null, disposed: false, abort: new AbortController() };
      entries.set(id, entry);
    }
    return entry;
  };
  const invoke = (entry, job) => new Promise((resolve, reject) => {
    const signal = entry.abort.signal;
    if (signal.aborted) { reject(stopped()); return; }
    const abort = () => reject(stopped());
    signal.addEventListener('abort', abort, { once: true });
    // Deferral installs entry.running before a synchronously completing bridge
    // can emit state or cause another accepted-message event.
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return sync(entry.session, { ...job, signal });
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  const start = entry => {
    if (entry.running || entry.error || entry.disposed || disposed || !entry.jobs.length) return entry.running;
    const run = (async () => {
      while (entry.jobs.length && !entry.disposed && !disposed) {
        const job = entry.jobs[0];
        try { await invoke(entry, job); }
        catch (error) {
          if (entry.disposed || disposed) throw stopped();
          entry.error = failure(error, entry, job);
          entry.lastFailure = { code: entry.error.code, message: entry.error.message, messageId: job.messageId };
          throw entry.error;
        }
        if (entry.disposed || disposed) throw stopped();
        entry.jobs.shift(); entry.completed++; notify(entry);
      }
    })();
    entry.running = run.finally(() => { entry.running = null; notify(entry); });
    // session/event is fire-and-forget. Preserve failure in entry.error while
    // observing this promise so background rejection never becomes unhandled.
    void entry.running.catch(() => {});
    notify(entry);
    return entry.running;
  };
  const accept = (session, event) => {
    if (disposed) return;
    const attachments = acceptedFileReferences(event);
    if (!attachments.length) return;
    const entry = entryFor(session);
    if (entry.disposed) return;
    const messageId = typeof event.data.id === 'string' ? event.data.id : undefined;
    const seq = Number.isSafeInteger(event.seq) ? event.seq : undefined;
    const key = messageId ? `message:${messageId}` : seq !== undefined ? `event:${seq}` : JSON.stringify([event.data.source.rpcId, attachments]);
    if (entry.seen.has(key)) return;
    entry.seen.add(key); entry.jobs.push(Object.freeze({ attachments: Object.freeze(attachments), messageId, seq }));
    notify(entry); start(entry);
  };
  const retire = session => {
    const entry = entries.get(identity(session));
    if (!entry) return;
    entry.disposed = true; entry.jobs.length = 0; entry.seen.clear(); entry.abort.abort(stopped());
    notify(entry); entries.delete(entry.id);
  };
  unsubscribers.push(ctx.on('session/event', accept));
  unsubscribers.push(ctx.on('session/disposed', retire));
  return {
    /** Await every accepted queued import, including events accepted in flight. Never calls session.flush. */
    async ensure(session, { retry = true } = {}) {
      if (disposed) throw stopped();
      const entry = entries.get(identity(session));
      if (!entry) return;
      if (entry.disposed) throw stopped();
      if (entry.error) {
        if (!retry) throw entry.error;
        entry.error = null;
      }
      do {
        if (entry.disposed || disposed) throw stopped();
        if (entry.error) throw entry.error;
        const running = start(entry);
        if (running) await running;
      } while (entry.running || entry.jobs.length);
      if (entry.disposed || disposed) throw stopped();
      if (entry.error) throw entry.error;
    },
    getState(session) {
      const id = identity(session), entry = entries.get(id);
      return entry ? stateOf(entry) : Object.freeze({ sessionId: id, status: disposed ? 'disposed' : 'idle', pending: 0, completed: 0, error: null, lastFailure: null });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const unsubscribe of unsubscribers.splice(0)) if (typeof unsubscribe === 'function') unsubscribe();
      for (const entry of [...entries.values()]) retire(entry.session);
    },
  };
}
