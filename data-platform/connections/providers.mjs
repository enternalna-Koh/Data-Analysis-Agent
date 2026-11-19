import { isIP } from 'node:net';
import { check } from './errors.mjs';

// Stable provider IDs belong to the connection boundary, never to a notebook.
export const connectionProviders = Object.freeze({
  snowflake: { dialect: 'snowflake', authentication: ['keypair', 'password'], readOnlyQueries: true },
  postgresql: { dialect: 'postgres', authentication: ['password'], readOnlyQueries: true },
});

export function postgresConfig(input) {
  const allowed = new Set(['host','port','username','database','schema','allowedSchemas','authType','sslMode','fileImportEnabled','allowedImportSchemas','databaseCreationEnabled']);
  check(Object.keys(input).every(key => allowed.has(key)), 'PostgreSQL 配置含不支持的字段。');
  const value = key => {
    const result = input[key];
    check(typeof result === 'string' && result.trim().length > 0 && result.length <= 255 && !/[\x00-\x1f\x7f]/.test(result), `请填写有效的 ${key}。`);
    return result.trim();
  };
  const host = value('host');
  check(isIP(host) || /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host), '主机须为 DNS 名或 IP，不能包含 URL、路径或连接参数。');
  const ipVersion = isIP(host);
  const firstOctet = Number(host.split('.')[0]);
  check(!(ipVersion === 4 && (/^(169\.254\.|0\.)/.test(host) || (firstOctet >= 224 && firstOctet <= 239))) && !(ipVersion === 6 && /^(fe[89ab][0-9a-f]:|ff|::ffff:169\.254\.)/i.test(host)) && host !== '::' && !host.endsWith('.'), '不支持此数据库地址。');
  const port = input.port ?? 5432;
  check(Number.isInteger(port) && port > 0 && port <= 65535, '端口必须为 1–65535。');
  const schema = value('schema');
  check(!/^(pg_|information_schema$|catalog$)/i.test(schema), '只能连接业务 Schema。');
  let allowedSchemas;
  if (input.allowedSchemas !== undefined) {
    check(Array.isArray(input.allowedSchemas) && input.allowedSchemas.length > 0 && input.allowedSchemas.length <= 16, '允许访问的 Schema 必须为 1–16 项明确名称。');
    allowedSchemas = input.allowedSchemas.map(item => {
      check(typeof item === 'string' && item.trim().length > 0 && item.length <= 255 && !/[\x00-\x1f\x7f]/.test(item), '允许访问的 Schema 名称无效。');
      const name = item.trim();
      check(!/^(pg_|information_schema$|catalog$)/i.test(name), '只能授权业务 Schema。');
      return name;
    });
    check(new Set(allowedSchemas).size === allowedSchemas.length, '允许访问的 Schema 不能重复。');
    check(allowedSchemas.includes(schema), '默认 Schema 必须包含在允许访问的 Schema 中。');
  }
  const sslMode = input.sslMode ?? 'verify-full';
  check(['verify-full','require','disable'].includes(sslMode), 'TLS 模式无效。');
  check((input.authType ?? 'password') === 'password', 'PostgreSQL 当前支持密码认证。');
  for (const key of ['fileImportEnabled','databaseCreationEnabled']) check(input[key] === undefined || typeof input[key] === 'boolean', '文件导入和建库权限必须明确开启或关闭。');
  const fileImportEnabled = input.fileImportEnabled === true;
  const databaseCreationEnabled = input.databaseCreationEnabled === true;
  let allowedImportSchemas;
  if (input.allowedImportSchemas !== undefined) {
    check(Array.isArray(input.allowedImportSchemas) && input.allowedImportSchemas.length > 0 && input.allowedImportSchemas.length <= 16, '允许导入的 Schema 必须为 1–16 项明确名称。');
    allowedImportSchemas = input.allowedImportSchemas.map(name => {
      check(typeof name === 'string' && name.length <= 255 && !/[\x00-\x1f\x7f]/.test(name) && (allowedSchemas ?? [schema]).includes(name.trim()), '导入 Schema 必须属于当前连接允许访问的业务 Schema。');
      return name.trim();
    });
    check(new Set(allowedImportSchemas).size === allowedImportSchemas.length, '允许导入的 Schema 不能重复。');
  }
  if (fileImportEnabled) check(allowedImportSchemas?.includes(schema), '开启文件导入时，须明确允许导入的 Schema，并包含默认 Schema。');
  return { host, port, username: value('username'), database: value('database'), schema, ...(allowedSchemas ? { allowedSchemas } : {}), authType: 'password', sslMode,
    ...(input.fileImportEnabled !== undefined ? {fileImportEnabled} : {}), ...(allowedImportSchemas ? {allowedImportSchemas} : {}), ...(input.databaseCreationEnabled !== undefined ? {databaseCreationEnabled} : {}) };
}
