/** Decode once after buffering: a network chunk can end inside a UTF-8 character. */
export async function readJsonBody(request, maxBytes = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw Object.assign(new Error('请求超过大小限制'), { code:'REQUEST_TOO_LARGE', status:413 });
    chunks.push(bytes);
  }
  try {
    const text = new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks));
    return text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error('请求必须是有效的 UTF-8 JSON'), { code:'INVALID_JSON', status:400 });
  }
}
