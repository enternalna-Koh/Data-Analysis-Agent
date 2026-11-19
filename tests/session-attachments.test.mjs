import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createSessionAttachmentResolver } from '../graphic-analysis/dsh-adapter/session-attachments.mjs';

const data = Buffer.from('sales,amount\nexample,7\n');
const refFor = (bytes = data, name = '销售数据.xlsx') => ({ attachmentId: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, name, bytes: bytes.length });
const fileEvent = (ref, source = { kind: 'user' }, type = 'user/message') => ({ seq: 0, type, data: { role: 'user', source, content: [{ type: 'file', attachment: ref }] } });
const textEvent = (text, source = { kind: 'user' }) => ({ seq: 1, type: 'user/message', data: { role: 'user', source, content: [{ type: 'text', text }] } });
const session = (id, events, header = {}) => ({ header: { id, cwd: 'D:\\project\\workspace', isSeeded: false, ...header }, snapshotEvents: () => events, isOwnSeq: () => true });
const pathFor = ref => `D:\\DSH\\attachments\\${ref.attachmentId.slice(7)}\\${ref.name}`;

function fixture({ current, parent, subagents, stream, maxBytes, sessionController } = {}) {
  const ref = refFor();
  current ??= session('main', [fileEvent(ref)]);
  const entries = new Map([current, parent].filter(Boolean).map(s => [s.header.id, s]));
  const reads = [];
  const attachments = { fileHostPath: pathFor, async *readFileStream(r, signal) { reads.push(r); if (stream) yield* stream(r, signal); else { yield data.subarray(0, 4); yield data.subarray(4); } } };
  const resolver = createSessionAttachmentResolver({ attachments, sessions: { get: id => entries.get(id) }, subagents, sessionController, maxBytes });
  return { ref, current, entries, reads, resolver, exec: { agent: { session: current } } };
}

test('accepted chat upload resolves by full id, native Windows path and unique name without cwd access', async () => {
  const f = fixture();
  assert.deepEqual(await f.resolver.list(f.exec), [{ attachmentId: f.ref.attachmentId, filename: f.ref.name, bytesCount: data.length, path: pathFor(f.ref), sourceSessionId: 'main' }]);
  for (const args of [{ attachmentId: f.ref.attachmentId }, { path: pathFor(f.ref).replaceAll('\\', '/') }, { path: f.ref.name }]) {
    const result = await f.resolver.resolve(args, f.exec);
    assert.deepEqual(result.bytes, data); assert.equal(result.digest, f.ref.attachmentId.slice(7)); assert.equal(result.filename, f.ref.name);
  }
});

test('unknown paths fall back without reading; hashes, short handles and foreign IDs are not capabilities', async () => {
  const f = fixture();
  for (const path of ['D:\\DSH\\attachments\\other.xlsx', '../elsewhere.xlsx', 'file:///D:/secret.xlsx', 'D:\\project\\local.xlsx']) assert.equal(await f.resolver.resolve({ path }, f.exec), null);
  for (const attachmentId of [f.ref.attachmentId.slice(7), f.ref.attachmentId.slice(7, 15), refFor(Buffer.from('other')).attachmentId]) await assert.rejects(f.resolver.resolve({ attachmentId }, f.exec), { code: 'ATTACHMENT_NOT_FOUND' });
  assert.equal(f.reads.length, 0);
});

test('assistant, tool and model-authored relay references cannot mint an attachment grant', async () => {
  const ref = refFor();
  const current = session('main', [fileEvent(ref, { kind: 'model' }, 'assistant/message'), fileEvent(ref, { kind: 'tool' }, 'tool/result'), fileEvent(ref, { kind: 'agent-message', senderSessionId: 'foreign' })]);
  const f = fixture({ current });
  assert.deepEqual(await f.resolver.list(f.exec), []);
  await assert.rejects(f.resolver.resolve({ attachmentId: ref.attachmentId }, f.exec), { code: 'ATTACHMENT_NOT_FOUND' });
});

test('other sessions in the registry are not searched', async () => {
  const f = fixture({ current: session('main', []), parent: session('unrelated', [fileEvent(refFor())]) });
  assert.deepEqual(await f.resolver.list(f.exec), []);
  assert.equal(await f.resolver.resolve({ path: pathFor(f.ref) }, f.exec), null);
});

test('current session must be the host registry object, not a same-id impersonation', async () => {
  const f = fixture();
  await assert.rejects(f.resolver.list({ agent: { session: session('main', [fileEvent(f.ref)]) } }), { code: 'ATTACHMENT_SESSION_REQUIRED' });
  await assert.rejects(f.resolver.list({}), { code: 'ATTACHMENT_SESSION_REQUIRED' });
});

test('metadata listing neither reads bytes nor requires an Agent wrapper beyond its Session', async () => {
  const f = fixture();
  const result = await f.resolver.list({ agent: { session: f.current } });
  assert.equal('bytes' in result[0], false); assert.equal(f.reads.length, 0);
});

test('malformed or unsafe admitted references are ignored', async () => {
  for (const invalid of [{ ...refFor(), name: '../secret' }, { ...refFor(), name: 'C:\\secret' }, { ...refFor(), bytes: -1 }, { ...refFor(), attachmentId: 'sha256:short' }]) {
    const f = fixture({ current: session('main', [fileEvent(invalid)]) });
    assert.deepEqual(await f.resolver.list(f.exec), []);
  }
});

test('repeat acceptance deduplicates the same immutable reference', async () => {
  const ref = refFor(); const f = fixture({ current: session('main', [fileEvent(ref), fileEvent(ref)]) });
  assert.equal((await f.resolver.list(f.exec)).length, 1);
});

test('same filename with different content is ambiguous; explicit native path disambiguates', async () => {
  const ref = refFor(); const other = refFor(Buffer.from('other'));
  const f = fixture({ current: session('main', [fileEvent(ref), fileEvent(other)]) });
  await assert.rejects(f.resolver.resolve({ path: ref.name }, f.exec), { code: 'ATTACHMENT_AMBIGUOUS' });
  assert.deepEqual((await f.resolver.resolve({ path: pathFor(ref) }, f.exec)).bytes, data);
});

test('same content under different filenames requires a path rather than an ambiguous content ID', async () => {
  const ref = refFor(); const f = fixture({ current: session('main', [fileEvent(ref), fileEvent(refFor(data, 'other.xlsx'))]) });
  await assert.rejects(f.resolver.resolve({ attachmentId: ref.attachmentId }, f.exec), { code: 'ATTACHMENT_AMBIGUOUS' });
});

function childFixture({ prompt = `分析附件“${refFor().name}”`, cwd, origin = 'subagent', catalog = true, relaySource, seeded = false, parentEvents } = {}) {
  const parent = session('parent', parentEvents ?? [fileEvent(refFor())]);
  const child = session('child', [textEvent(prompt, relaySource)], { parentSession: 'parent', origin, ...(cwd ? { cwd } : {}), isSeeded: seeded });
  child.isOwnSeq = () => !seeded;
  return fixture({ current: child, parent, subagents: { listChildren: async id => id === 'parent' && catalog ? [{ id: 'child', mode: 'continuable' }] : [] } });
}

test('native direct child with same workspace and explicitly delegated filename can resolve parent attachment', async () => {
  const f = childFixture();
  assert.equal((await f.resolver.list(f.exec))[0].sourceSessionId, 'parent');
  assert.deepEqual((await f.resolver.resolve({ attachmentId: f.ref.attachmentId }, f.exec)).bytes, data);
});

test('full id and native path in accepted delegation authorize the same exact parent file', async () => {
  for (const token of [refFor().attachmentId, pathFor(refFor())]) {
    const f = childFixture({ prompt: `请分析“${token}”。` });
    assert.equal((await f.resolver.list(f.exec)).length, 1);
  }
});

test('parent grants require catalog, origin, cwd and an explicit exact reference', async () => {
  for (const options of [{ catalog: false }, { origin: undefined, catalog: false }, { origin: 'ordinary' }, { cwd: 'D:\\other' }, { prompt: '分析数据' }, { prompt: `fake${refFor().name}.bak` }, { seeded: true }]) {
    const f = childFixture(options); assert.deepEqual(await f.resolver.list(f.exec), []);
  }
});

test('only the direct parent relay can explicitly grant a parent attachment', async () => {
  const yes = childFixture({ relaySource: { kind: 'agent-message', senderSessionId: 'parent' } });
  assert.equal((await yes.resolver.list(yes.exec)).length, 1);
  const no = childFixture({ relaySource: { kind: 'agent-message', senderSessionId: 'sibling' } });
  assert.deepEqual(await no.resolver.list(no.exec), []);
});

test('ambiguous delegated filename does not grant every same-named parent attachment', async () => {
  const f = childFixture({ parentEvents: [fileEvent(refFor()), fileEvent(refFor(Buffer.from('different')))] });
  assert.deepEqual(await f.resolver.list(f.exec), []);
});

test('missing optional subagent service preserves direct upload access and denies implicit parent access', async () => {
  const f = fixture(); assert.equal((await f.resolver.list(f.exec)).length, 1);
  const child = session('child', [textEvent(refFor().name)], { origin: 'subagent', parentSession: 'parent' });
  const other = fixture({ current: child, parent: session('parent', [fileEvent(refFor())]) });
  assert.deepEqual(await other.resolver.list(other.exec), []);
});

test('cold direct parent is inspected read-only after catalog authorization', async () => {
  const ref = refFor(); const calls = [];
  const child = session('child', [textEvent(ref.attachmentId)], { origin: 'subagent', parentSession: 'parent' });
  const f = fixture({ current: child, subagents: { listChildren: async () => [{ id: 'child' }] }, sessionController: { inspect: async id => { calls.push(id); return { header: { id, cwd: 'D:/project/workspace' }, events: [fileEvent(ref)] }; } } });
  assert.equal((await f.resolver.list(f.exec)).length, 1); assert.deepEqual(calls, ['parent']);
});

test('declared oversize rejects before reading; streamed overflow is also bounded', async () => {
  const f = fixture({ maxBytes: 5 });
  await assert.rejects(f.resolver.resolve({ attachmentId: f.ref.attachmentId }, f.exec), { code: 'FILE_TOO_LARGE' }); assert.equal(f.reads.length, 0);
  const oversized = fixture({ maxBytes: data.length, stream: async function* () { yield Buffer.alloc(data.length + 1); } });
  await assert.rejects(oversized.resolver.resolve({ attachmentId: oversized.ref.attachmentId }, oversized.exec), { code: 'FILE_TOO_LARGE' });
});

test('truncated, mutated and unexpected byte streams fail integrity verification', async () => {
  for (const chunk of [data.subarray(0, -1), Buffer.alloc(data.length), 'not bytes']) {
    const f = fixture({ stream: async function* () { yield chunk; } });
    await assert.rejects(f.resolver.resolve({ attachmentId: f.ref.attachmentId }, f.exec), { code: 'ATTACHMENT_CORRUPT' });
  }
});

test('native reader failure and cancellation are preserved without returning partial bytes', async () => {
  const f = fixture({ stream: async function* () { yield data.subarray(0, 4); throw Object.assign(new Error('missing'), { code: 'ATTACHMENT_NOT_FOUND' }); } });
  await assert.rejects(f.resolver.resolve({ attachmentId: f.ref.attachmentId }, f.exec), { code: 'ATTACHMENT_NOT_FOUND' });
  const abort = new AbortController(); abort.abort(new Error('cancelled'));
  await assert.rejects(f.resolver.list({ ...f.exec, signal: abort.signal }), /cancelled/);
});
