import { createPrivateKey } from 'node:crypto';
import { check, ConnectionError } from './errors.mjs';
import { connectionProviders, postgresConfig } from './providers.mjs';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = (value, label, max = 255, required = false, multiline = false) => {
  check(value === undefined || typeof value === 'string', `${label}必须为文本。`);
  const result = (value ?? '').trim();
  check(result.length <= max && !(multiline ? /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u).test(result), `${label}格式无效。`);
  check(!required || result.length, `请填写${label}。`); return result;
};
export function validateDefinition(input, existing) {
  check(object(input), '需要连接配置。');
  const provider = input.provider ?? existing?.provider;
  check(Object.hasOwn(connectionProviders, provider), '此数据库尚未接入。', 'PROVIDER_NOT_IMPLEMENTED');
  check(!existing || existing.provider === provider, '不能更改已保存连接的数据库类型。');
  check(input.config === undefined || object(input.config), '连接配置格式无效。');
  const configInput = {...existing?.config,...input.config};
  if(provider === 'postgresql') return {provider, name:text(input.name ?? existing?.name,'连接名称',120,true), description:text(input.description ?? existing?.description,'说明',1000,false,true), config:postgresConfig(configInput)};
  const allowed = new Set(['account','username','authType','database','warehouse','schema','role']);
  check(Object.keys(configInput).every(key=>allowed.has(key)), '连接配置含不支持的字段。');
  const config = {
    account:text(configInput.account,'账户标识',160,true),username:text(configInput.username,'用户名',255,true),
    authType:configInput.authType ?? 'keypair',database:text(configInput.database,'数据库',255,true),
    warehouse:text(configInput.warehouse,'计算仓库'),schema:text(configInput.schema,'Schema'),role:text(configInput.role,'角色'),
  };
  // SDK derives the Snowflake endpoint. No URLs, host/port overrides, paths, or custom domains.
  check(/^[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9][a-zA-Z0-9_-]*){0,3}$/.test(config.account) && !/snowflakecomputing|localhost/i.test(config.account) && !/^\d+(?:\.\d+)+$/.test(config.account), '请填写 Snowflake 账户标识（如 organization-account），不要填写 URL。');
  check(['keypair','password'].includes(config.authType), '身份验证方式无效。');
  return {provider:'snowflake',name:text(input.name ?? existing?.name,'连接名称',120,true),description:text(input.description ?? existing?.description,'说明',1000,false,true),config};
}
export function mergeCredentials(input, existing, authType, priorAuthType) {
  check(input === undefined || object(input), '凭据格式无效。');
  const next = priorAuthType === authType ? {...existing} : {};
  const allowed = authType === 'keypair' ? ['privateKey','passphrase'] : ['password'];
  check(Object.keys(input ?? {}).every(key => allowed.includes(key)), '凭据含不支持的字段。');
  // A replacement private key has its own encryption password. Never inherit the
  // old key's passphrase when a new PEM was supplied without a new passphrase.
  if(authType==='keypair'&&input?.privateKey&&input.privateKey!==existing?.privateKey&&!input.passphrase)delete next.passphrase;
  for (const [key,value] of Object.entries(input ?? {})) {
    check(typeof value === 'string' && value.length <= (key === 'privateKey' ? 32000 : 4096), '凭据格式无效。');
    if (value !== '') next[key] = value;
  }
  check(authType === 'keypair' ? Boolean(next.privateKey) : Boolean(next.password), authType === 'keypair' ? '请输入 PEM 私钥。' : '请输入密码。', 'CREDENTIALS_REQUIRED');
  if (authType === 'keypair') {
    parsePrivateKey(next);
    // Node accepts an unused passphrase for a plain PEM; Python deliberately
    // rejects it. Normalize old saved credentials in memory without rewriting
    // their encrypted storage envelope.
    if(next.passphrase){try{parsePrivateKey({privateKey:next.privateKey});delete next.passphrase;}catch{}}
  }
  return Object.fromEntries(allowed.filter(key => next[key] !== undefined).map(key=>[key,next[key]]));
}
export function parsePrivateKey(credentials) {
  try {
    const key = createPrivateKey({key:credentials.privateKey,format:'pem',...(credentials.passphrase ? {passphrase:credentials.passphrase} : {})});
    check(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2048, 'Snowflake 需要至少 2048 位的 RSA 私钥。', 'INVALID_PRIVATE_KEY');
    return key.export({format:'pem',type:'pkcs8'});
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    throw new ConnectionError('INVALID_PRIVATE_KEY','无法读取 PEM 私钥，请检查私钥和口令。');
  }
}
