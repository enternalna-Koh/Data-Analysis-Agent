import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import YAML from 'yaml';
import { SecretStore } from '../data-platform/connections/secrets.mjs';
import { deriveConnectionServiceToken, initializeDeployment } from '../deploy/docker/runtime/init.mjs';
import { initializeDataDatabase } from '../deploy/docker/runtime/data-init.mjs';
import { dockerIngress } from '../deploy/docker/runtime/dsh-web-ingress.mjs';

const root = resolve(import.meta.dirname, '..');

test('full-stack compose covers all services, exposes only loopback web port, isolates secrets and uses named volumes only', async () => {
  const compose = YAML.parse(await readFile(join(root, 'deploy/docker/compose.yaml'), 'utf8'));
  const codespacesCompose = YAML.parse(await readFile(join(root, 'deploy/codespaces/compose.yaml'), 'utf8'));

  assert.equal(compose.name, 'data-analysis-agent');

  const expectedServices = [
    'init',
    'briefer-db',
    'data-db',
    'briefer-migrate',
    'data-init',
    'jupyter',
    'data-api',
    'data-connector',
    'briefer-api',
    'dsh-web',
    'quant-engine',
  ];
  for (const name of expectedServices) {
    assert.ok(compose.services[name], `Missing service in deploy/docker/compose.yaml: ${name}`);
  }

  // Only dsh-web may publish a host port, and it must default to 127.0.0.1 loopback.
  for (const [name, service] of Object.entries(compose.services)) {
    const ports = service.ports ?? [];
    if (name === 'dsh-web') {
      assert.equal(ports.length, 1);
      assert.equal(ports[0], '127.0.0.1:${DSH_PORT:-3081}:3081');
      assert.ok(Array.isArray(service.extra_hosts) && service.extra_hosts.includes('host.docker.internal:host-gateway'));
    } else {
      assert.deepEqual(ports, [], `Internal service '${name}' must not publish host ports`);
    }
  }

  // Every mount in compose.yaml must use a declared named volume (no host bind mounts).
  const declaredVolumes = new Set(Object.keys(compose.volumes ?? {}));
  for (const [name, service] of Object.entries(compose.services)) {
    for (const mount of service.volumes ?? []) {
      const source = String(mount).split(':')[0];
      assert.ok(declaredVolumes.has(source), `Service '${name}' mount '${mount}' must use a named volume`);
      assert.ok(!source.startsWith('.') && !source.startsWith('/'), `Service '${name}' must not bind-mount host path '${mount}'`);
    }
  }

  // Databases reuse the exact pinned pgvector digest from codespaces and stay on internal db_net.
  const pinnedPgImage = codespacesCompose.services['briefer-db'].image;
  assert.equal(compose.services['briefer-db'].image, pinnedPgImage);
  assert.equal(compose.services['data-db'].image, pinnedPgImage);

  // Never depend on :latest; all 6 app images support explicit version tags plus immutable digest pinning.
  for (const [name, service] of Object.entries(compose.services)) {
    assert.doesNotMatch(String(service.image), /:latest\b/i, `Service '${name}' must never use :latest`);
  }
  assert.match(compose.services['dsh-web'].image, /\$\{DAA_WEB_DIGEST:-\}$/);
  assert.match(compose.services['briefer-api'].image, /\$\{DAA_BRIEFER_DIGEST:-\}$/);
  assert.match(compose.services['briefer-migrate'].image, /\$\{DAA_BRIEFER_DIGEST:-\}$/);
  assert.match(compose.services['data-api'].image, /\$\{DAA_DATA_API_DIGEST:-\}$/);
  assert.match(compose.services['init'].image, /\$\{DAA_DATA_API_DIGEST:-\}$/);
  assert.match(compose.services['data-init'].image, /\$\{DAA_DATA_API_DIGEST:-\}$/);
  assert.match(compose.services['data-connector'].image, /\$\{DAA_CONNECTOR_DIGEST:-\}$/);
  assert.match(compose.services['jupyter'].image, /\$\{DAA_JUPYTER_DIGEST:-\}$/);
  assert.match(compose.services['quant-engine'].image, /\$\{DAA_QUANT_ENGINE_DIGEST:-\}$/);
  assert.deepEqual(compose.services['briefer-db'].networks, ['db_net']);
  assert.deepEqual(compose.services['data-db'].networks, ['db_net']);
  assert.equal(compose.networks.db_net.internal, true);
  assert.equal(compose.networks.kernel_net.internal, true);
  assert.equal(compose.networks.quant_net.internal, true);

  const quant = compose.services['quant-engine'];
  assert.deepEqual(quant.networks, ['quant_net', 'quant_egress_net']);
  assert.equal(compose.networks.quant_egress_net.driver, 'bridge');
  assert.deepEqual(quant.volumes, ['quant_lake:/var/lib/quant-lake', 'quant_secrets:/run/quant-secrets:ro']);
  assert.equal(compose.services['dsh-web'].depends_on['quant-engine'].condition, 'service_healthy');
  for (const [name, service] of Object.entries(compose.services)) {
    if (!['dsh-web', 'quant-engine'].includes(name)) {
      assert.ok(!(service.networks ?? []).includes('quant_net'), `${name} must not join quant_net`);
    }
    if (name !== 'quant-engine') {
      assert.ok(!(service.networks ?? []).includes('quant_egress_net'), `${name} must not join quant_egress_net`);
    }
  }
  assert.ok(compose.services['dsh-web'].networks.includes('quant_net'));
  assert.ok(compose.services.init.volumes.includes('quant_lake:/mnt/quant-lake'));
  assert.ok(compose.services.init.volumes.includes('quant_secrets:/run/quant-secrets'));

  // Jupyter never receives backend/DB secrets or DSH state, reaches DBs only via data-api on internal kernel_net,
  // and uses a dedicated kernel_egress_net bridge exclusively for outbound public market/package requests.
  const jupyterMounts = compose.services.jupyter.volumes.join('\n');
  assert.doesNotMatch(jupyterMounts, /app_secrets|dsh_home|dsh_runtime|docker\.sock/);
  assert.deepEqual(compose.services.jupyter.networks, ['kernel_net', 'kernel_egress_net']);
  assert.equal(compose.networks.kernel_egress_net?.driver, 'bridge');
  assert.equal(compose.networks.kernel_egress_net?.internal, undefined);
  for (const [name, service] of Object.entries(compose.services)) {
    if (name === 'jupyter') continue;
    assert.ok(!(service.networks ?? []).includes('kernel_egress_net'), `Service '${name}' must not attach to kernel_egress_net`);
  }

  // Python SQLAlchemy connector shares data-api's loopback namespace so it stays strictly on 127.0.0.1:8097.
  assert.equal(compose.services['data-connector'].network_mode, 'service:data-api');
  assert.equal(compose.services['data-connector'].networks, undefined);

  // Long-running services must define restart policy and healthcheck; one-shot jobs must not restart.
  for (const oneShot of ['init', 'briefer-migrate', 'data-init']) {
    assert.equal(compose.services[oneShot].restart, 'no');
  }
  for (const daemon of ['briefer-db', 'data-db', 'jupyter', 'data-api', 'data-connector', 'briefer-api', 'dsh-web', 'quant-engine']) {
    assert.equal(compose.services[daemon].restart, 'unless-stopped', `${daemon} must set restart: unless-stopped`);
    assert.ok(compose.services[daemon].healthcheck?.test, `${daemon} must define a healthcheck`);
  }

  // Dependency graph must be acyclic and reference valid services.
  const visiting = new Set();
  const visited = new Set();
  function visit(name) {
    assert.ok(!visiting.has(name), `Circular depends_on involving ${name}`);
    if (visited.has(name)) return;
    visiting.add(name);
    const deps = compose.services[name].depends_on ?? {};
    for (const dep of Array.isArray(deps) ? deps : Object.keys(deps)) {
      assert.ok(compose.services[dep], `Unknown dependency '${dep}' on '${name}'`);
      visit(dep);
    }
    visiting.delete(name);
    visited.add(name);
  }
  for (const name of Object.keys(compose.services)) visit(name);
});

test('compose.build.yaml targets linux/amd64 and matches Dockerfile stages', async () => {
  const compose = YAML.parse(await readFile(join(root, 'deploy/docker/compose.yaml'), 'utf8'));
  const buildOverride = YAML.parse(await readFile(join(root, 'deploy/docker/compose.build.yaml'), 'utf8'), { merge: true });
  const dockerfile = await readFile(join(root, 'deploy/docker/Dockerfile'), 'utf8');

  const stages = new Set([...dockerfile.matchAll(/^FROM\s+.+\s+AS\s+([a-zA-Z0-9_-]+)\s*$/gm)].map(m => m[1]));
  for (const target of ['briefer', 'data-api', 'web', 'connector', 'jupyter', 'quant-engine']) {
    assert.ok(stages.has(target), `Dockerfile missing stage '${target}'`);
  }
  assert.match(dockerfile, /BRIEFER_COMMIT=2ee5e84b2b40a065cbe37f780e27c228dcbf9174/);
  assert.match(dockerfile, /prepare-briefer\.mjs --source-only/);
  assert.match(dockerfile, /test ! -e \/app\/\.runtime/);
  assert.ok(dockerfile.split(" AS connector\n")[1]?.split("\nFROM ")[0]
    .includes("COPY data-platform/connections/sql-policy.json /app/data-platform/connections/sql-policy.json"));
  const jupyterStage = dockerfile.split(" AS jupyter\n")[1] ?? '';
  assert.ok(jupyterStage.includes('COPY deploy/codespaces/quant_market.py /tmp/quant_market.py'));
  const quantStage = dockerfile.split(' AS quant-engine\n')[1] ?? '';
  const quantBuilder = dockerfile.split(' AS quant-engine-builder\n')[1]?.split('\nFROM ')[0] ?? '';
  assert.match(dockerfile, /ARG PYTHON_QUANT_BASE_IMAGE=python:3\.12-slim-bookworm/);
  assert.match(quantBuilder, /uv==0\.9\.4/);
  assert.match(quantBuilder, /COPY quant-engine\/pyproject\.toml quant-engine\/uv\.lock/);
  assert.match(quantBuilder, /uv sync .*--python python3\.12 --frozen --no-dev/);
  assert.match(quantStage, /apt-get install -y --no-install-recommends ca-certificates libgomp1/);
  assert.match(quantStage, /USER quantuser/);
  assert.match(quantStage, /quant-secrets\/quant-engine\.env/);
  assert.match(jupyterStage, /apt-get install -y --no-install-recommends libgomp1/);
  const codespacesKernel = await readFile(join(root, 'deploy/codespaces/Jupyter.Dockerfile'), 'utf8');
  assert.match(codespacesKernel, /apt-get install -y --no-install-recommends libgomp1/);
  const kernelRequirements = await readFile(join(root, 'deploy/codespaces/kernel-requirements.txt'), 'utf8');
  for (const pkg of ['scikit-learn', 'lightgbm', 'statsmodels', 'cvxpy', 'arch']) {
    assert.ok(kernelRequirements.split('\n').some(line => line.startsWith(`${pkg}==`)), `Missing ${pkg} kernel pin`);
  }

  const kernelTag = '${DAA_JUPYTER_TAG:-${DAA_IMAGE_TAG:-0.1.0}}';
  assert.ok(compose.services.jupyter.image.includes(kernelTag));
  assert.equal(buildOverride.services.jupyter.build.args.IMAGE_VERSION, kernelTag);
  const builtImages = Object.keys(buildOverride.services).map(name => compose.services[name]?.image);
  assert.equal(builtImages.length, 6);
  assert.equal(new Set(builtImages).size, builtImages.length, 'Build and export each image tag only once');

  for (const [serviceName, cfg] of Object.entries(buildOverride.services)) {
    assert.ok(compose.services[serviceName], `compose.build.yaml references unknown service '${serviceName}'`);
    assert.equal(cfg.build.dockerfile, 'deploy/docker/Dockerfile');
    assert.deepEqual(cfg.build.platforms, ['linux/amd64']);
    assert.ok(stages.has(cfg.build.target), `compose.build.yaml target '${cfg.build.target}' not in Dockerfile`);
  }
});

test('init.mjs generates secrets idempotently, preserves keys on restart, isolates jupyter env, and matches SecretStore + Python auth', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'daa-init-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const paths = {
    appSecretsDir: join(dir, 'app-secrets'),
    jupyterSecretsDir: join(dir, 'jupyter-secrets'),
    quantSecretsDir: join(dir, 'quant-secrets'),
    quantLakeDir: join(dir, 'quant-lake'),
    jupyterKernelsDir: join(dir, 'jupyter-kernels'),
    brieferRunsDir: join(dir, 'briefer-runs'),
    dataFilesDir: join(dir, 'data-files'),
    dshHomeDir: join(dir, 'dsh-home'),
    dshRuntimeDir: join(dir, 'dsh-runtime'),
    chownEnabled: false,
  };

  const first = await initializeDeployment({ ...paths, dshPort: '3081' });
  assert.equal(first.created, true);
  assert.equal(first.publicOrigin, 'http://127.0.0.1:3081');

  const masterBefore = JSON.parse(await readFile(join(paths.appSecretsDir, 'master/secrets.json'), 'utf8'));
  assert.match(masterBefore.quantEngineToken, /^[a-f0-9]{64}$/);
  const readEnv = file => JSON.parse(execFileSync('/bin/sh', [
    join(root, 'deploy/docker/runtime/run-with-env.sh'), file, 'node', '-e',
    'console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("QUANT_")))))',
  ], { encoding: 'utf8' }));
  const quantEnv = readEnv(join(paths.quantSecretsDir, 'quant-engine.env'));
  const webQuantEnv = readEnv(join(paths.appSecretsDir, 'services/dsh-web.env'));
  assert.equal(quantEnv.QUANT_ENGINE_TOKEN, masterBefore.quantEngineToken);
  assert.equal(webQuantEnv.QUANT_ENGINE_TOKEN, masterBefore.quantEngineToken);
  assert.equal(quantEnv.QUANT_ENGINE_URL, 'http://quant-engine:8098');
  assert.equal(webQuantEnv.QUANT_ENGINE_URL, quantEnv.QUANT_ENGINE_URL);
  assert.equal(quantEnv.QUANT_LAKE_DIR, '/var/lib/quant-lake');
  const quantEnvText = await readFile(join(paths.quantSecretsDir, 'quant-engine.env'), 'utf8');
  assert.deepEqual(quantEnvText.trim().split('\n').map(line => line.split('=')[0]),
    ['QUANT_ENGINE_TOKEN', 'QUANT_ENGINE_URL', 'QUANT_ENGINE_HOST', 'QUANT_ENGINE_PORT', 'QUANT_LAKE_DIR']);
  assert.doesNotMatch(quantEnvText, /POSTGRES|DATA_DATABASE|BRIEFER|JUPYTER|ENCRYPTION_KEY/);

  // Cross-check DATA_CONNECTION_ENCRYPTION_KEY and derived HMAC token against SecretStore.
  const store = new SecretStore({ environmentKey: masterBefore.dataConnectionEncryptionKey });
  const expectedToken = await store.internalToken();
  assert.equal(deriveConnectionServiceToken(masterBefore.dataConnectionEncryptionKey), expectedToken);

  // Cross-check against Python connector auth.py if python3 is available.
  const pythonToken = execFileSync(
    'python3',
    [
      '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); from dsh_connector.auth import internal_token; print(internal_token())',
      join(root, 'data-platform/connector-python'),
    ],
    {
      env: { ...process.env, DATA_CONNECTION_ENCRYPTION_KEY: masterBefore.dataConnectionEncryptionKey },
      encoding: 'utf8',
    },
  ).trim();
  assert.equal(pythonToken, expectedToken);

  // Verify least privilege for jupyter.env (only JUPYTER_TOKEN and DATA_PLATFORM_API_URL).
  const jupyterEnvText = await readFile(join(paths.jupyterSecretsDir, 'jupyter.env'), 'utf8');
  const jupyterKeys = jupyterEnvText.trim().split('\n').map(l => l.split('=')[0]);
  assert.deepEqual(jupyterKeys, ['JUPYTER_TOKEN', 'DATA_PLATFORM_API_URL']);
  assert.doesNotMatch(jupyterEnvText, new RegExp(masterBefore.brieferDbPassword));
  assert.doesNotMatch(jupyterEnvText, new RegExp(masterBefore.dataDbPassword));
  assert.doesNotMatch(jupyterEnvText, new RegExp(masterBefore.brieferIntegrationKey));

  // Verify run-with-env.sh loads generated service env files cleanly in POSIX sh.
  const exported = execFileSync(
    '/bin/sh',
    [
      join(root, 'deploy/docker/runtime/run-with-env.sh'),
      join(paths.appSecretsDir, 'services/briefer-api.env'),
      'node',
      '-e',
      'console.log(JSON.stringify({token:process.env.DATA_CONNECTION_SERVICE_TOKEN,key:process.env.BRIEFER_INTEGRATION_KEY,fe:process.env.FRONTEND_URL,host:process.env.POSTGRES_HOSTNAME,jup:process.env.JUPYTER_HOST}))',
    ],
    { encoding: 'utf8' },
  );
  const parsedExport = JSON.parse(exported);
  assert.equal(parsedExport.token, expectedToken);
  assert.equal(parsedExport.key, masterBefore.brieferIntegrationKey);
  assert.equal(parsedExport.fe, 'http://127.0.0.1:3081');
  assert.equal(parsedExport.host, 'briefer-db');
  assert.equal(parsedExport.jup, 'jupyter');

  const brieferConfig = JSON.parse(await readFile(join(paths.dshRuntimeDir, 'briefer/config.json'), 'utf8'));
  assert.deepEqual(brieferConfig, {
    version: 1,
    apiUrl: 'http://briefer-api:8094',
    key: masterBefore.brieferIntegrationKey,
  });

  // Second run with custom port must preserve every single secret and update FRONTEND_URL only.
  const second = await initializeDeployment({ ...paths, dshPort: '3088' });
  assert.equal(second.created, false);
  assert.equal(second.updated, false);
  assert.equal(second.publicOrigin, 'http://127.0.0.1:3088');

  const masterAfter = JSON.parse(await readFile(join(paths.appSecretsDir, 'master/secrets.json'), 'utf8'));
  assert.deepEqual(masterAfter, masterBefore);
  assert.equal(await readFile(join(paths.quantSecretsDir, 'quant-engine.env'), 'utf8'), quantEnvText);

  // An existing five-image deployment gains only the quant token on upgrade.
  const legacy = { ...masterAfter };
  delete legacy.quantEngineToken;
  await writeFile(join(paths.appSecretsDir, 'master/secrets.json'), JSON.stringify(legacy));
  const upgraded = await initializeDeployment({ ...paths, dshPort: '3088' });
  assert.equal(upgraded.created, false);
  assert.equal(upgraded.updated, true);
  const upgradedMaster = JSON.parse(await readFile(join(paths.appSecretsDir, 'master/secrets.json'), 'utf8'));
  assert.match(upgradedMaster.quantEngineToken, /^[a-f0-9]{64}$/);
  const { quantEngineToken: _newToken, ...preserved } = upgradedMaster;
  assert.deepEqual(preserved, legacy);
  assert.equal(readEnv(join(paths.quantSecretsDir, 'quant-engine.env')).QUANT_ENGINE_TOKEN, upgradedMaster.quantEngineToken);
  assert.equal((await initializeDeployment({ ...paths, dshPort: '3088' })).updated, false);

  const brieferEnvAfter = await readFile(join(paths.appSecretsDir, 'services/briefer-api.env'), 'utf8');
  assert.match(brieferEnvAfter, /FRONTEND_URL='http:\/\/127\.0\.0\.1:3088'/);

  // Corrupted master secrets file must fail loudly and never silently regenerate.
  await writeFile(join(paths.appSecretsDir, 'master/secrets.json'), '{broken json', 'utf8');
  await assert.rejects(
    initializeDeployment({ ...paths, dshPort: '3081' }),
    /Refusing to overwrite unreadable master secrets/,
  );
});

test('data-init.mjs seeds Chinook once on empty DB and preserves existing data on subsequent runs', async () => {
  const calls = [];
  const makeClient = ({ catalogReady, chinookReady, failOnCatalog = false }) => ({
    async query(sql) {
      calls.push(sql.slice(0, 200));
      if (sql.includes('to_regclass')) {
        return { rows: [{ catalog_ready: catalogReady, chinook_ready: chinookReady }] };
      }
      if (failOnCatalog && sql.includes('create schema if not exists catalog')) {
        throw new Error('simulated failure');
      }
      return { rows: [] };
    },
  });

  // 1. Fresh empty DB -> seeds Chinook + catalog.
  const seeded = await initializeDataDatabase({
    client: makeClient({ catalogReady: null, chinookReady: null }),
    seedDir: join(root, 'data-platform/seed'),
    seedChinook: true,
  });
  assert.equal(seeded.action, 'seeded-chinook');
  assert.ok(!calls.some(sql => sql.startsWith('\uFEFF')), 'PostgreSQL must not receive a UTF-8 BOM');
  assert.equal(calls.filter(c => c.includes('Chinook Database')).length, 1);
  assert.equal(calls.filter(c => c.includes('create schema if not exists catalog')).length, 1);

  // 2. Existing DB -> skips seed completely.
  calls.length = 0;
  const preserved = await initializeDataDatabase({
    client: makeClient({ catalogReady: 'catalog.datasets', chinookReady: 'public.album' }),
    seedDir: join(root, 'data-platform/seed'),
    seedChinook: true,
  });
  assert.equal(preserved.action, 'preserved');
  assert.equal(calls.filter(c => c.includes('Chinook Database')).length, 0);
  assert.equal(calls.filter(c => c.includes('create schema if not exists catalog')).length, 0);

  // 3. Empty DB with seedChinook=false -> catalog only.
  calls.length = 0;
  const catalogOnly = await initializeDataDatabase({
    client: makeClient({ catalogReady: null, chinookReady: null }),
    seedDir: join(root, 'data-platform/seed'),
    seedChinook: false,
  });
  assert.equal(catalogOnly.action, 'initialized-catalog');
  assert.equal(calls.filter(c => c.includes('Chinook Database')).length, 0);
  assert.equal(calls.filter(c => c.includes('create schema if not exists catalog')).length, 1);

  // 4. Error rolls back transaction.
  calls.length = 0;
  await assert.rejects(
    initializeDataDatabase({
      client: makeClient({ catalogReady: null, chinookReady: 'public.album', failOnCatalog: true }),
      seedDir: join(root, 'data-platform/seed'),
      seedChinook: false,
    }),
    /simulated failure/,
  );
  assert.ok(calls.includes('ROLLBACK'));
});

test('DSH ingress selects the Docker bridge but requires a real IPv4 gateway', () => {
  const interfaces = { eth0: [{ family: 'IPv4', internal: false, address: '172.18.0.2' }] };
  const routes = 'Iface\tDestination\tGateway\tFlags\neth0\t00000000\t010012AC\t0003';
  assert.deepEqual(dockerIngress(routes, interfaces), { address: '172.18.0.2', gateway: '172.18.0.1' });
  assert.throws(() => dockerIngress(routes.replace('010012AC', '00000000'), interfaces), /gateway/);
  assert.throws(() => dockerIngress(routes, {}), /gateway/);
});

test('dsh-web-entrypoint.sh syncs immutable profile code on install/upgrade while preserving user config and credentials', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'daa-web-entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const imageProfile = join(dir, 'image-profile');
  const dshHome = join(dir, 'dsh-home');
  const envFile = join(dir, 'dsh-web.env');
  const cordisTemplate = join(dir, 'cordis.template.yml');

  await mkdir(join(imageProfile, 'local-plugins/demo'), { recursive: true });
  await mkdir(join(imageProfile, 'node_modules/demo-pkg'), { recursive: true });
  await writeFile(join(imageProfile, 'package.json'), '{"version":"1.0.0"}\n');
  await writeFile(join(imageProfile, 'local-plugins/demo/index.js'), 'export const v = 1;\n');
  await writeFile(join(imageProfile, 'node_modules/demo-pkg/index.js'), 'export const pkg = 1;\n');
  await writeFile(join(imageProfile, '.image-build-id'), '0.1.0-aaaa\n');
  await writeFile(cordisTemplate, '- id: template-default\n');
  await writeFile(envFile, "DATA_CONNECTION_ENCRYPTION_KEY='test'\nDATA_PLATFORM_API_URL='http://data-api:8096'\n");

  const runEntry = (extraEnv = {}) =>
    execFileSync(
      '/bin/sh',
      [
        join(root, 'deploy/docker/runtime/dsh-web-entrypoint.sh'),
        'node',
        '-e',
        'console.log(JSON.stringify({origin:process.env.DSH_PUBLIC_ORIGIN,api:process.env.DATA_PLATFORM_API_URL}))',
      ],
      {
        env: {
          ...process.env,
          DSH_HOME: dshHome,
          DSH_IMAGE_PROFILE_DIR: imageProfile,
          DSH_CORDIS_TEMPLATE: cordisTemplate,
          DSH_ENV_FILE: envFile,
          ...extraEnv,
        },
        encoding: 'utf8',
      },
    );

  // First boot: syncs code, seeds cordis.patch.yml & solid default skin state, computes default DSH_PUBLIC_ORIGIN.
  const firstOut = JSON.parse(runEntry({ DSH_PORT: '3099' }));
  assert.equal(firstOut.origin, 'http://127.0.0.1:3099');
  assert.equal(firstOut.api, 'http://data-api:8096');
  assert.equal(await readFile(join(dshHome, 'profiles/web/cordis.patch.yml'), 'utf8'), '- id: template-default\n');
  assert.equal(await readFile(join(dshHome, 'profiles/web/local-plugins/demo/index.js'), 'utf8'), 'export const v = 1;\n');
  assert.deepEqual(
    JSON.parse(await readFile(join(dshHome, 'skin-center-active.json'), 'utf8')),
    { active: null, initialized: true },
  );

  // Simulate user settings, skin choice, credentials, and sessions persisted in DSH_HOME.
  await writeFile(join(dshHome, 'profiles/web/cordis.patch.yml'), '- id: user-model-config\n');
  await writeFile(join(dshHome, 'skin-center-active.json'), '{"active":"blue-fantasy","initialized":true}\n');
  await writeFile(join(dshHome, '.credentials.yaml'), 'secret: keep-me\n');
  await mkdir(join(dshHome, 'sessions'), { recursive: true });
  await writeFile(join(dshHome, 'sessions/s1.jsonl'), '{"msg":"hello"}\n');

  // Simulate image upgrade (v2 code + new .image-build-id).
  await writeFile(join(imageProfile, 'local-plugins/demo/index.js'), 'export const v = 2;\n');
  await writeFile(join(imageProfile, 'node_modules/demo-pkg/index.js'), 'export const pkg = 2;\n');
  await writeFile(join(imageProfile, '.image-build-id'), '0.2.0-bbbb\n');

  runEntry();

  // Upgraded image code is refreshed; user settings are preserved and ui-brand-official disable is merged once.
  assert.equal(await readFile(join(dshHome, 'profiles/web/local-plugins/demo/index.js'), 'utf8'), 'export const v = 2;\n');
  assert.equal(await readFile(join(dshHome, 'profiles/web/node_modules/demo-pkg/index.js'), 'utf8'), 'export const pkg = 2;\n');
  const upgradedPatch = await readFile(join(dshHome, 'profiles/web/cordis.patch.yml'), 'utf8');
  assert.match(upgradedPatch, /^- id: ui-brand-official\n  disabled: true\n/m);
  assert.match(upgradedPatch, /^- id: user-model-config$/m);
  // Running a third time must not duplicate ui-brand-official.
  runEntry();
  const upgradedPatchTwice = await readFile(join(dshHome, 'profiles/web/cordis.patch.yml'), 'utf8');
  assert.equal((upgradedPatchTwice.match(/id: ui-brand-official/g) ?? []).length, 1);
  assert.deepEqual(
    JSON.parse(await readFile(join(dshHome, 'skin-center-active.json'), 'utf8')),
    { active: 'blue-fantasy', initialized: true },
  );
  assert.equal(await readFile(join(dshHome, '.credentials.yaml'), 'utf8'), 'secret: keep-me\n');
  assert.equal(await readFile(join(dshHome, 'sessions/s1.jsonl'), 'utf8'), '{"msg":"hello"}\n');
});

test('shell scripts pass syntax checks and deploy.sh handles spaces/Chinese paths, preflight, URL rewriting, and safe down', async t => {
  execFileSync('bash', ['-n', join(root, 'deploy.sh')]);
  execFileSync('bash', ['-n', join(root, 'deploy/docker/build-images.sh')]);
  execFileSync('/bin/sh', ['-n', join(root, 'deploy/docker/runtime/run-with-env.sh')]);
  execFileSync('/bin/sh', ['-n', join(root, 'deploy/docker/runtime/dsh-web-entrypoint.sh')]);

  const base = await mkdtemp(join(tmpdir(), 'daa-shell-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const installDir = join(base, '测试 路径', 'Data Analysis 应用');
  const mockBin = join(base, 'mock-bin');
  const callLog = join(base, 'docker-calls.log');
  await mkdir(join(installDir, 'deploy/docker'), { recursive: true });
  await mkdir(mockBin, { recursive: true });

  await copyFile(join(root, 'deploy.sh'), join(installDir, 'deploy.sh'));
  await chmod(join(installDir, 'deploy.sh'), 0o755);
  await copyFile(join(root, 'deploy/docker/compose.yaml'), join(installDir, 'deploy/docker/compose.yaml'));
  await copyFile(join(root, 'deploy/docker/compose.build.yaml'), join(installDir, 'deploy/docker/compose.build.yaml'));

  // Mock uname (Ubuntu x86_64) and docker CLI.
  const unameMock = join(mockBin, 'uname');
  await writeFile(
    unameMock,
    `#!/bin/sh
if [ "$1" = "-s" ]; then printf '%s\\n' "\${MOCK_OS:-Linux}"; exit 0; fi
if [ "$1" = "-m" ]; then printf '%s\\n' "\${MOCK_ARCH:-x86_64}"; exit 0; fi
printf '%s\\n' "\${MOCK_OS:-Linux}"
`,
    { mode: 0o755 },
  );

  const dockerMock = join(mockBin, 'docker');
  await writeFile(
    dockerMock,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${callLog}"
if [ "$1" = "info" ]; then
  printf 'linux|x86_64\\n'
  exit 0
fi
if [ "$1" = "compose" ]; then
  for arg in "$@"; do
    if [ "$arg" = "version" ]; then
      printf 'Docker Compose version v2.29.7\\n'
      exit 0
    fi
    if [ "$arg" = "logs" ]; then
      printf 'dsh-web-1 | dsh web: http://127.0.0.1:3081/?token=demo-token-123 (LAN: http://172.18.0.5:3081/?token=demo-token-123)\\n'
      exit 0
    fi
    if [ "$arg" = "ps" ]; then
      printf 'NAME   STATUS\\ndsh-web   Up (healthy)\\n'
      exit 0
    fi
  done
  exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );

  const mockEnv = { ...process.env, PATH: `${mockBin}:${process.env.PATH}` };

  // 1. Default up with custom port rewrites login URL cleanly even in Chinese/space path.
  const upOut = execFileSync('bash', [join(installDir, 'deploy.sh'), 'up'], {
    env: { ...mockEnv, DSH_PORT: '3085' },
    encoding: 'utf8',
  });
  assert.match(upOut, /http:\/\/127\.0\.0\.1:3085/);
  assert.match(upOut, /http:\/\/127\.0\.0\.1:3085\/\?token=demo-token-123/);
  assert.doesNotMatch(upOut, /172\.18\.0\.5/);

  // 2. up --build invokes compose.build.yaml then up -d --wait.
  execFileSync('bash', [join(installDir, 'deploy.sh'), 'up', '--build'], { env: mockEnv, encoding: 'utf8' });

  // 3. down never passes -v or --volumes.
  execFileSync('bash', [join(installDir, 'deploy.sh'), 'down'], { env: mockEnv, encoding: 'utf8' });

  const recorded = await readFile(callLog, 'utf8');
  assert.match(recorded, /compose\.yaml up -d --wait/);
  assert.match(recorded, /compose\.build\.yaml build/);
  assert.match(recorded, /compose\.yaml down/);
  assert.doesNotMatch(recorded, /down.*(-v|--volumes)/);

  // 4. Rejects ARM64 cleanly.
  assert.throws(
    () => execFileSync('bash', [join(installDir, 'deploy.sh'), 'status'], {
      env: { ...mockEnv, MOCK_ARCH: 'aarch64' },
      stdio: 'pipe',
    }),
    /x86_64 only/,
  );
});

test('deploy.ps1 meets Windows PowerShell 5.1 encoding, path-safety, preflight, and Compose invariants', async () => {
  const raw = await readFile(join(root, 'deploy.ps1'));
  const text = raw.toString('utf8');

  // Pure ASCII avoids Windows PowerShell 5.1 ANSI-codepage misparsing on Chinese/English Windows.
  for (let i = 0; i < raw.length; i++) {
    assert.ok(raw[i] < 0x80, `deploy.ps1 must stay pure ASCII for PowerShell 5.1 compatibility (non-ASCII byte at offset ${i})`);
  }
  assert.match(text, /\r\n/, 'deploy.ps1 should use CRLF line endings');

  // Required Windows 11 x64 + WSL2 + Linux container + Compose v2 checks.
  assert.match(text, /\$PSScriptRoot/);
  assert.match(text, /PROCESSOR_ARCHITECTURE\s+-ne\s+'AMD64'/);
  assert.match(text, /ProductType\s+-ne\s+1/);
  assert.match(text, /wsl\.exe/);
  assert.match(text, /\$dockerOs\s+-ne\s+'linux'/);
  assert.match(text, /'compose',\s*'version'/);
  assert.match(text, /'compose\.yaml'/);
  assert.match(text, /\$composeArgs\s*=\s*@\(Get-ComposeBaseArgs\)/);
  assert.ok(
    text.indexOf('$composeArgs = @(Get-ComposeBaseArgs)') < text.indexOf('switch ($Action)'),
    'deploy.ps1 must assign $composeArgs before switch ($Action) under Set-StrictMode',
  );
  assert.match(text, /& docker @upArgs/);
  assert.match(text, /'up',\s*'-d',\s*'--wait'/);
  assert.doesNotMatch(text, /Invoke-Expression|\biex\b/i);
  assert.doesNotMatch(text, /'down',\s*'-v'|'--volumes'/);
});

test('.dockerignore excludes secrets and runtime artifacts while retaining required templates', async () => {
  const dockerignore = await readFile(join(root, '.dockerignore'), 'utf8');
  for (const required of ['.git', '.runtime', 'backup', '**/backup', '.env', '.env.*', '*.key', '*.pem', '**/node_modules', '**/.venv']) {
    assert.ok(dockerignore.includes(required), `.dockerignore missing exclusion '${required}'`);
  }
  assert.ok(dockerignore.includes('!graphic-analysis/file-adapter/templates/eds-summary-v1.xlsx'));
  assert.ok(dockerignore.includes('!graphic-analysis/file-adapter/templates/eds-details-v1.xlsx'));
});

test('write-build-id.mjs produces deterministic stamps that change on plugin or version updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'daa-build-id-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'local-plugins/a'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"web"}\n');
  await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  await writeFile(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n');
  await writeFile(join(dir, 'local-plugins/a/index.js'), 'export const a = 1;\n');

  const stamp = (ver, ref) => {
    execFileSync(process.execPath, [join(root, 'deploy/docker/runtime/write-build-id.mjs'), dir], {
      env: { ...process.env, IMAGE_VERSION: ver, VCS_REF: ref },
    });
    return readFile(join(dir, '.image-build-id'), 'utf8');
  };

  const s1 = await stamp('0.1.0', 'abc123');
  const s2 = await stamp('0.1.0', 'abc123');
  assert.equal(s1, s2);
  assert.match(s1, /^0\.1\.0-[a-f0-9]{16}\n$/);

  await writeFile(join(dir, 'local-plugins/a/index.js'), 'export const a = 2;\n');
  const s3 = await stamp('0.1.0', 'abc123');
  assert.notEqual(s3, s1);

  const s4 = await stamp('0.2.0', 'abc123');
  assert.notEqual(s4, s3);
  assert.match(s4, /^0\.2\.0-[a-f0-9]{16}\n$/);
});

test('build-images.sh builds all 6 linux/amd64 targets without pushing by default', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'daa-build-script-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const mockBin = join(dir, 'mock-bin');
  const callLog = join(dir, 'docker-build.log');
  await mkdir(mockBin, { recursive: true });
  await writeFile(
    join(mockBin, 'docker'),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${callLog}"
if [ "$1" = "info" ]; then exit 0; fi
if [ "$1" = "buildx" ] && [ "$2" = "version" ]; then echo "github.com/docker/buildx v0.17.1"; exit 0; fi
exit 0
`,
    { mode: 0o755 },
  );

  execFileSync('bash', [join(root, 'deploy/docker/build-images.sh'), '--tag', '0.1.0-rc1', '--prefix', 'ghcr.io/example/daa'], {
    env: { ...process.env, PATH: `${mockBin}:${process.env.PATH}` },
    encoding: 'utf8',
  });

  const log = await readFile(callLog, 'utf8');
  for (const target of ['data-api', 'briefer', 'connector', 'jupyter', 'web', 'quant-engine']) {
    assert.match(log, new RegExp(`--platform linux/amd64 --load .*--target ${target} .* -t ghcr\\.io/example/daa-${target}:0\\.1\\.0-rc1`));
  }
  assert.doesNotMatch(log, /--push/);
});
