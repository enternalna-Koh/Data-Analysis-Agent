import { createHmac, randomBytes } from 'node:crypto';
import { chmod, chown, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SECRET_SPECS = [
  ['brieferDbPassword', () => randomBytes(32).toString('hex')],
  ['dataDbPassword', () => randomBytes(32).toString('hex')],
  ['dataConnectionEncryptionKey', () => randomBytes(32).toString('base64')],
  ['brieferIntegrationKey', () => randomBytes(32).toString('hex')],
  ['loginJwtSecret', () => randomBytes(32).toString('hex')],
  ['authJwtSecret', () => randomBytes(32).toString('hex')],
  ['environmentVariablesEncryptionKey', () => randomBytes(32).toString('hex')],
  ['datasourcesEncryptionKey', () => randomBytes(32).toString('hex')],
  ['workspaceSecretsEncryptionKey', () => randomBytes(32).toString('hex')],
  ['aiApiUsername', () => randomBytes(32).toString('hex')],
  ['aiApiPassword', () => randomBytes(32).toString('hex')],
  ['jupyterToken', () => randomBytes(32).toString('hex')],
  ['quantEngineToken', () => randomBytes(32).toString('hex')],
];

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function formatShellEnv(entries) {
  return (
    Object.entries(entries)
      .map(([key, value]) => {
        if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`Invalid env key: ${key}`);
        return `${key}=${shellQuote(value)}`;
      })
      .join('\n') + '\n'
  );
}

export function deriveConnectionServiceToken(base64Key) {
  const key = Buffer.from(String(base64Key ?? '').trim(), 'base64');
  if (key.length !== 32) {
    throw new Error('DATA_CONNECTION_ENCRYPTION_KEY must decode to exactly 32 bytes');
  }
  return createHmac('sha256', key).update('dsh-data-connections-service-v1').digest('hex');
}

function normalizeOrigin(origin, port) {
  const candidate = origin && origin.trim() ? origin.trim() : `http://127.0.0.1:${port}`;
  const url = new URL(candidate);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`Unsupported DSH_PUBLIC_ORIGIN protocol: ${url.protocol}`);
  }
  return url.origin;
}

function parsePort(value) {
  const raw = value === undefined || value === '' ? '3081' : String(value).trim();
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid DSH_PORT: ${raw}`);
  }
  return port;
}

async function ensureDir(dirPath, { mode, uid, gid, chownEnabled }) {
  await mkdir(dirPath, { recursive: true, mode });
  await chmod(dirPath, mode);
  if (chownEnabled && uid !== undefined && gid !== undefined) {
    const info = await stat(dirPath);
    if (info.uid !== uid || info.gid !== gid) {
      await chown(dirPath, uid, gid);
    }
  }
}

async function writeFileAtomic(filePath, content, { mode, uid, gid, chownEnabled }) {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tempPath, content, { mode });
  await chmod(tempPath, mode);
  if (chownEnabled && uid !== undefined && gid !== undefined) {
    await chown(tempPath, uid, gid);
  }
  await rename(tempPath, filePath);
}

export async function initializeDeployment({
  appSecretsDir = process.env.DAA_APP_SECRETS_DIR || '/run/dsh-secrets',
  jupyterSecretsDir = process.env.DAA_JUPYTER_SECRETS_DIR || '/run/jupyter-secrets',
  quantSecretsDir = process.env.DAA_QUANT_SECRETS_DIR || '/run/quant-secrets',
  quantLakeDir = process.env.DAA_QUANT_LAKE_DIR || '/mnt/quant-lake',
  jupyterKernelsDir = process.env.DAA_JUPYTER_KERNELS_DIR || '/mnt/jupyter-kernels',
  brieferRunsDir = process.env.DAA_BRIEFER_RUNS_DIR || '/mnt/briefer-runs',
  dataFilesDir = process.env.DAA_DATA_FILES_DIR || '/mnt/data-files',
  dshHomeDir = process.env.DAA_DSH_HOME_DIR || '/mnt/dsh-home',
  dshRuntimeDir = process.env.DAA_DSH_RUNTIME_DIR || '/mnt/dsh-runtime',
  dshPort = process.env.DSH_PORT,
  dshPublicOrigin = process.env.DSH_PUBLIC_ORIGIN,
  brieferLogLevel = process.env.BRIEFER_LOG_LEVEL || 'warn',
  appUid = 1000,
  appGid = 1000,
  chownEnabled = typeof process.getuid === 'function' && process.getuid() === 0,
} = {}) {
  const port = parsePort(dshPort);
  const publicOrigin = normalizeOrigin(dshPublicOrigin, port);

  await ensureDir(appSecretsDir, { mode: 0o755, uid: 0, gid: 0, chownEnabled });
  await ensureDir(join(appSecretsDir, 'master'), { mode: 0o700, uid: 0, gid: 0, chownEnabled });
  await ensureDir(join(appSecretsDir, 'db'), { mode: 0o755, uid: 0, gid: 0, chownEnabled });
  await ensureDir(join(appSecretsDir, 'services'), { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(jupyterSecretsDir, { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(quantSecretsDir, { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(quantLakeDir, { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(jupyterKernelsDir, { mode: 0o755, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(brieferRunsDir, { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(dataFilesDir, { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(dshHomeDir, { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(dshRuntimeDir, { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });
  await ensureDir(join(dshRuntimeDir, 'briefer'), { mode: 0o700, uid: appUid, gid: appGid, chownEnabled });

  const masterPath = join(appSecretsDir, 'master', 'secrets.json');
  let secrets = {};
  let existed = false;
  try {
    const raw = await readFile(masterPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Master secrets file must contain a JSON object');
    }
    secrets = parsed;
    existed = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new Error(`Refusing to overwrite unreadable master secrets at ${masterPath}: ${error.message}`);
    }
  }

  let updated = !existed;
  for (const [key, generate] of SECRET_SPECS) {
    if (typeof secrets[key] !== 'string' || secrets[key].length === 0) {
      secrets[key] = generate();
      updated = true;
    }
  }

  const connectionServiceToken = deriveConnectionServiceToken(secrets.dataConnectionEncryptionKey);

  if (updated) {
    await writeFileAtomic(masterPath, JSON.stringify(secrets, null, 2) + '\n', {
      mode: 0o600,
      uid: 0,
      gid: 0,
      chownEnabled,
    });
  }

  // Postgres entrypoint re-execs as the postgres OS user before reading *_FILE,
  // so DB password files live in db/ with read-only permissions while service secrets remain 0600 for uid 1000.
  await writeFileAtomic(join(appSecretsDir, 'db', 'briefer.password'), secrets.brieferDbPassword, {
    mode: 0o444,
    uid: 0,
    gid: 0,
    chownEnabled,
  });
  await writeFileAtomic(join(appSecretsDir, 'db', 'data.password'), secrets.dataDbPassword, {
    mode: 0o444,
    uid: 0,
    gid: 0,
    chownEnabled,
  });

  // Python kernels receive only their own Jupyter token and internal Data API URL.
  await writeFileAtomic(
    join(jupyterSecretsDir, 'jupyter.env'),
    formatShellEnv({
      JUPYTER_TOKEN: secrets.jupyterToken,
      DATA_PLATFORM_API_URL: 'http://data-api:8096',
    }),
    { mode: 0o600, uid: appUid, gid: appGid, chownEnabled },
  );

  await writeFileAtomic(
    join(appSecretsDir, 'services', 'briefer-api.env'),
    formatShellEnv({
      NODE_ENV: 'production',
      PORT: '8094',
      LOG_LEVEL: brieferLogLevel,
      ALLOW_HTTP: 'true',
      API_URL: 'http://briefer-api:8094',
      FRONTEND_URL: publicOrigin,
      POSTGRES_USERNAME: 'briefer',
      POSTGRES_HOSTNAME: 'briefer-db',
      POSTGRES_PORT: '5432',
      POSTGRES_DATABASE: 'briefer',
      POSTGRES_SSL_DISABLED: 'true',
      POSTGRES_PASSWORD: secrets.brieferDbPassword,
      POSTGRES_PRISMA_URL: `postgresql://briefer:${secrets.brieferDbPassword}@briefer-db:5432/briefer?schema=public`,
      LOGIN_JWT_SECRET: secrets.loginJwtSecret,
      AUTH_JWT_SECRET: secrets.authJwtSecret,
      ENVIRONMENT_VARIABLES_ENCRYPTION_KEY: secrets.environmentVariablesEncryptionKey,
      DATASOURCES_ENCRYPTION_KEY: secrets.datasourcesEncryptionKey,
      WORKSPACE_SECRETS_ENCRYPTION_KEY: secrets.workspaceSecretsEncryptionKey,
      AI_API_URL: 'http://127.0.0.1:8000',
      AI_API_USERNAME: secrets.aiApiUsername,
      AI_API_PASSWORD: secrets.aiApiPassword,
      PYTHON_ALLOWED_LIBRARIES: 'plotly,matplotlib,numpy,pandas',
      JUPYTER_HOST: 'jupyter',
      JUPYTER_PORT: '8888',
      JUPYTER_TOKEN: secrets.jupyterToken,
      DISABLE_ANONYMOUS_TELEMETRY: 'true',
      DISABLE_UPDATE_CHECK: 'true',
      BRIEFER_LOCAL_ONLY: 'true',
      BRIEFER_INTEGRATION_KEY: secrets.brieferIntegrationKey,
      BRIEFER_INTEGRATION_DIR: '/var/lib/briefer/runs',
      DATA_PLATFORM_API_URL: 'http://data-api:8096',
      DATA_CONNECTION_SERVICE_TOKEN: connectionServiceToken,
    }),
    { mode: 0o600, uid: appUid, gid: appGid, chownEnabled },
  );

  const dataDatabaseUrl = `postgresql://dsh_data:${secrets.dataDbPassword}@data-db:5432/chinook`;

  // Research workers receive only their own token, never DB/backend credentials.
  await writeFileAtomic(
    join(quantSecretsDir, 'quant-engine.env'),
    formatShellEnv({
      QUANT_ENGINE_TOKEN: secrets.quantEngineToken,
      QUANT_ENGINE_URL: 'http://quant-engine:8098',
      QUANT_ENGINE_HOST: '0.0.0.0',
      QUANT_ENGINE_PORT: '8098',
      QUANT_LAKE_DIR: '/var/lib/quant-lake',
    }),
    { mode: 0o600, uid: appUid, gid: appGid, chownEnabled },
  );

  await writeFileAtomic(
    join(appSecretsDir, 'services', 'data-api.env'),
    formatShellEnv({
      DATA_DATABASE_URL: dataDatabaseUrl,
      DATA_CONNECTION_ENCRYPTION_KEY: secrets.dataConnectionEncryptionKey,
      DATA_PLATFORM_HOST: '0.0.0.0',
      DATA_PLATFORM_PORT: '8096',
      DATA_CONNECTOR_URL: 'http://127.0.0.1:8097',
      DATA_FILE_STORAGE_DIR: '/var/lib/data-platform/files',
    }),
    { mode: 0o600, uid: appUid, gid: appGid, chownEnabled },
  );

  await writeFileAtomic(
    join(appSecretsDir, 'services', 'data-connector.env'),
    formatShellEnv({
      DATA_DATABASE_URL: dataDatabaseUrl,
      DATA_CONNECTION_ENCRYPTION_KEY: secrets.dataConnectionEncryptionKey,
      DATA_CONNECTOR_HOST: '127.0.0.1',
      DATA_CONNECTOR_PORT: '8097',
    }),
    { mode: 0o600, uid: appUid, gid: appGid, chownEnabled },
  );

  await writeFileAtomic(
    join(appSecretsDir, 'services', 'dsh-web.env'),
    formatShellEnv({
      DATA_CONNECTION_ENCRYPTION_KEY: secrets.dataConnectionEncryptionKey,
      DATA_PLATFORM_API_URL: 'http://data-api:8096',
      QUANT_ENGINE_URL: 'http://quant-engine:8098',
      QUANT_ENGINE_TOKEN: secrets.quantEngineToken,
    }),
    { mode: 0o600, uid: appUid, gid: appGid, chownEnabled },
  );

  await writeFileAtomic(
    join(dshRuntimeDir, 'briefer', 'config.json'),
    JSON.stringify(
      {
        version: 1,
        apiUrl: 'http://briefer-api:8094',
        key: secrets.brieferIntegrationKey,
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600, uid: appUid, gid: appGid, chownEnabled },
  );

  return {
    created: !existed,
    updated,
    publicOrigin,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await initializeDeployment();
  console.log(
    result.created
      ? `Deployment secrets initialized for ${result.publicOrigin}.`
      : `Existing deployment secrets preserved for ${result.publicOrigin}.`,
  );
}
