import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import {
  MODEL_PROVIDER_PRESETS,
  SUPPORTED_PROTOCOLS,
  createLlmProviderHttp,
  createLlmProviderService,
  deriveCredentialRef,
  discoverEndpointModels,
  normalizeHttpBaseUrl,
  validateApiKeyValue,
} from '../graphic-analysis/dsh-adapter/llm-providers.mjs';

function createMockContext({ initialProviders = {}, initialDefault = { provider: 'deepseek-official', model: 'deepseek-flash' } } = {}) {
  const credentialsMap = new Map();
  let revision = 1;
  let piAiUserProviders = structuredClone(initialProviders);
  let defaultModel = { ...initialDefault };

  const configurableCatalog = [
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [], declared: false },
    { provider: 'openai', displayName: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
    { provider: 'anthropic', displayName: 'anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], declared: false },
    { provider: 'google', displayName: 'google', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'google'], declared: false },
    { provider: 'openrouter', displayName: 'openrouter', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openrouter'], declared: false },
  ];

  const services = {
    settings: {
      writable: true,
      describe() {
        return [
          {
            ns: 'llm-deepseek',
            revision: 1,
            value: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
            base: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
            user: {},
          },
          {
            ns: 'llm-pi-ai',
            revision,
            value: { providers: structuredClone(piAiUserProviders) },
            base: { providers: {} },
            user: { providers: structuredClone(piAiUserProviders) },
          },
        ];
      },
      async mutate(ns, ops, expectedRevision) {
        assert.equal(ns, 'llm-pi-ai');
        assert.equal(expectedRevision, revision);
        for (const op of ops) {
          assert.equal(op.path[0], 'providers');
          const id = op.path[1];
          if (op.op === 'set') {
            piAiUserProviders[id] = structuredClone(op.value);
          } else if (op.op === 'unset') {
            delete piAiUserProviders[id];
          }
        }
        revision++;
      },
    },
    credentials: {
      async describe(ref) {
        return { configured: credentialsMap.has(ref), writable: true, source: credentialsMap.has(ref) ? 'file' : null };
      },
      async resolve(ref) {
        return credentialsMap.has(ref) ? { value: credentialsMap.get(ref), source: 'file' } : undefined;
      },
      async set(ref, value) {
        credentialsMap.set(ref, value);
      },
      async unset(ref) {
        credentialsMap.delete(ref);
      },
    },
    llm: {
      listProviders() {
        return [
          { id: 'deepseek-official', name: 'DeepSeek' },
          ...Object.entries(piAiUserProviders).map(([id, p]) => ({ id, name: p.displayName || id })),
        ];
      },
      listConfigurableProviders() {
        return [
          ...configurableCatalog,
          ...Object.entries(piAiUserProviders)
            .filter(([id]) => !configurableCatalog.some(c => c.provider === id))
            .map(([id, p]) => ({
              provider: id,
              displayName: p.displayName || id,
              settingsNs: 'llm-pi-ai',
              settingsPath: ['providers', id],
              declared: true,
            })),
        ];
      },
      async listModels(provider) {
        if (provider === 'deepseek-official') return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }];
        const profile = piAiUserProviders[provider];
        if (!profile) return [];
        if (Array.isArray(profile.models)) return profile.models.map(m => ({ id: m.id, name: m.name || m.id }));
        return [{ id: `${provider}-catalog-default`, name: `${provider} Default` }];
      },
      async discoverModels(_ns, req) {
        return [{ id: `${req.provider}-discovered`, name: `${req.provider} Discovered`, contextWindow: 128000 }];
      },
    },
    agentDefaultModel: {
      currentSelection() {
        return { ...defaultModel };
      },
      async saveSelection(next) {
        defaultModel = { ...next };
      },
    },
  };

  return {
    ctx: { get: name => services[name] },
    credentialsMap,
    getPiAiProviders: () => piAiUserProviders,
  };
}

function invokeHandler(handler, { method, url, headers = {}, body, authorized = true }) {
  return new Promise(resolve => {
    const raw = body !== undefined ? JSON.stringify(body) : '';
    const req = Readable.from(raw ? [Buffer.from(raw)] : []);
    req.method = method;
    req.url = url;
    req.headers = {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(authorized ? { 'x-auth-ok': '1' } : {}),
      ...headers,
    };

    const chunks = [];
    let statusCode = 200;
    const responseHeaders = {};
    const listeners = {};
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead(status, hdrs = {}) {
        statusCode = status;
        res.headersSent = true;
        Object.assign(responseHeaders, hdrs);
      },
      write(chunk) {
        chunks.push(Buffer.from(chunk));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(chunk));
        res.writableEnded = true;
        for (const fn of listeners.close || []) fn();
        resolve({ status: statusCode, headers: responseHeaders, text: Buffer.concat(chunks).toString('utf8') });
      },
      on(event, fn) {
        (listeners[event] ??= []).push(fn);
      },
      off(event, fn) {
        listeners[event] = (listeners[event] || []).filter(f => f !== fn);
      },
    };
    void handler(req, res);
  });
}

test('presets cover official and custom protocols cleanly with safe validators', () => {
  const ids = MODEL_PROVIDER_PRESETS.map(p => p.id);
  for (const required of ['openai', 'anthropic', 'google', 'openrouter', 'oneapi', 'ollama', 'vllm', 'custom']) {
    assert.ok(ids.includes(required), `missing preset: ${required}`);
  }
  for (const catalogPreset of MODEL_PROVIDER_PRESETS.filter(p => p.catalog)) {
    assert.equal(catalogPreset.api, '');
    assert.equal(catalogPreset.defaultBaseURL, '');
    assert.match(catalogPreset.placeholderBaseURL, /^https:\/\//);
  }
  assert.deepEqual(SUPPORTED_PROTOCOLS, ['openai-completions', 'openai-responses', 'anthropic-messages']);
  assert.equal(deriveCredentialRef('oneapi'), 'ONEAPI_API_KEY');
  assert.equal(deriveCredentialRef('ollama-local'), 'OLLAMA_LOCAL_API_KEY');
  assert.equal(normalizeHttpBaseUrl('https://api.example.com/v1///'), 'https://api.example.com/v1');
  assert.throws(() => normalizeHttpBaseUrl('ftp://example.com'), /INVALID_BASE_URL|仅支持/);
  assert.throws(() => validateApiKeyValue('   '), /INVALID_API_KEY|不能为空/);
  assert.throws(() => validateApiKeyValue('OPENAI_API_KEY=abc'), /INVALID_API_KEY|原始 API Key/);
  assert.throws(() => validateApiKeyValue('"sk-test"'), /INVALID_API_KEY|原始 API Key/);
  assert.equal(validateApiKeyValue(' sk-live-123 '), 'sk-live-123');
});

test('discoverEndpointModels supports OpenAI /v1 fallback, Anthropic headers, and keyless local services', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    if (req.url === '/models') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (req.url?.startsWith('/v1/models')) {
      if (req.headers['anthropic-version']) {
        assert.equal(req.headers['x-api-key'], 'ant-test-key');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude 4.5 Sonnet' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'qwen2.5-coder:7b', context_window: 32768 },
          { id: 'llama3.1:8b', name: 'Llama 3.1 8B' },
          { id: 'qwen2.5-coder:7b' },
        ],
      }));
      return;
    }
    if (req.url === '/relay/v1/models') {
      assert.equal(req.headers.authorization, 'Bearer relay-secret');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: { 'gpt-4o': { name: 'GPT-4o', context_length: 128000 } } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;

  const ollamaModels = await discoverEndpointModels({ baseURL: origin, api: 'openai-completions' });
  assert.deepEqual(ollamaModels, [
    { id: 'qwen2.5-coder:7b', name: 'qwen2.5-coder:7b', contextWindow: 32768 },
    { id: 'llama3.1:8b', name: 'Llama 3.1 8B' },
  ]);
  assert.equal(requests.find(r => r.url === '/models').headers.authorization, undefined);

  const anthropicModels = await discoverEndpointModels({
    baseURL: `${origin}/v1`,
    api: 'anthropic-messages',
    apiKey: 'ant-test-key',
  });
  assert.deepEqual(anthropicModels, [{ id: 'claude-sonnet-4-5', name: 'Claude 4.5 Sonnet' }]);

  const relayModels = await discoverEndpointModels({
    baseURL: `${origin}/relay/v1`,
    api: 'openai-completions',
    apiKey: 'relay-secret',
  });
  assert.deepEqual(relayModels, [{ id: 'gpt-4o', name: 'GPT-4o', contextWindow: 128000 }]);
});

test('createLlmProviderService & HTTP handler manage catalog, relay, keyless Ollama, secret redaction, and safe URL probe', async t => {
  const probedHeaders = [];
  const server = http.createServer((req, res) => {
    probedHeaders.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'discovered-1', name: 'Discovered 1' }] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const mockOrigin = `http://127.0.0.1:${server.address().port}/v1`;

  const mock = createMockContext();
  const service = createLlmProviderService(mock.ctx);
  const handler = createLlmProviderHttp({
    service,
    reject: req => (req.headers['x-auth-ok'] ? 0 : 401),
  });

  // Unauthenticated access rejected.
  const unauth = await invokeHandler(handler, { method: 'GET', url: '/api/analysis/v1/llm/state', authorized: false });
  assert.equal(unauth.status, 401);

  // Save catalog provider (openai): omits `api`, stores OPENAI_API_KEY in credentials store, never leaks raw secret.
  const openaiSecret = 'sk-openai-mock-secret-999';
  const savedCatalog = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/analysis/v1/llm/providers',
    body: { provider: 'openai', displayName: 'OpenAI', apiKey: openaiSecret },
  });
  assert.equal(savedCatalog.status, 200);
  assert.doesNotMatch(savedCatalog.text, /sk-openai-mock-secret-999/);
  assert.equal(mock.credentialsMap.get('OPENAI_API_KEY'), openaiSecret);
  assert.equal(mock.getPiAiProviders().openai.api, undefined);
  assert.equal(mock.getPiAiProviders().openai.apiKeyEnv, 'OPENAI_API_KEY');

  // Save custom OneAPI relay.
  const relaySecret = 'sk-oneapi-relay-secret-888';
  const savedRelay = await service.saveProvider({
    presetId: 'oneapi',
    provider: 'oneapi',
    displayName: 'OneAPI 中转',
    api: 'openai-completions',
    baseURL: mockOrigin,
    apiKey: relaySecret,
    models: [{ id: 'gpt-4o-mini', name: 'GPT-4o mini' }],
  });
  assert.equal(mock.credentialsMap.get('ONEAPI_API_KEY'), relaySecret);
  assert.ok(savedRelay.configuredProviders.some(p => p.provider === 'oneapi' && p.keyConfigured === true));

  // Edit relay without re-entering key preserves stored secret; discovering with unchanged URL forwards stored key.
  await service.saveProvider({
    presetId: 'oneapi',
    provider: 'oneapi',
    displayName: 'OneAPI Updated',
    api: 'openai-completions',
    baseURL: mockOrigin,
    models: [{ id: 'gpt-4o-mini' }, { id: 'claude-sonnet-4-5' }],
  });
  assert.equal(mock.credentialsMap.get('ONEAPI_API_KEY'), relaySecret);

  const sameHostProbe = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/analysis/v1/llm/discover',
    body: { provider: 'oneapi', baseURL: mockOrigin, api: 'openai-completions' },
  });
  assert.equal(sameHostProbe.status, 200);
  assert.equal(probedHeaders.at(-1).auth, `Bearer ${relaySecret}`);

  // Changing baseURL during discovery must NEVER forward stored credential to untrusted host.
  await service.discoverModels({ provider: 'oneapi', baseURL: `${mockOrigin}/other`, api: 'openai-completions' });
  assert.equal(probedHeaders.at(-1).auth, undefined);

  // Keyless Ollama preset auto-provisions placeholder credential so pi-ai OpenAI client works.
  await service.saveProvider({
    presetId: 'ollama',
    provider: 'ollama',
    displayName: 'Ollama 本地模型',
    api: 'openai-completions',
    baseURL: 'http://host.docker.internal:11434/v1',
    models: [{ id: 'qwen2.5-coder:7b' }],
  });
  assert.equal(mock.credentialsMap.get('OLLAMA_API_KEY'), 'ollama');
  assert.equal(mock.getPiAiProviders().ollama.apiKeyEnv, 'OLLAMA_API_KEY');

  // Switch default model via HTTP API.
  const defRes = await invokeHandler(handler, {
    method: 'POST',
    url: '/api/analysis/v1/llm/default-model',
    body: { provider: 'oneapi', model: 'claude-sonnet-4-5' },
  });
  assert.equal(defRes.status, 200);
  assert.deepEqual(JSON.parse(defRes.text).value.defaultModel, { provider: 'oneapi', model: 'claude-sonnet-4-5' });

  // Delete provider cleans up both settings and managed credential.
  const delRes = await invokeHandler(handler, {
    method: 'DELETE',
    url: '/api/analysis/v1/llm/providers/oneapi',
  });
  assert.equal(delRes.status, 200);
  assert.equal(mock.credentialsMap.has('ONEAPI_API_KEY'), false);
  assert.equal(mock.getPiAiProviders().oneapi, undefined);
});
