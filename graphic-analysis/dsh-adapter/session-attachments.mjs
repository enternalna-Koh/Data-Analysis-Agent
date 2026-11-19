import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { check } from '../../analysis-contracts/index.mjs';
import { FILE_LIMITS } from '../../analysis-contracts/files.mjs';

const DIGEST = /^sha256:([a-f0-9]{64})$/;
const WINDOWS_ABSOLUTE = /^(?:[a-z]:[\\/]|\\\\)/i;

function normalizedPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return null;
  if (WINDOWS_ABSOLUTE.test(value)) return win32.normalize(value).replaceAll('\\', '/').toLowerCase();
  return posix.isAbsolute(value) ? posix.normalize(value) : null;
}

function validReference(ref) {
  return ref && DIGEST.test(ref.attachmentId) && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0
    && typeof ref.name === 'string' && ref.name.length > 0 && ref.name.length <= 255
    && !/[\\/\0]/.test(ref.name) && !['.', '..'].includes(ref.name);
}

function referenceKey(ref) { return `${ref.attachmentId}\0${ref.name}\0${ref.bytes}`; }

// Only host-admitted file blocks on human input are capabilities. Assistant text,
// tool results, upload-directory membership, and a matching hash alone are not.
function acceptedFiles(session) {
  const found = new Map();
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') continue;
    for (const part of event.data.content ?? []) {
      if (part.type !== 'file' || !validReference(part.attachment)) continue;
      const ref = { attachmentId: part.attachment.attachmentId, name: part.attachment.name, bytes: part.attachment.bytes };
      found.set(referenceKey(ref), { ref, sourceSessionId: session.header.id });
    }
  }
  return [...found.values()];
}

function delegatedText(session, parentId) {
  return session.snapshotEvents().filter(event => {
    if (event.type !== 'user/message') return false;
    // Seeded parent history must not count as an explicit grant to this child.
    if (typeof session.isOwnSeq === 'function' ? !session.isOwnSeq(event.seq) : session.header.isSeeded) return false;
    const source = event.data?.source;
    return source?.kind === 'user' || (source?.kind === 'agent-message' && source.senderSessionId === parentId);
  }).flatMap(event => (event.data.content ?? []).filter(part => part.type === 'text').map(part => part.text)).join('\n');
}

function mentions(text, token) {
  if (!token) return false;
  let offset = 0;
  while ((offset = text.indexOf(token, offset)) !== -1) {
    const before = text[offset - 1], after = text[offset + token.length];
    if ((!before || !/[\p{L}\p{N}_./\\:-]/u.test(before)) && (!after || !/[\p{L}\p{N}_./\\:-]/u.test(after))) return true;
    offset += token.length;
  }
  return false;
}

/**
 * Resolve host-owned DSH file references; never accepts a model-supplied sessionId.
 * `exec.agent.session` must be the live Session supplied to a tool or session hook.
 * A child may use a direct parent's file only after the native child catalog and
 * cwd agree, and its own accepted task explicitly names that file. No ancestor
 * search, sibling lookup, filesystem scan, or arbitrary host-path read is used.
 */
export function createSessionAttachmentResolver({ attachments, sessions, sessionController, subagents, maxBytes = FILE_LIMITS.bytes } = {}) {
  check(Number.isSafeInteger(maxBytes) && maxBytes > 0, 'INVALID_ARGUMENT', '附件大小限制无效');

  function currentSession(exec) {
    const session = exec?.agent?.session;
    check(session?.header?.id && typeof session.snapshotEvents === 'function', 'ATTACHMENT_SESSION_REQUIRED', '附件必须从当前会话解析');
    if (sessions) check(sessions.get(session.header.id) === session, 'ATTACHMENT_SESSION_REQUIRED', '附件会话不是当前活动会话');
    exec.signal?.throwIfAborted();
    return session;
  }

  function hostPath(ref) {
    const path = attachments?.fileHostPath?.(ref);
    return normalizedPath(path) ? path : undefined;
  }

  async function candidates(exec) {
    const session = currentSession(exec);
    const own = acceptedFiles(session);
    const parentId = session.header.parentSession;
    if (session.header.origin !== 'subagent' || !parentId || parentId === session.header.id || !subagents?.listChildren) return own;
    const task = delegatedText(session, parentId);
    if (!task) return own;
    // A header's origin is presentation metadata. The native catalog is the
    // independent proof that this parent actually delegated to this child.
    const children = await subagents.listChildren(parentId, exec.signal);
    exec.signal?.throwIfAborted();
    if (!children.some(child => child.id === session.header.id)) return own;
    const liveParent = sessions?.get(parentId);
    const inspected = liveParent ? null : await sessionController?.inspect?.(parentId, exec.signal);
    const parent = liveParent ?? (inspected && { header: inspected.header, snapshotEvents: () => inspected.events });
    if (!parent || parent.header.id !== parentId || !normalizedPath(parent.header.cwd)
      || normalizedPath(parent.header.cwd) !== normalizedPath(session.header.cwd)) return own;
    const parentFiles = acceptedFiles(parent);
    const names = new Map();
    for (const item of parentFiles) names.set(item.ref.name, (names.get(item.ref.name) ?? 0) + 1);
    const granted = parentFiles.filter(({ ref }) => mentions(task, ref.attachmentId)
      || mentions(task.replaceAll('\\', '/'), hostPath(ref)?.replaceAll('\\', '/'))
      || (names.get(ref.name) === 1 && mentions(task, ref.name)));
    const merged = new Map(granted.map(item => [referenceKey(item.ref), item]));
    for (const item of own) merged.set(referenceKey(item.ref), item);
    return [...merged.values()];
  }

  return Object.freeze({
    async list(exec) {
      return (await candidates(exec)).map(({ ref, sourceSessionId }) => ({
        attachmentId: ref.attachmentId, filename: ref.name, bytesCount: ref.bytes,
        ...(hostPath(ref) ? { path: hostPath(ref) } : {}), sourceSessionId,
      }));
    },

    async resolve({ path, attachmentId } = {}, exec) {
      check((path !== undefined) !== (attachmentId !== undefined), 'INVALID_IMPORT', 'path、attachmentId 必须二选一');
      check(typeof (attachmentId ?? path) === 'string' && (attachmentId ?? path).length > 0, 'INVALID_IMPORT', '附件标识不能为空');
      const selected = (await candidates(exec)).filter(({ ref }) => attachmentId !== undefined
        ? ref.attachmentId === attachmentId
        : path === ref.name || (normalizedPath(path) !== null && normalizedPath(path) === normalizedPath(hostPath(ref))));
      if (!selected.length && path !== undefined) return null; // The caller retains its workspace-file guard.
      check(selected.length > 0, 'ATTACHMENT_NOT_FOUND', '附件未在当前会话获得授权');
      check(selected.length === 1, 'ATTACHMENT_AMBIGUOUS', '附件名称或内容标识不唯一，请使用明确的附件路径');
      const { ref, sourceSessionId } = selected[0];
      check(ref.bytes <= maxBytes, 'FILE_TOO_LARGE', `附件不能超过 ${maxBytes} 字节`);
      check(typeof attachments?.readFileStream === 'function', 'FILE_SERVICE_UNAVAILABLE', 'DSH 附件读取服务未装配');
      const chunks = [], hash = createHash('sha256');
      let length = 0;
      for await (const chunk of attachments.readFileStream(ref, exec.signal)) {
        exec.signal?.throwIfAborted();
        check(chunk instanceof Uint8Array, 'ATTACHMENT_CORRUPT', '附件读取返回了无效数据');
        length += chunk.byteLength;
        check(length <= maxBytes, 'FILE_TOO_LARGE', `附件不能超过 ${maxBytes} 字节`);
        check(length <= ref.bytes, 'ATTACHMENT_CORRUPT', '附件实际大小与会话记录不符');
        const copy = Buffer.from(chunk); chunks.push(copy); hash.update(copy);
      }
      exec.signal?.throwIfAborted();
      const digest = hash.digest('hex');
      check(length === ref.bytes && `sha256:${digest}` === ref.attachmentId, 'ATTACHMENT_CORRUPT', '附件大小或摘要与会话记录不符');
      return { attachmentId: ref.attachmentId, filename: ref.name, bytes: Buffer.concat(chunks, length), digest, sourceSessionId };
    },
  });
}
