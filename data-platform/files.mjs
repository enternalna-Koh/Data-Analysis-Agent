import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

export const MAX_FILE_BYTES = 12 * 1024 * 1024;
const fail = (message, code, status = 400) => Object.assign(new Error(message), { code, status });

export function validateUpload(filename, bytes) {
  const name = basename(String(filename ?? '').replaceAll('\\', '/')).trim();
  if (!name || name.length > 255) throw fail('filename is required and must be at most 255 characters', 'INVALID_FILE');
  if (!Buffer.isBuffer(bytes) || bytes.length < 1) throw fail('file body must not be empty', 'INVALID_FILE');
  if (bytes.length > MAX_FILE_BYTES) throw fail('file exceeds 12 MB', 'FILE_TOO_LARGE', 413);
  const ext = name.match(/\.(xlsx|xls|csv|json)$/i)?.[1]?.toLowerCase();
  if (!ext) throw fail('only xlsx, xls, csv, and json files are supported', 'UNSUPPORTED_FILE');
  if (ext === 'xlsx' && !(bytes[0] === 0x50 && bytes[1] === 0x4b)) throw fail('xlsx content does not match its extension', 'INVALID_FILE');
  if (ext === 'xls' && !bytes.subarray(0, 8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]))) throw fail('xls content does not match its extension', 'INVALID_FILE');
  return { filename:name, extension:ext, sha256:createHash('sha256').update(bytes).digest('hex') };
}

/** Content-addressed private storage; callers only receive opaque file IDs. */
export class FileStorage {
  constructor(root = process.env.DATA_FILE_STORAGE_DIR ?? '.runtime/data-files') { this.root = resolve(root); }
  async put(fileId, version, bytes) {
    const key = `${fileId}/${version}`;
    const path = join(this.root, key);
    await mkdir(join(this.root, fileId), { recursive:true });
    await writeFile(path, bytes, { flag:'wx' });
    return key;
  }
  async get(key) {
    const path = resolve(this.root, key);
    if (!path.startsWith(`${this.root}/`) && !path.startsWith(`${this.root}\\`)) throw fail('invalid storage key', 'INVALID_FILE');
    return readFile(path);
  }
  async remove(key) {
    const path = resolve(this.root, key);
    if (path.startsWith(`${this.root}/`) || path.startsWith(`${this.root}\\`)) await rm(path, { force:true });
  }
}

export function makeId() { return randomUUID(); }
