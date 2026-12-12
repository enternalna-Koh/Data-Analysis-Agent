import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { BrieferError, check } from '../contracts/index.mjs';
import {
  discoverEndpointModels,
  normalizeHttpBaseUrl,
  validateApiKeyValue,
} from '../../graphic-analysis/dsh-adapter/llm-providers.mjs';

export const NOTEBOOK_AI_KINDS = new Set(['edit-sql', 'fix-sql', 'edit-python', 'fix-python']);
const MAX_SOURCE_CHARS = 120000;
const MAX_INSTRUCTIONS_CHARS = 16000;
const MAX_ERROR_CHARS = 24000;
const MAX_PROMPT_DATAFRAMES = 40;
const MAX_COLUMNS_PER_FRAME = 60;

const DEFAULT_CONFIG = Object.freeze({
  mode: 'dsh',
  dshProvider: '',
  dshModel: '',
  baseURL: '',
  apiKey: '',
  model: '',
  temperature: 0.1,
});

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Strip outer Markdown code fences emitted by LLMs, including partial opening
 * fences during streaming before the closing fence arrives.
 */
export function stripCodeFences(raw) {
  const input = String(raw ?? '').replaceAll('\r\n', '\n');
  const trimmedStart = input.trimStart();
  if (!trimmedStart.startsWith('```')) return input.trim();
  const newlineIndex = trimmedStart.indexOf('\n');
  if (newlineIndex === -1) return '';
  let body = trimmedStart.slice(newlineIndex + 1);
  const trimmedEnd = body.trimEnd();
  if (trimmedEnd.endsWith('```')) {
    const lastFence = trimmedEnd.lastIndexOf('\n```');
    if (lastFence !== -1) {
      body = trimmedEnd.slice(0, lastFence);
    } else if (trimmedEnd === '```') {
      body = '';
    }
  }
  return body.replace(/^\n+/, '').replace(/\n+$/, '');
}

function formatErrorContext(rawError) {
  if (rawError === undefined || rawError === null) return '';
  if (typeof rawError === 'string') return rawError.trim().slice(0, MAX_ERROR_CHARS);
  if (isPlainObject(rawError)) {
    const parts = [];
    if (typeof rawError.ename === 'string' || typeof rawError.evalue === 'string') {
      parts.push(`${rawError.ename || 'Error'}: ${rawError.evalue || ''}`.trim());
    }
    if (typeof rawError.message === 'string' && rawError.message.trim()) {
      parts.push(rawError.message.trim());
    }
    if (Array.isArray(rawError.traceback) && rawError.traceback.length > 0) {
      parts.push(rawError.traceback.slice(0, 6).join('\n'));
    }
    const combined = parts.join('\n').trim();
    if (combined) return combined.slice(0, MAX_ERROR_CHARS);
    return '';
  }
  return JSON.stringify(rawError).slice(0, MAX_ERROR_CHARS);
}

function formatDataFramesSummary(dataframes) {
  if (!Array.isArray(dataframes) || dataframes.length === 0) return '';
  const lines = [];
  for (const frame of dataframes.slice(0, MAX_PROMPT_DATAFRAMES)) {
    const name = typeof frame?.name === 'string' ? frame.name.trim() : '';
    if (!name) continue;
    const cols = Array.isArray(frame.columns)
      ? frame.columns.slice(0, MAX_COLUMNS_PER_FRAME).map(col => `${col.name ?? col.key ?? ''}${col.type ? ` (${col.type})` : ''}`).filter(Boolean)
      : [];
    lines.push(cols.length ? `- ${name}: ${cols.join(', ')}` : `- ${name}`);
  }
  return lines.join('\n');
}

/**
 * Build system + user prompts for SQL and Python edit/fix tasks.
 */
export function buildNotebookAIPrompt(request) {
  check(isPlainObject(request), 'INVALID_ARGUMENT', 'AI 编辑请求格式无效');
  const kind = request.kind;
  check(NOTEBOOK_AI_KINDS.has(kind), 'INVALID_TASK_KIND', `不支持的笔记本 AI 任务类型：${String(kind)}`);

  const source = typeof request.source === 'string' ? request.source : '';
  check(source.length <= MAX_SOURCE_CHARS, 'SOURCE_TOO_LARGE', `代码超过 ${MAX_SOURCE_CHARS} 字符上限`);

  const isSql = kind === 'edit-sql' || kind === 'fix-sql';
  const isFix = kind === 'fix-sql' || kind === 'fix-python';
  const dialect = typeof request.dialect === 'string' && request.dialect.trim() ? request.dialect.trim() : 'SQL';
  const dataSourceName = typeof request.dataSourceName === 'string' && request.dataSourceName.trim() ? request.dataSourceName.trim() : '';

  const instructions = typeof request.instructions === 'string' ? request.instructions.trim() : '';
  if (!isFix) {
    check(instructions.length > 0 && instructions.length <= MAX_INSTRUCTIONS_CHARS, 'INVALID_INSTRUCTIONS', '请输入有效的 AI 修改指令');
  }
  const errorText = isFix ? formatErrorContext(request.error) : '';
  if (isFix) {
    check(errorText.length > 0, 'MISSING_ERROR_CONTEXT', '缺少错误信息，无法执行 AI 修复');
  }

  const languageLabel = isSql ? `${dialect} SQL` : 'Python (Jupyter / pandas)';
  const system = [
    `You are an expert data analysis engineer editing a ${languageLabel} cell inside an interactive notebook.`,
    `Return ONLY the complete updated ${isSql ? 'SQL query' : 'Python code'} so it can directly replace the cell content.`,
    'Do NOT include Markdown code fences (```), prose explanations, headings, or diff markers.',
    isSql
      ? 'Preserve valid {{variable}} template interpolations when relevant, and keep syntax strictly compatible with the target dialect.'
      : 'Use existing DataFrame variables already available in the notebook kernel cleanly, and avoid unrelated changes.',
  ].join('\n');

  const sections = [];
  if (isSql) {
    sections.push(`Target dialect: ${dialect}${dataSourceName ? ` (data source: ${dataSourceName})` : ''}`);
  } else {
    const dfSummary = formatDataFramesSummary(request.dataframes);
    if (dfSummary) sections.push(`Available DataFrames in kernel:\n${dfSummary}`);
  }
  if (typeof request.schemaSummary === 'string' && request.schemaSummary.trim()) {
    sections.push(`Relevant schema metadata:\n${request.schemaSummary.trim().slice(0, 12000)}`);
  }
  sections.push(`Current code:\n${source || '(empty cell)'}`);
  if (isFix) {
    sections.push(`Execution error to fix:\n${errorText}`);
  } else {
    sections.push(`Edit instructions:\n${instructions}`);
  }

  return { system, user: sections.join('\n\n') };
}

/**
 * Parse one SSE `data:` line from an OpenAI-compatible chat completions stream.
 */
export function parseOpenAISseChunk(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('data:')) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload) return null;
  if (payload === '[DONE]') return { done: true, delta: '' };
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (parsed?.error?.message) {
    throw new BrieferError('AI_PROVIDER_ERROR', String(parsed.error.message), {}, 502);
  }
  const choice = parsed?.choices?.[0];
  if (!choice) return { done: false, delta: '' };
  const deltaContent = choice.delta?.content;
  if (typeof deltaContent === 'string') return { done: false, delta: deltaContent };
  if (Array.isArray(deltaContent)) {
    const joined = deltaContent.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
    return { done: false, delta: joined };
  }
  if (typeof choice.text === 'string') return { done: false, delta: choice.text };
  return { done: false, delta: '' };
}

/**
 * Stream an OpenAI-compatible `/chat/completions` request, gracefully falling
 * back when an endpoint answers with non-streaming JSON.
 */
export async function streamOpenAICompatible({
  baseURL,
  apiKey,
  model,
  system,
  user,
  temperature = 0.1,
  maxTokens,
  signal,
  onText,
  fetchImpl = fetch,
}) {
  const cleanBase = normalizeHttpBaseUrl(baseURL);
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  check(cleanModel.length > 0, 'INVALID_MODEL', '请指定要调用的模型 ID');
  const key = typeof apiKey === 'string' && apiKey.length > 0 ? validateApiKeyValue(apiKey) : undefined;

  const url = `${cleanBase}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (key) headers.Authorization = `Bearer ${key}`;

  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: cleanModel,
      stream: true,
      temperature,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    let msg = `模型接口返回 HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error?.message) msg = String(parsed.error.message);
      else if (parsed?.message) msg = String(parsed.message);
    } catch {
      if (errText.trim()) msg = `${msg}: ${errText.trim().slice(0, 300)}`;
    }
    throw new BrieferError('AI_REQUEST_FAILED', msg, { status: response.status }, 502);
  }

  const contentType = response.headers?.get?.('content-type') || '';
  if (contentType.includes('application/json') || !response.body) {
    const body = await response.json();
    if (body?.error?.message) throw new BrieferError('AI_PROVIDER_ERROR', String(body.error.message), {}, 502);
    const content = body?.choices?.[0]?.message?.content ?? body?.choices?.[0]?.text ?? '';
    const cleaned = stripCodeFences(content);
    check(cleaned.length > 0, 'EMPTY_AI_RESPONSE', '模型返回了空内容', {}, 502);
    onText?.(cleaned);
    return cleaned;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let raw = '';
  let nonSseBuffer = '';
  let sawSse = false;
  let lastEmitted = '';

  const emitCleaned = () => {
    const cleaned = stripCodeFences(raw);
    if (cleaned && cleaned !== lastEmitted) {
      lastEmitted = cleaned;
      onText?.(cleaned);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const decoded = decoder.decode(value, { stream: true });
      buffer += decoded;
      nonSseBuffer += decoded;
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const event = parseOpenAISseChunk(line);
        if (!event) continue;
        sawSse = true;
        if (event.delta) {
          raw += event.delta;
          emitCleaned();
        }
        if (event.done) {
          await reader.cancel().catch(() => {});
          const finalText = stripCodeFences(raw);
          check(finalText.length > 0, 'EMPTY_AI_RESPONSE', '模型未生成有效代码', {}, 502);
          if (finalText !== lastEmitted) onText?.(finalText);
          return finalText;
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const tailEvent = parseOpenAISseChunk(buffer);
      if (tailEvent) {
        sawSse = true;
        if (tailEvent.delta) raw += tailEvent.delta;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  if (!sawSse && nonSseBuffer.trim().startsWith('{')) {
    let body;
    try {
      body = JSON.parse(nonSseBuffer);
    } catch {
      body = null;
    }
    if (body?.error?.message) throw new BrieferError('AI_PROVIDER_ERROR', String(body.error.message), {}, 502);
    const content = body?.choices?.[0]?.message?.content ?? body?.choices?.[0]?.text ?? '';
    const cleaned = stripCodeFences(content);
    check(cleaned.length > 0, 'EMPTY_AI_RESPONSE', '模型返回了空内容', {}, 502);
    onText?.(cleaned);
    return cleaned;
  }

  const finalText = stripCodeFences(raw);
  check(finalText.length > 0, 'EMPTY_AI_RESPONSE', '模型未生成有效代码', {}, 502);
  if (finalText !== lastEmitted) onText?.(finalText);
  return finalText;
}

export class NotebookAIService {
  constructor({ configPath, llmHost, fetchImpl = fetch } = {}) {
    this.configPath = configPath;
    this.llmHost = llmHost;
    this.fetchImpl = fetchImpl;
    this.config = { ...DEFAULT_CONFIG };
    this.persisting = Promise.resolve();
  }

  async initialize() {
    if (!this.configPath) return;
    try {
      const raw = JSON.parse(await readFile(this.configPath, 'utf8'));
      if (isPlainObject(raw)) {
        this.config = {
          mode: raw.mode === 'custom-openai' ? 'custom-openai' : 'dsh',
          dshProvider: typeof raw.dshProvider === 'string' ? raw.dshProvider : '',
          dshModel: typeof raw.dshModel === 'string' ? raw.dshModel : '',
          baseURL: typeof raw.baseURL === 'string' ? raw.baseURL : '',
          apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
          model: typeof raw.model === 'string' ? raw.model : '',
          temperature: typeof raw.temperature === 'number' && Number.isFinite(raw.temperature) ? raw.temperature : 0.1,
        };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async persist() {
    if (!this.configPath) return;
    const payload = JSON.stringify(this.config, null, 2);
    const next = this.persisting.catch(() => {}).then(async () => {
      await mkdir(dirname(this.configPath), { recursive: true });
      const temp = `${this.configPath}.${randomUUID()}.tmp`;
      await writeFile(temp, payload, { mode: 0o600 });
      await chmod(temp, 0o600).catch(() => {});
      await rename(temp, this.configPath);
    });
    this.persisting = next;
    await next;
  }

  async isDshProviderUsable(providerId) {
    const credentials = this.llmHost?.getCredentials?.();
    const settings = this.llmHost?.getSettings?.();
    if (!credentials) return true;
    const descriptors = settings?.describe?.({ redactSecrets: true }) ?? [];
    if (providerId === 'deepseek-official') {
      const ds = descriptors.find(d => d.ns === 'llm-deepseek');
      const ref = typeof ds?.value?.apiKeyEnv === 'string' && ds.value.apiKeyEnv ? ds.value.apiKeyEnv : 'DEEPSEEK_API_KEY';
      const info = await credentials.describe(ref).catch(() => null);
      return Boolean(info?.configured);
    }
    if (providerId === 'deepseek-account') return true;
    const piAi = descriptors.find(d => d.ns === 'llm-pi-ai');
    const profile = piAi?.value?.providers?.[providerId];
    if (profile && typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv) {
      const info = await credentials.describe(profile.apiKeyEnv).catch(() => null);
      return Boolean(info?.configured);
    }
    return true;
  }

  async resolveDshRoute(override = {}) {
    const llm = this.llmHost?.getLlm?.();
    if (!llm) return null;
    const activeProviders = llm.listProviders?.() ?? [];
    if (!activeProviders.length) return null;
    const byId = new Map(activeProviders.map(p => [p.id, p]));

    const wantedProvider = (typeof override.dshProvider === 'string' ? override.dshProvider : this.config.dshProvider).trim();
    const wantedModel = (typeof override.dshModel === 'string' ? override.dshModel : this.config.dshModel).trim();

    if (wantedProvider) {
      const info = byId.get(wantedProvider);
      if (!info) return null;
      if (!(await this.isDshProviderUsable(wantedProvider))) return null;
      const models = await llm.listModels?.(wantedProvider).catch(() => []) ?? [];
      const model = wantedModel || models[0]?.id || '';
      if (!model) return null;
      return { provider: wantedProvider, providerName: info.name || wantedProvider, model };
    }

    let defaultSelection = null;
    try {
      defaultSelection = this.llmHost?.getDefaultModel?.()?.currentSelection?.() ?? null;
    } catch {
      defaultSelection = null;
    }

    if (defaultSelection?.provider && byId.has(defaultSelection.provider) && await this.isDshProviderUsable(defaultSelection.provider)) {
      const models = await llm.listModels?.(defaultSelection.provider).catch(() => []) ?? [];
      const model = wantedModel || defaultSelection.model || models[0]?.id || '';
      if (model) {
        return {
          provider: defaultSelection.provider,
          providerName: byId.get(defaultSelection.provider)?.name || defaultSelection.provider,
          model,
        };
      }
    }

    const ordered = [
      ...activeProviders.filter(p => !['deepseek-official', 'deepseek-account'].includes(p.id)),
      ...activeProviders.filter(p => p.id === 'deepseek-account'),
      ...activeProviders.filter(p => p.id === 'deepseek-official'),
    ];
    for (const candidate of ordered) {
      if (!(await this.isDshProviderUsable(candidate.id))) continue;
      const models = await llm.listModels?.(candidate.id).catch(() => []) ?? [];
      const model = wantedModel || models[0]?.id || '';
      if (model) {
        return { provider: candidate.id, providerName: candidate.name || candidate.id, model };
      }
    }
    return null;
  }

  async publicConfig() {
    const dshRoute = this.config.mode === 'dsh' ? await this.resolveDshRoute().catch(() => null) : null;
    const customReady = this.config.mode === 'custom-openai' && Boolean(this.config.baseURL && this.config.model);
    const available = this.config.mode === 'custom-openai' ? customReady : Boolean(dshRoute);
    const label = this.config.mode === 'custom-openai'
      ? (customReady ? `自定义 API · ${this.config.model}` : '自定义 API（未完成配置）')
      : (dshRoute ? `${dshRoute.providerName} · ${dshRoute.model}` : 'DSH 模型（尚未配置可用凭据）');

    return {
      available,
      mode: this.config.mode,
      dshProvider: this.config.dshProvider,
      dshModel: this.config.dshModel,
      resolvedProvider: dshRoute?.provider ?? null,
      resolvedProviderName: dshRoute?.providerName ?? null,
      resolvedModel: dshRoute?.model ?? null,
      baseURL: this.config.baseURL,
      model: this.config.model,
      hasApiKey: Boolean(this.config.apiKey),
      temperature: this.config.temperature,
      label,
    };
  }

  async updateConfig(patch) {
    check(isPlainObject(patch), 'INVALID_ARGUMENT', '配置参数必须是对象');
    const mode = patch.mode === 'custom-openai' ? 'custom-openai' : 'dsh';
    const dshProvider = typeof patch.dshProvider === 'string' ? patch.dshProvider.trim() : '';
    const dshModel = typeof patch.dshModel === 'string' ? patch.dshModel.trim() : '';
    const rawTemp = patch.temperature ?? this.config.temperature ?? 0.1;
    const temperature = Number(rawTemp);
    check(Number.isFinite(temperature) && temperature >= 0 && temperature <= 2, 'INVALID_TEMPERATURE', 'temperature 须在 0 到 2 之间');

    let nextBaseURL = typeof patch.baseURL === 'string' && patch.baseURL.trim()
      ? normalizeHttpBaseUrl(patch.baseURL)
      : '';
    let nextModel = typeof patch.model === 'string' ? patch.model.trim() : '';

    if (mode === 'custom-openai') {
      check(nextBaseURL, 'INVALID_BASE_URL', '自定义 OpenAI 兼容模式必须填写 Base URL');
      check(nextModel, 'INVALID_MODEL', '自定义 OpenAI 兼容模式必须填写模型 ID');
    } else if (!nextBaseURL && this.config.baseURL) {
      nextBaseURL = this.config.baseURL;
      if (!nextModel) nextModel = this.config.model;
    }

    const prevBaseURL = this.config.baseURL ? normalizeHttpBaseUrl(this.config.baseURL) : '';
    let nextApiKey = '';
    if (patch.clearApiKey === true) {
      nextApiKey = '';
    } else if (typeof patch.apiKey === 'string' && patch.apiKey.length > 0) {
      nextApiKey = validateApiKeyValue(patch.apiKey);
    } else if (!nextBaseURL || !prevBaseURL || nextBaseURL === prevBaseURL) {
      // Only carry over an existing stored key when the destination URL is unchanged.
      nextApiKey = this.config.apiKey;
    }

    this.config = {
      mode,
      dshProvider,
      dshModel,
      baseURL: nextBaseURL,
      apiKey: nextApiKey,
      model: nextModel,
      temperature,
    };
    await this.persist();
    return await this.publicConfig();
  }

  resolveApiKeyForEndpoint(targetBase, rawApiKey) {
    if (typeof rawApiKey === 'string' && rawApiKey.length > 0) {
      return validateApiKeyValue(rawApiKey);
    }
    if (this.config.apiKey && this.config.baseURL && normalizeHttpBaseUrl(this.config.baseURL) === targetBase) {
      return this.config.apiKey;
    }
    return undefined;
  }

  async discoverModels(input = {}, signal) {
    check(isPlainObject(input), 'INVALID_ARGUMENT', '参数必须是对象');
    const rawBase = typeof input.baseURL === 'string' && input.baseURL.trim() ? input.baseURL : this.config.baseURL;
    const targetBase = normalizeHttpBaseUrl(rawBase);
    const apiKey = this.resolveApiKeyForEndpoint(targetBase, input.apiKey);
    return await discoverEndpointModels({
      baseURL: targetBase,
      api: 'openai-completions',
      apiKey,
      signal,
      fetchImpl: this.fetchImpl,
    });
  }

  async streamViaDsh(route, { system, user, temperature, maxTokens }, onSuggestion, signal) {
    const llm = this.llmHost?.getLlm?.();
    check(llm && route, 'AI_NOT_CONFIGURED', '尚未配置可用的 AI 模型，请先在「模型」设置中配置 API。', {}, 400);
    let raw = '';
    let lastEmitted = '';
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature,
      ...(maxTokens ? { maxTokens } : {}),
      signal,
    })) {
      if (chunk.type === 'text-delta' && chunk.text) {
        raw += chunk.text;
        const cleaned = stripCodeFences(raw);
        if (cleaned && cleaned !== lastEmitted) {
          lastEmitted = cleaned;
          onSuggestion?.(cleaned);
        }
      } else if (chunk.type === 'finish') {
        if (chunk.reason?.kind === 'aborted') {
          throw new DOMException('AI request aborted', 'AbortError');
        }
        if (chunk.reason?.kind === 'error') {
          throw new BrieferError('AI_REQUEST_FAILED', chunk.reason.failure?.message || '模型调用失败', {}, 502);
        }
      }
    }
    const finalText = stripCodeFences(raw);
    check(finalText.length > 0, 'EMPTY_AI_RESPONSE', '模型未返回有效文本', {}, 502);
    if (finalText !== lastEmitted) onSuggestion?.(finalText);
    return finalText;
  }

  async testConnection(draft = {}, signal) {
    check(isPlainObject(draft), 'INVALID_ARGUMENT', '参数必须是对象');
    const mode = draft.mode === 'custom-openai' ? 'custom-openai' : draft.mode === 'dsh' ? 'dsh' : this.config.mode;
    const started = Date.now();

    if (mode === 'custom-openai') {
      const targetBase = normalizeHttpBaseUrl(draft.baseURL || this.config.baseURL);
      const model = (typeof draft.model === 'string' ? draft.model : this.config.model).trim();
      const apiKey = this.resolveApiKeyForEndpoint(targetBase, draft.apiKey);
      const reply = await streamOpenAICompatible({
        baseURL: targetBase,
        apiKey,
        model,
        system: 'You are a health check responder.',
        user: 'Reply with OK',
        temperature: 0,
        maxTokens: 24,
        signal,
        fetchImpl: this.fetchImpl,
      });
      return {
        ok: true,
        mode: 'custom-openai',
        provider: targetBase,
        model,
        latencyMs: Date.now() - started,
        sample: reply.slice(0, 80),
      };
    }

    const route = await this.resolveDshRoute({
      dshProvider: draft.dshProvider,
      dshModel: draft.dshModel,
    });
    check(route, 'AI_NOT_CONFIGURED', '当前所选 DSH 模型尚未配置可用凭据', {}, 400);
    const reply = await this.streamViaDsh(
      route,
      { system: 'You are a health check responder.', user: 'Reply with OK', temperature: 0, maxTokens: 24 },
      null,
      signal
    );
    return {
      ok: true,
      mode: 'dsh',
      provider: route.provider,
      model: route.model,
      latencyMs: Date.now() - started,
      sample: reply.slice(0, 80),
    };
  }

  async streamEdit(request, onSuggestion, signal) {
    const prompt = buildNotebookAIPrompt(request);
    if (this.config.mode === 'custom-openai') {
      check(this.config.baseURL && this.config.model, 'AI_NOT_CONFIGURED', '自定义笔记本 AI 尚未填写 Base URL 和模型 ID', {}, 400);
      return await streamOpenAICompatible({
        baseURL: this.config.baseURL,
        apiKey: this.config.apiKey || undefined,
        model: this.config.model,
        system: prompt.system,
        user: prompt.user,
        temperature: this.config.temperature,
        signal,
        onText: onSuggestion,
        fetchImpl: this.fetchImpl,
      });
    }
    const route = await this.resolveDshRoute();
    check(route, 'AI_NOT_CONFIGURED', '尚未配置可用的 AI 模型，请先在「模型」或「AI 模型设置」中配置 API。', {}, 400);
    return await this.streamViaDsh(
      route,
      { system: prompt.system, user: prompt.user, temperature: this.config.temperature },
      onSuggestion,
      signal
    );
  }
}
