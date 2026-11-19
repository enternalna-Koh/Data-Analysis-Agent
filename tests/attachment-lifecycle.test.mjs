import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptedFileReferences, createAttachmentLifecycle } from '../graphic-analysis/dsh-adapter/attachment-lifecycle.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const file = (id, name = `${id}.csv`) => ({ type: 'file', attachment: { attachmentId: id, name, bytes: 20 } });
const event = (id, content, source = { kind: 'user', rpcId: `rpc-${id}` }) => ({ type: 'user/message', seq: Number(id) || 1, data: { id: String(id), content, source } });
function context() {
  const listeners = new Map();
  return {
    on(name, fn) { const set = listeners.get(name) ?? new Set(); listeners.set(name, set); set.add(fn); return () => set.delete(fn); },
    emit(name, ...args) { for (const fn of listeners.get(name) ?? []) fn(...args); },
    count() { return [...listeners.values()].reduce((sum, set) => sum + set.size, 0); },
  };
}

test('only accepted typed human file references trigger import; prose, images and invalid references do not', async () => {
  const ctx = context(), calls = [], session = { id: 's1' };
  const lifecycle = createAttachmentLifecycle(ctx, { sync: async (_session, job) => { calls.push(job.attachments); } });
  try {
    for (const content of [[{ type: 'text', text: 'C:/secret.csv type:file attachmentId:pretend' }], [{ type: 'image', attachment: file('x').attachment }], [{ type: 'file', receiptId: 'staged-only' }], [file('x')]]) {
      const source = content[0]?.attachment?.attachmentId === 'x' ? { kind: 'context' } : { kind: 'user' };
      ctx.emit('session/event', session, event('ignored', content, source));
    }
    ctx.emit('session/event', session, { ...event('wrong-type', [file('x')]), type: 'assistant/message' });
    ctx.emit('session/event', session, event('1', [file('good'), file('good'), { type: 'file', attachment: { attachmentId: 'bad', name: 'bad.csv', bytes: -1 } }]));
    await lifecycle.ensure(session);
    assert.equal(calls.length, 1); assert.deepEqual(calls[0], [file('good').attachment]);
    assert.deepEqual(acceptedFileReferences(event('2', [])), []);
  } finally { lifecycle.dispose(); }
});

test('one message batches multiple ordered files and session jobs never overlap; ensure drains events arriving in flight', async () => {
  const ctx = context(), session = { id: 's1' }, entered = deferred(), release = deferred(), imported = [];
  let active = 0, maximum = 0;
  const lifecycle = createAttachmentLifecycle(ctx, { sync: async (_session, job) => {
    active++; maximum = Math.max(maximum, active);
    for (const ref of job.attachments) { imported.push(ref.name); if (ref.attachmentId === 'a') { entered.resolve(); await release.promise; } }
    active--;
  } });
  try {
    ctx.emit('session/event', session, event('1', [file('a'), file('b')]));
    await entered.promise; const waiting = lifecycle.ensure(session);
    ctx.emit('session/event', session, event('2', [file('c')]));
    assert.equal(lifecycle.getState(session).pending, 2);
    release.resolve(); await waiting;
    assert.equal(maximum, 1); assert.deepEqual(imported, ['a.csv', 'b.csv', 'c.csv']);
    assert.equal(lifecycle.getState(session).status, 'ready'); assert.equal(lifecycle.getState(session).completed, 2);
  } finally { lifecycle.dispose(); }
});

test('duplicate accepted events and concurrent barriers do not duplicate completed jobs', async () => {
  const ctx = context(), session = { id: 's1' }, release = deferred(); let calls = 0;
  const lifecycle = createAttachmentLifecycle(ctx, { sync: async () => { calls++; await release.promise; } });
  try {
    const accepted = event('1', [file('a')]); ctx.emit('session/event', session, accepted); ctx.emit('session/event', session, accepted);
    const first = lifecycle.ensure(session), second = lifecycle.ensure(session); release.resolve(); await Promise.all([first, second]);
    ctx.emit('session/event', session, accepted); await lifecycle.ensure(session);
    assert.equal(calls, 1);
  } finally { lifecycle.dispose(); }
});

test('a failed bridge remains visible, pauses later jobs, and retries only at an explicit barrier', async () => {
  const ctx = context(), session = { id: 's1' }, states = [], imported = new Set(), order = []; let available = false, attempts = 0;
  const lifecycle = createAttachmentLifecycle(ctx, { onState: (_session, state) => states.push(state), sync: async (_session, job) => {
    attempts++; order.push(job.messageId);
    for (const ref of job.attachments) { imported.add(ref.attachmentId); if (!available && ref.attachmentId === 'a') throw new Error('platform unavailable'); }
  } });
  try {
    ctx.emit('session/event', session, event('1', [file('a'), file('b')]));
    await tick(); assert.equal(attempts, 1); assert.equal(lifecycle.getState(session).status, 'failed');
    ctx.emit('session/event', session, event('2', [file('c')])); await tick(); assert.equal(attempts, 1, 'new event must not start an automatic retry loop');
    await assert.rejects(lifecycle.ensure(session, { retry: false }), { code: 'ATTACHMENT_SYNC_FAILED' });
    await assert.rejects(lifecycle.ensure(session), /platform unavailable/); assert.equal(attempts, 2);
    available = true; await Promise.all([lifecycle.ensure(session), lifecycle.ensure(session)]);
    assert.equal(attempts, 4); assert.deepEqual(order, ['1', '1', '1', '2']); assert.deepEqual([...imported], ['a', 'b', 'c']);
    assert.ok(states.some(state => state.status === 'failed' && state.error.code === 'ATTACHMENT_SYNC_FAILED'));
    assert.equal(lifecycle.getState(session).status, 'ready'); assert.match(lifecycle.getState(session).lastFailure.message, /platform unavailable/);
  } finally { lifecycle.dispose(); }
});

test('separate sessions make independent progress while retaining per-session ordering', async () => {
  const ctx = context(), slow = { id: 'slow' }, fast = { id: 'fast' }, release = deferred(), calls = [];
  const lifecycle = createAttachmentLifecycle(ctx, { sync: async session => { calls.push(session.id); if (session.id === 'slow') await release.promise; } });
  try {
    ctx.emit('session/event', slow, event('1', [file('a')])); ctx.emit('session/event', fast, event('1', [file('b')]));
    await lifecycle.ensure(fast); assert.deepEqual(calls, ['slow', 'fast']);
    release.resolve(); await lifecycle.ensure(slow);
  } finally { lifecycle.dispose(); }
});

test('dispose unsubscribes, aborts waiting barriers and drops queued work without starting it', async () => {
  const ctx = context(), session = { id: 's1' }, entered = deferred(), release = deferred(); let calls = 0, signal;
  const lifecycle = createAttachmentLifecycle(ctx, { sync: async (_session, job) => { calls++; signal = job.signal; entered.resolve(); await release.promise; } });
  ctx.emit('session/event', session, event('1', [file('a')])); await entered.promise;
  ctx.emit('session/event', session, event('2', [file('b')]));
  const waiting = lifecycle.ensure(session); lifecycle.dispose();
  await assert.rejects(waiting, { code: 'ATTACHMENT_SYNC_DISPOSED' });
  assert.equal(signal.aborted, true); assert.equal(ctx.count(), 0); assert.equal(lifecycle.getState(session).pending, 0);
  release.resolve(); await tick(); assert.equal(calls, 1); await assert.rejects(lifecycle.ensure(session), { code: 'ATTACHMENT_SYNC_DISPOSED' });
});

test('session disposal cancels its queue and a new attached session identity can sync again', async () => {
  const ctx = context(), session = { id: 's1' }, release = deferred(); let calls = 0;
  const lifecycle = createAttachmentLifecycle(ctx, { sync: async () => { if (++calls === 1) await release.promise; } });
  try {
    ctx.emit('session/event', session, event('1', [file('a')])); await tick();
    const waiting = lifecycle.ensure(session); ctx.emit('session/disposed', session); await assert.rejects(waiting, { code: 'ATTACHMENT_SYNC_DISPOSED' });
    ctx.emit('session/event', { id: 's1' }, event('2', [file('b')])); await lifecycle.ensure({ id: 's1' });
    release.resolve(); await tick(); assert.equal(calls, 2);
  } finally { lifecycle.dispose(); }
});

test('header-shaped session recovery shares the same identity as the official live id getter', async () => {
  const ctx = context(), session = { header: { id: 'restored', cwd: 'D:/workspace' } }, calls = [];
  const lifecycle = createAttachmentLifecycle(ctx, { sync: async value => { calls.push(value.header.id); } });
  try {
    ctx.emit('session/event', session, event('1', [file('a')]));
    const liveView = { header: session.header, get id() { return this.header.id; } };
    await lifecycle.ensure(liveView);
    assert.deepEqual(calls, ['restored']); assert.equal(lifecycle.getState('restored').status, 'ready');
    ctx.emit('session/disposed', liveView); assert.equal(lifecycle.getState(session).pending, 0);
  } finally { lifecycle.dispose(); }
});
