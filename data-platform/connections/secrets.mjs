import { randomBytes, createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectionError, check } from './errors.mjs';

const defaultKeyPath = fileURLToPath(new URL('../../.runtime/data-connection-key', import.meta.url));
export class SecretStore {
  constructor({key, keyPath = defaultKeyPath, environmentKey = process.env.DATA_CONNECTION_ENCRYPTION_KEY} = {}) {
    this.providedKey = key; this.keyPath = keyPath; this.environmentKey = environmentKey;
  }
  async key() {
    if (!this.pendingKey) this.pendingKey = this.loadKey();
    return this.pendingKey;
  }
  async loadKey() {
    try {
      if (this.providedKey || this.environmentKey) {
        const key = this.providedKey ?? Buffer.from(this.environmentKey, 'base64');
        check(Buffer.isBuffer(key) && key.length === 32, '凭据加密密钥必须为 32 字节。', 'SECRET_KEY_INVALID', 503);
        return key;
      }
      await mkdir(dirname(this.keyPath), {recursive:true});
      try { await writeFile(this.keyPath, randomBytes(32).toString('base64'), {flag:'wx',mode:0o600}); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const key = Buffer.from((await readFile(this.keyPath, 'utf8')).trim(), 'base64');
      check(key.length === 32, '本机凭据加密密钥无效。', 'SECRET_KEY_INVALID', 503);
      return key;
    } catch (error) {
      if (error instanceof ConnectionError) throw error;
      throw new ConnectionError('SECRET_KEY_UNAVAILABLE', '无法读取本机凭据加密密钥。', 503);
    }
  }
  async encrypt(value, scope) {
    const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', await this.key(), iv);
    cipher.setAAD(Buffer.from(scope));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return {v:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')};
  }
  async decrypt(value, scope) {
    try {
      if (value?.v !== 1) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', await this.key(), Buffer.from(value.iv,'base64'));
      decipher.setAAD(Buffer.from(scope)); decipher.setAuthTag(Buffer.from(value.tag,'base64'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.data,'base64')),decipher.final()]).toString('utf8'));
    } catch { throw new ConnectionError('CREDENTIALS_UNAVAILABLE', '无法解密已保存的凭据，请检查本机密钥或重新输入凭据。', 503); }
  }
  async internalToken() { return createHmac('sha256', await this.key()).update('dsh-data-connections-service-v1').digest('hex'); }
  async authorize(request) {
    const value = request.headers['x-dsh-connection-service'];
    const expected = await this.internalToken();
    const valid = typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && timingSafeEqual(Buffer.from(value),Buffer.from(expected));
    check(valid, '连接管理需要通过已认证的网站访问。', 'UNAUTHORIZED', 401);
  }
}
export const connectionSecrets = new SecretStore();
