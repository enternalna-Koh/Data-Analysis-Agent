import { API_PREFIX, check, failure } from '../../analysis-contracts/index.mjs';

export const SUPPORTED_PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages'];
export const ROUTE_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const LEGAL_API_KEY_PATTERN = /^[\x21-\x7E]+$/;
const ENV_LINE_PATTERN = /^[A-Z][A-Z0-9_]*=[^=]/;
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024;
const RESERVED_PROVIDERS = new Set(['deepseek-official', 'deepseek-account']);
const BUILTIN_CATALOG_HINTS = new Set(['openai', 'anthropic', 'google', 'openrouter']);

export const MODEL_PROVIDER_PRESETS = Object.freeze([
  {
    id: 'openai',
    route: 'openai',
    catalog: true,
    displayName: 'OpenAI',
    api: '',
    defaultBaseURL: '',
    placeholderBaseURL: 'https://api.openai.com/v1',
    allowKeyless: false,
    description: '官方 GPT-4o / GPT-4.1 / o3 / o4-mini 系列，可选填反代地址',
  },
  {
    id: 'anthropic',
    route: 'anthropic',
    catalog: true,
    displayName: 'Anthropic Claude',
    api: '',
    defaultBaseURL: '',
    placeholderBaseURL: 'https://api.anthropic.com',
    allowKeyless: false,
    description: '官方 Claude Sonnet / Opus / Haiku 系列',
  },
  {
    id: 'google',
    route: 'google',
    catalog: true,
    displayName: 'Google Gemini',
    api: '',
    defaultBaseURL: '',
    placeholderBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
    allowKeyless: false,
    description: '官方 Gemini 2.5 Pro / Flash 等模型',
  },
  {
    id: 'openrouter',
    route: 'openrouter',
    catalog: true,
    displayName: 'OpenRouter',
    api: '',
    defaultBaseURL: '',
    placeholderBaseURL: 'https://openrouter.ai/api',
    allowKeyless: false,
    description: '统一接入 380+ 多厂商模型',
  },
  {
    id: 'oneapi',
    route: 'oneapi',
    catalog: false,
    displayName: 'OneAPI / NewAPI 中转',
    api: 'openai-completions',
    defaultBaseURL: '',
    placeholderBaseURL: 'https://your-relay.example.com/v1',
    allowKeyless: false,
    description: '通用中转站（OpenAI 兼容接口）',
  },
  {
    id: 'ollama',
    route: 'ollama',
    catalog: false,
    displayName: 'Ollama 本地模型',
    api: 'openai-completions',
    defaultBaseURL: 'http://host.docker.internal:11434/v1',
    placeholderBaseURL: 'http://host.docker.internal:11434/v1',
    allowKeyless: true,
    placeholderKey: 'ollama',
    description: '宿主机本地 Ollama（无需 API Key）',
  },
  {
    id: 'vllm',
    route: 'vllm',
    catalog: false,
    displayName: 'vLLM 自托管',
    api: 'openai-completions',
    defaultBaseURL: 'http://host.docker.internal:8000/v1',
    placeholderBaseURL: 'http://host.docker.internal:8000/v1',
    allowKeyless: true,
    placeholderKey: 'vllm',
    description: '局域网或本机 vLLM / SGLang / LM Studio',
  },
  {
    id: 'custom',
    route: '',
    catalog: false,
    displayName: '自定义兼容 API',
    api: 'openai-completions',
    defaultBaseURL: '',
    placeholderBaseURL: 'https://api.example.com/v1',
    allowKeyless: false,
    description: '自定义 OpenAI Chat / Responses 或 Anthropic Messages 接口',
  },
]);

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isQuoted(value) {
  const first = value[0];
  if (first !== '"' && first !== "'" && first !== '`') return false;
  return value.length > 1 && value.endsWith(first);
}

/**
 * Derive DSH credential reference name for a provider route ID.
 * Mirrors `@deepseek-ai/dsh-client-ui-settings-models` (`deriveKeyRef`).
 */
export function deriveCredentialRef(routeId) {
  check(typeof routeId === 'string' && ROUTE_ID_PATTERN.test(routeId), 'INVALID_PROVIDER_ID', '提供商标识格式无效');
  return `${routeId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}

/**
 * Validate a pasted API key before storing it in the credential store or HTTP headers.
 */
export function validateApiKeyValue(raw) {
  check(typeof raw === 'string', 'INVALID_API_KEY', 'API Key 必须是字符串');
  const trimmed = raw.trim();
  check(trimmed.length > 0, 'INVALID_API_KEY', 'API Key 不能为空白字符');
  check(!ENV_LINE_PATTERN.test(trimmed) && !isQuoted(trimmed), 'INVALID_API_KEY', '请仅粘贴原始 API Key，不要包含引号或 ENV= 前缀');
  check(LEGAL_API_KEY_PATTERN.test(trimmed), 'INVALID_API_KEY', 'API Key 包含非法或不可打印字符');
  return trimmed;
}

/**
 * Normalize and validate an HTTP(S) base URL without stripping deployment path prefixes.
 */
export function normalizeHttpBaseUrl(raw) {
  check(typeof raw === 'string' && raw.trim().length > 0, 'INVALID_BASE_URL', 'Base URL 不能为空');
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    check(false, 'INVALID_BASE_URL', 'Base URL 格式无效，需为 http:// 或 https:// 开头');
  }
  check(parsed.protocol === 'http:' || parsed.protocol === 'https:', 'INVALID_BASE_URL', 'Base URL 仅支持 http:// 或 https:// 协议');
  check(!parsed.username && !parsed.password, 'INVALID_BASE_URL', 'Base URL 中不能内嵌用户名或密码');
  return trimmed;
}

function normalizeModelsInput(rawModels, requireNonEmpty) {
  if (rawModels === undefined || rawModels === null) {
    check(!requireNonEmpty, 'MODELS_REQUIRED', '自定义提供商至少需要配置一个模型 ID');
    return undefined;
  }
  check(Array.isArray(rawModels), 'INVALID_MODELS', '模型列表必须是数组');
  if (rawModels.length === 0) {
    check(!requireNonEmpty, 'MODELS_REQUIRED', '自定义提供商至少需要配置一个模型 ID');
    return undefined;
  }
  const seen = new Set();
  const normalized = [];
  for (let index = 0; index < rawModels.length; index++) {
    const entry = rawModels[index];
    const obj = typeof entry === 'string' ? { id: entry } : entry;
    check(isPlainObject(obj), 'INVALID_MODELS', `第 ${index + 1} 个模型配置格式无效`);
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    check(id.length > 0, 'INVALID_MODELS', `第 ${index + 1} 个模型缺少模型 ID`);
    check(!seen.has(id), 'DUPLICATE_MODEL', `模型 ID “${id}”重复`);
    seen.add(id);
    const out = { id };
    if (typeof obj.name === 'string' && obj.name.trim().length > 0) out.name = obj.name.trim();
    if (obj.contextWindow !== undefined && obj.contextWindow !== null && obj.contextWindow !== '') {
      const cw = Number(obj.contextWindow);
      check(Number.isSafeInteger(cw) && cw > 0, 'INVALID_MODELS', `模型 “${id}” 的 contextWindow 必须是正整数`);
      out.contextWindow = cw;
    }
    if (obj.maxTokens !== undefined && obj.maxTokens !== null && obj.maxTokens !== '') {
      const mt = Number(obj.maxTokens);
      check(Number.isSafeInteger(mt) && mt > 0, 'INVALID_MODELS', `模型 “${id}” 的 maxTokens 必须是正整数`);
      out.maxTokens = mt;
    }
    if (Array.isArray(obj.input) && obj.input.length > 0) {
      const modalities = obj.input.filter(m => m === 'text' || m === 'image');
      if (modalities.length > 0) out.input = [...new Set(modalities)];
    }
    normalized.push(out);
  }
  return normalized;
}

async function readBoundedText(response, url) {
  const declared = Number(response.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > MAX_DISCOVERY_BYTES) {
    await response.body?.cancel?.().catch(() => {});
    check(false, 'DISCOVERY_FAILED', `${url} 返回体积超过限制`);
  }
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DISCOVERY_BYTES) {
        check(false, 'DISCOVERY_FAILED', `${url} 返回体积超过限制`);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function parseDiscoveredListing(payload) {
  let entries = [];
  if (Array.isArray(payload?.data)) {
    entries = payload.data.map(raw => ({ raw }));
  } else if (Array.isArray(payload?.models)) {
    entries = payload.models.map(raw => ({ raw }));
  } else if (isPlainObject(payload?.models)) {
    entries = Object.entries(payload.models)
      .filter(([, raw]) => isPlainObject(raw))
      .map(([key, raw]) => ({ key, raw }));
  } else {
    check(false, 'DISCOVERY_FAILED', '接口返回的模型列表格式不受支持，请手动填写模型 ID');
  }
  const seen = new Set();
  const models = [];
  for (const { key, raw } of entries) {
    if (!isPlainObject(raw)) continue;
    const rawId = typeof key === 'string' && key.trim() ? key.trim()
      : typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim()
      : typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim()
      : '';
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    const displayName = [raw.name, raw.display_name, raw.displayName, rawId]
      .find(v => typeof v === 'string' && v.trim().length > 0)?.trim() || rawId;
    const contextWindow = [raw.contextWindow, raw.context_window, raw.context_length, raw.max_input_tokens, raw.limit?.context]
      .find(v => typeof v === 'number' && Number.isInteger(v) && v > 0);
    const maxTokens = [raw.maxOutputTokens, raw.max_output_tokens, raw.maxTokens, raw.max_tokens, raw.limit?.output, raw.top_provider?.max_completion_tokens]
      .find(v => typeof v === 'number' && Number.isInteger(v) && v > 0);
    models.push({
      id: rawId,
      name: displayName,
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    });
  }
  return models;
}

/**
 * Probe an OpenAI-compatible or Anthropic Messages endpoint for advertised models.
 */
export async function discoverEndpointModels({ baseURL, api = 'openai-completions', apiKey, signal, fetchImpl = fetch }) {
  const normalizedBase = normalizeHttpBaseUrl(baseURL);
  const protocol = api || 'openai-completions';
  check(SUPPORTED_PROTOCOLS.includes(protocol), 'DISCOVERY_UNSUPPORTED', `协议 “${protocol}” 不支持自动获取模型列表`);
  const key = typeof apiKey === 'string' && apiKey.length > 0 ? validateApiKeyValue(apiKey) : undefined;

  const urls = protocol === 'anthropic-messages'
    ? [`${normalizedBase.endsWith('/v1') ? normalizedBase.slice(0, -3) : normalizedBase}/v1/models?limit=1000`]
    : normalizedBase.endsWith('/v1')
      ? [`${normalizedBase}/models`]
      : [`${normalizedBase}/models`, `${normalizedBase}/v1/models`];

  const headers = { accept: 'application/json' };
  if (protocol === 'anthropic-messages') {
    headers['anthropic-version'] = ANTHROPIC_VERSION;
    if (key) headers['x-api-key'] = key;
  } else if (key) {
    headers.authorization = `Bearer ${key}`;
  }

  let lastError;
  for (const url of urls) {
    let response;
    try {
      response = await fetchImpl(url, { method: 'GET', headers, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      continue;
    }
    if (!response.ok) {
      const authHint = response.status === 401 || response.status === 403 ? '（请检查 API Key 是否有效）' : '';
      lastError = Object.assign(new Error(`获取模型列表失败：HTTP ${response.status}${authHint}`), { code: 'DISCOVERY_FAILED', status: 502 });
      continue;
    }
    const text = await readBoundedText(response, url);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      lastError = Object.assign(new Error(`${url} 返回的不是合法 JSON`), { code: 'DISCOVERY_FAILED', status: 502 });
      continue;
    }
    return parseDiscoveredListing(body);
  }
  if (lastError?.code) throw lastError;
  throw Object.assign(new Error(`无法连接 ${urls[0]}：${lastError?.message || '网络错误'}`), { code: 'DISCOVERY_FAILED', status: 502 });
}

function safeCurrentSelection(agentDefaultModel) {
  try {
    return agentDefaultModel?.currentSelection?.() ?? null;
  } catch {
    return null;
  }
}

export function createLlmProviderService(ctx, { fetchImpl = fetch } = {}) {
  const getServices = () => ({
    llm: ctx.get?.('llm'),
    settings: ctx.get?.('settings'),
    credentials: ctx.get?.('credentials'),
    agentDefaultModel: ctx.get?.('agentDefaultModel'),
  });

  const describeCredentialSafe = async (credentials, ref) => {
    if (!credentials || !ref) return { configured: false, writable: true, source: null };
    try {
      const info = await credentials.describe(ref);
      return {
        configured: Boolean(info?.configured),
        writable: info?.writable !== false,
        source: info?.source ?? null,
      };
    } catch {
      return { configured: false, writable: false, source: null };
    }
  };

  const listModelsSafe = async (llm, provider) => {
    if (!llm) return [];
    try {
      const rows = await llm.listModels(provider);
      return Array.isArray(rows) ? rows.map(m => ({ id: m.id, name: m.name || m.id, ...(m.inputModalities ? { input: m.inputModalities } : {}) })) : [];
    } catch {
      return [];
    }
  };

  const readPiAiDescriptor = settings => {
    const descriptors = settings?.describe?.({ redactSecrets: true }) ?? [];
    return {
      piAi: descriptors.find(d => d.ns === 'llm-pi-ai') ?? null,
      deepseek: descriptors.find(d => d.ns === 'llm-deepseek') ?? null,
      descriptors,
    };
  };

  const isCatalogProvider = (llm, provider) => {
    const entries = llm?.listConfigurableProviders?.() ?? [];
    const hit = entries.find(entry => entry.settingsNs === 'llm-pi-ai' && entry.provider === provider);
    if (hit) return hit.declared === false;
    return BUILTIN_CATALOG_HINTS.has(provider);
  };

  async function getState() {
    const { llm, settings, credentials, agentDefaultModel } = getServices();
    const { piAi, deepseek } = readPiAiDescriptor(settings);
    const activeProviders = new Set((llm?.listProviders?.() ?? []).map(p => p.id));
    const configurable = llm?.listConfigurableProviders?.() ?? [];
    const configurableByProvider = new Map(configurable.map(entry => [entry.provider, entry]));

    const userProviders = isPlainObject(piAi?.user?.providers) ? piAi.user.providers : {};
    const baseProviders = isPlainObject(piAi?.base?.providers) ? piAi.base.providers : {};
    const valueProviders = isPlainObject(piAi?.value?.providers) ? piAi.value.providers : {};
    const piAiKeys = [...new Set([...Object.keys(valueProviders), ...Object.keys(userProviders)])];

    const configuredProviders = [];

    if (activeProviders.has('deepseek-official') || deepseek || configurableByProvider.has('deepseek-official')) {
      const keyRef = typeof deepseek?.value?.apiKeyEnv === 'string' && deepseek.value.apiKeyEnv ? deepseek.value.apiKeyEnv : 'DEEPSEEK_API_KEY';
      const cred = await describeCredentialSafe(credentials, keyRef);
      const models = await listModelsSafe(llm, 'deepseek-official');
      configuredProviders.push({
        provider: 'deepseek-official',
        displayName: 'DeepSeek 官方',
        settingsNs: deepseek?.ns ?? 'llm-deepseek',
        isCatalog: true,
        declared: false,
        removable: false,
        builtin: true,
        api: 'deepseek',
        baseURL: typeof deepseek?.value?.baseURL === 'string' ? deepseek.value.baseURL : '',
        apiKeyEnv: keyRef,
        keyConfigured: cred.configured,
        keyWritable: cred.writable,
        keySource: cred.source,
        active: activeProviders.has('deepseek-official'),
        catalogError: configurableByProvider.get('deepseek-official')?.error ?? null,
        models,
        customModels: null,
      });
    }

    if (activeProviders.has('deepseek-account')) {
      const models = await listModelsSafe(llm, 'deepseek-account');
      if (models.length > 0) {
        configuredProviders.push({
          provider: 'deepseek-account',
          displayName: 'DeepSeek 账号',
          settingsNs: 'llm-deepseek-account',
          isCatalog: true,
          declared: false,
          removable: false,
          builtin: true,
          api: 'deepseek-account',
          baseURL: '',
          apiKeyEnv: null,
          keyConfigured: true,
          keyWritable: false,
          keySource: 'account',
          active: true,
          catalogError: null,
          models,
          customModels: null,
        });
      }
    }

    for (const provider of piAiKeys) {
      const profile = isPlainObject(valueProviders[provider]) ? valueProviders[provider]
        : isPlainObject(userProviders[provider]) ? userProviders[provider] : {};
      const entry = configurableByProvider.get(provider);
      const catalog = entry ? entry.declared === false : BUILTIN_CATALOG_HINTS.has(provider);
      const keyRef = typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv ? profile.apiKeyEnv : deriveCredentialRef(provider);
      const cred = await describeCredentialSafe(credentials, keyRef);
      const models = await listModelsSafe(llm, provider);
      configuredProviders.push({
        provider,
        displayName: (typeof profile.displayName === 'string' && profile.displayName) || entry?.displayName || provider,
        settingsNs: 'llm-pi-ai',
        isCatalog: catalog,
        declared: !catalog,
        removable: Boolean(Object.hasOwn(userProviders, provider) && !Object.hasOwn(baseProviders, provider)),
        builtin: false,
        api: typeof profile.api === 'string' ? profile.api : '',
        baseURL: typeof profile.baseURL === 'string' ? profile.baseURL : '',
        apiKeyEnv: typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv : null,
        keyConfigured: cred.configured,
        keyWritable: cred.writable,
        keySource: cred.source,
        active: activeProviders.has(provider),
        catalogError: entry?.error ?? null,
        models,
        customModels: Array.isArray(profile.models) ? profile.models : null,
      });
    }

    const configuredIds = new Set(configuredProviders.map(p => p.provider));
    const catalogProviders = configurable
      .filter(entry => entry.settingsNs === 'llm-pi-ai' && entry.declared === false && !configuredIds.has(entry.provider))
      .map(entry => ({ provider: entry.provider, displayName: entry.displayName || entry.provider }));

    return {
      writable: Boolean(settings && settings.writable !== false && piAi),
      defaultModel: safeCurrentSelection(agentDefaultModel),
      configuredProviders,
      catalogProviders,
      presets: MODEL_PROVIDER_PRESETS,
      protocols: SUPPORTED_PROTOCOLS,
    };
  }

  async function saveProvider(input) {
    check(isPlainObject(input), 'INVALID_ARGUMENT', '参数必须是对象');
    const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
    check(ROUTE_ID_PATTERN.test(provider), 'INVALID_PROVIDER_ID', '提供商标识须由小写字母开头，仅含小写字母、数字和连字符（例如 oneapi、ollama）');
    check(!RESERVED_PROVIDERS.has(provider), 'RESERVED_PROVIDER', '内置 DeepSeek 路由请保持由 DSH 系统设置管理，如需自定义中转请新建路由标识');

    const { llm, settings, credentials } = getServices();
    check(settings && settings.writable !== false, 'SETTINGS_UNAVAILABLE', '当前 DSH 设置不可写入', {}, 503);
    const { piAi } = readPiAiDescriptor(settings);
    check(piAi, 'PI_AI_SETTINGS_MISSING', '未启用 llm-pi-ai 多模型适配器', {}, 503);

    const catalog = isCatalogProvider(llm, provider);
    const presetId = typeof input.presetId === 'string' ? input.presetId.trim() : '';
    const preset = MODEL_PROVIDER_PRESETS.find(item => item.id === presetId || (item.route && item.route === provider));

    const existingUser = isPlainObject(piAi.user?.providers?.[provider]) ? piAi.user.providers[provider] : undefined;
    const existingValue = isPlainObject(piAi.value?.providers?.[provider]) ? piAi.value.providers[provider] : undefined;
    const existing = existingUser ?? existingValue;

    const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
    const rawBaseURL = typeof input.baseURL === 'string' ? input.baseURL.trim() : '';
    const baseURL = rawBaseURL ? normalizeHttpBaseUrl(rawBaseURL) : undefined;
    if (!catalog) check(baseURL, 'INVALID_BASE_URL', '自定义兼容提供商必须填写有效 Base URL');

    const rawApi = typeof input.api === 'string' ? input.api.trim() : '';
    const api = rawApi || undefined;
    if (api) check(SUPPORTED_PROTOCOLS.includes(api), 'INVALID_PROTOCOL', `不支持的协议 “${api}”`);
    if (!catalog) check(api, 'INVALID_PROTOCOL', '自定义兼容提供商必须选择接口协议');

    const models = normalizeModelsInput(input.models, !catalog);

    const existingKeyRef = typeof existing?.apiKeyEnv === 'string' && existing.apiKeyEnv ? existing.apiKeyEnv : undefined;
    const keyRef = existingKeyRef || deriveCredentialRef(provider);
    const clearApiKey = input.clearApiKey === true;
    const hasIncomingKey = typeof input.apiKey === 'string' && input.apiKey.length > 0;
    let apiKeyToStore = hasIncomingKey ? validateApiKeyValue(input.apiKey) : undefined;
    const existingCred = await describeCredentialSafe(credentials, keyRef);

    if (!apiKeyToStore && !clearApiKey && !existingCred.configured && !catalog && preset?.allowKeyless) {
      apiKeyToStore = preset.placeholderKey || 'local-no-key';
    }
    if (apiKeyToStore && !(existingCred.configured && !existingCred.writable && !hasIncomingKey)) {
      check(credentials, 'CREDENTIALS_UNAVAILABLE', '凭据存储服务不可用，无法保存 API Key', {}, 503);
      check(existingCred.writable, 'CREDENTIAL_READ_ONLY', `凭据 ${keyRef} 由只读环境变量提供，无法通过界面修改`, {}, 409);
    }
    if (clearApiKey && existingKeyRef) {
      const targetInfo = await describeCredentialSafe(credentials, existingKeyRef);
      if (targetInfo.configured && targetInfo.writable === false) {
        check(false, 'CREDENTIAL_READ_ONLY', `凭据 ${existingKeyRef} 由只读环境变量提供，无法清除`, {}, 409);
      }
    }

    const nextProfile = isPlainObject(existingUser) ? { ...existingUser } : {};
    if (displayName) nextProfile.displayName = displayName;
    else delete nextProfile.displayName;

    if (baseURL) nextProfile.baseURL = baseURL;
    else delete nextProfile.baseURL;

    if (api) nextProfile.api = api;
    else if (catalog) delete nextProfile.api;

    if (models) nextProfile.models = models;
    else if (catalog) delete nextProfile.models;

    if (clearApiKey) {
      delete nextProfile.apiKeyEnv;
    } else if (apiKeyToStore || existingKeyRef) {
      nextProfile.apiKeyEnv = keyRef;
    }

    await settings.mutate(
      'llm-pi-ai',
      [{ op: 'set', path: ['providers', provider], value: nextProfile }],
      piAi.revision
    );

    if (clearApiKey && existingKeyRef && existingKeyRef === deriveCredentialRef(provider)) {
      await credentials?.unset?.(existingKeyRef);
    } else if (apiKeyToStore) {
      await credentials.set(keyRef, apiKeyToStore);
    }

    return await getState();
  }

  async function removeProvider(provider) {
    check(typeof provider === 'string' && ROUTE_ID_PATTERN.test(provider.trim()), 'INVALID_PROVIDER_ID', '提供商标识无效');
    const id = provider.trim();
    check(!RESERVED_PROVIDERS.has(id), 'RESERVED_PROVIDER', '内置 DeepSeek 路由不可删除');

    const { settings, credentials } = getServices();
    check(settings && settings.writable !== false, 'SETTINGS_UNAVAILABLE', '当前 DSH 设置不可修改', {}, 503);
    const { piAi } = readPiAiDescriptor(settings);
    check(piAi, 'PI_AI_SETTINGS_MISSING', '未启用 llm-pi-ai 多模型适配器', {}, 503);

    const userProfile = isPlainObject(piAi.user?.providers?.[id]) ? piAi.user.providers[id] : undefined;
    check(userProfile, 'PROVIDER_NOT_FOUND', `找不到可删除的用户提供商 “${id}”`, {}, 404);
    check(!isPlainObject(piAi.base?.providers?.[id]), 'PROVIDER_PROTECTED', `基础配置提供商 “${id}” 不可删除`, {}, 409);

    const managedRef = deriveCredentialRef(id);
    if (userProfile.apiKeyEnv === managedRef && credentials) {
      const credInfo = await describeCredentialSafe(credentials, managedRef);
      if (credInfo.configured && credInfo.writable) {
        await credentials.unset(managedRef);
      }
    }

    await settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', id] }], piAi.revision);
    return await getState();
  }

  async function discoverModels(input, signal) {
    check(isPlainObject(input), 'INVALID_ARGUMENT', '参数必须是对象');
    const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
    const { llm, settings, credentials } = getServices();
    const isCatalog = provider ? isCatalogProvider(llm, provider) : false;
    const preset = MODEL_PROVIDER_PRESETS.find(item => item.route === provider || item.id === provider);
    const rawBase = typeof input.baseURL === 'string' ? input.baseURL.trim() : '';
    const requestedBase = rawBase ? normalizeHttpBaseUrl(rawBase) : '';
    const defaultCatalogBase = preset?.placeholderBaseURL ? normalizeHttpBaseUrl(preset.placeholderBaseURL) : '';

    if (isCatalog && (!requestedBase || requestedBase === defaultCatalogBase) && llm?.discoverModels) {
      const models = await llm.discoverModels('llm-pi-ai', { provider }, signal);
      return {
        source: 'catalog',
        models: models.map(m => ({
          id: m.id,
          name: m.name || m.id,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
        })),
      };
    }

    const { piAi } = readPiAiDescriptor(settings);
    const storedProfile = provider && isPlainObject(piAi?.value?.providers?.[provider]) ? piAi.value.providers[provider] : undefined;
    const targetBase = requestedBase || (typeof storedProfile?.baseURL === 'string' && storedProfile.baseURL ? normalizeHttpBaseUrl(storedProfile.baseURL) : '');
    check(targetBase, 'INVALID_BASE_URL', '获取模型列表需要填写有效的 Base URL');

    let apiKey = typeof input.apiKey === 'string' && input.apiKey.length > 0 ? validateApiKeyValue(input.apiKey) : undefined;
    if (!apiKey && storedProfile?.apiKeyEnv && storedProfile?.baseURL && credentials) {
      // Never forward a stored credential to a modified host or URL.
      if (normalizeHttpBaseUrl(storedProfile.baseURL) === targetBase) {
        const resolved = await credentials.resolve(storedProfile.apiKeyEnv).catch(() => undefined);
        if (resolved?.value) apiKey = resolved.value;
      }
    }

    const api = (typeof input.api === 'string' && input.api.trim()) || storedProfile?.api || 'openai-completions';
    const models = await discoverEndpointModels({ baseURL: targetBase, api, apiKey, signal, fetchImpl });
    return { source: 'endpoint', models };
  }

  async function setDefaultModel(input) {
    check(isPlainObject(input), 'INVALID_ARGUMENT', '参数必须是对象');
    const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    check(provider.length > 0 && model.length > 0, 'INVALID_MODEL_SELECTION', '需要指定默认提供商与模型 ID');
    const { agentDefaultModel } = getServices();
    check(agentDefaultModel?.saveSelection, 'DEFAULT_MODEL_UNAVAILABLE', '当前 DSH 环境不支持修改默认模型', {}, 503);
    await agentDefaultModel.saveSelection({ provider, model });
    return await getState();
  }

  return {
    getState,
    saveProvider,
    removeProvider,
    discoverModels,
    setDefaultModel,
  };
}

export function createLlmProviderHttp({ service, reject }) {
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const readJson = async req => {
    check(req.headers['content-type']?.includes('application/json'), 'INVALID_CONTENT_TYPE', '请求必须为 JSON', {}, 415);
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      check(size <= 512 * 1024, 'REQUEST_TOO_LARGE', '请求超过 512 KB', {}, 413);
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };

  return async function handleLlmHttp(req, res) {
    const rejected = reject(req);
    if (rejected) {
      json(res, rejected, { ok: false, error: { code: 'UNAUTHORIZED', message: '请通过当前网站入口访问' } });
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    const prefix = `${API_PREFIX}/llm`;
    const sub = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : '';
    try {
      if (sub === '/state' && req.method === 'GET') {
        json(res, 200, { ok: true, value: await service.getState() });
        return;
      }
      if (sub === '/providers' && req.method === 'POST') {
        const body = await readJson(req);
        json(res, 200, { ok: true, value: await service.saveProvider(body) });
        return;
      }
      const delMatch = sub.match(/^\/providers\/([^/]+)$/);
      if (delMatch && req.method === 'DELETE') {
        json(res, 200, { ok: true, value: await service.removeProvider(decodeURIComponent(delMatch[1])) });
        return;
      }
      if (sub === '/discover' && req.method === 'POST') {
        const body = await readJson(req);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        const onClose = () => {
          if (!res.writableEnded) controller.abort();
        };
        res.on('close', onClose);
        try {
          json(res, 200, { ok: true, value: await service.discoverModels(body, controller.signal) });
        } finally {
          clearTimeout(timer);
          res.off?.('close', onClose);
        }
        return;
      }
      if (sub === '/default-model' && req.method === 'POST') {
        const body = await readJson(req);
        json(res, 200, { ok: true, value: await service.setDefaultModel(body) });
        return;
      }
      json(res, 404, failure({ code: 'NOT_FOUND', message: '模型管理接口不存在' }));
    } catch (error) {
      if (!res.headersSent) {
        const status = error.status ?? (error.code === 'SETTINGS_CONFLICT' ? 409 : error instanceof SyntaxError ? 400 : 400);
        json(res, status, failure(error));
      } else {
        res.end();
      }
    }
  };
}
