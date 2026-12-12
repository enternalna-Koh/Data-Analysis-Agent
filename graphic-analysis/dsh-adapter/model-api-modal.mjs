export function createModelApiModal(React) {
  const { createElement: h, useEffect, useState, useRef } = React;

  async function apiJson(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      signal: options.signal ?? AbortSignal.timeout(30000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok) {
      throw new Error(payload?.error?.message || `请求失败 (HTTP ${response.status})`);
    }
    return payload.value;
  }

  function formatModelsText(models) {
    if (!Array.isArray(models) || models.length === 0) return '';
    return models
      .map(m => (m.name && m.name !== m.id ? `${m.id} | ${m.name}` : m.id))
      .join('\n');
  }

  function parseModelsText(text) {
    return String(text || '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        const pipe = line.indexOf('|');
        if (pipe === -1) return { id: line };
        const id = line.slice(0, pipe).trim();
        const name = line.slice(pipe + 1).trim();
        return name ? { id, name } : { id };
      })
      .filter(entry => entry.id.length > 0);
  }

  function protocolText(api) {
    if (api === 'openai-completions') return 'OpenAI Chat Completions';
    if (api === 'openai-responses') return 'OpenAI Responses';
    if (api === 'anthropic-messages') return 'Anthropic Messages';
    if (api === 'deepseek') return 'DeepSeek Native';
    return api || '默认协议';
  }

  function createEmptyDraft(preset) {
    return {
      isEdit: false,
      presetId: preset?.id || 'custom',
      isCatalog: Boolean(preset?.catalog),
      allowKeyless: Boolean(preset?.allowKeyless),
      provider: preset?.route || '',
      displayName: preset?.displayName || '',
      api: preset?.api || (preset?.catalog ? '' : 'openai-completions'),
      baseURL: preset?.defaultBaseURL || '',
      placeholderBaseURL: preset?.placeholderBaseURL || 'https://api.example.com/v1',
      apiKey: '',
      keyConfigured: false,
      clearApiKey: false,
      modelsText: preset?.id === 'ollama' ? 'qwen2.5-coder:7b\nllama3.1:8b' : '',
    };
  }

  return function ModelApiModal({ initialTab = 'providers', onClose, onSaved }) {
    const [tab, setTab] = useState(initialTab === 'notebook' ? 'notebook' : 'providers');
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');

    const [llmState, setLlmState] = useState(null);
    const [defaultSelection, setDefaultSelection] = useState('');
    const [draft, setDraft] = useState(null);
    const [discovered, setDiscovered] = useState([]);
    const [discoverFilter, setDiscoverFilter] = useState('');
    const [discovering, setDiscovering] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState('');

    const [nbState, setNbState] = useState(null);
    const [nbForm, setNbForm] = useState({
      mode: 'dsh',
      dshProvider: '',
      dshModel: '',
      baseURL: '',
      apiKey: '',
      clearApiKey: false,
      model: '',
      temperature: 0.1,
    });
    const [nbModels, setNbModels] = useState([]);
    const [nbTesting, setNbTesting] = useState(false);
    const [nbDiscovering, setNbDiscovering] = useState(false);
    const [nbTestResult, setNbTestResult] = useState(null);

    const dialogRef = useRef(null);

    useEffect(() => {
      setTab(initialTab === 'notebook' ? 'notebook' : 'providers');
    }, [initialTab]);

    useEffect(() => {
      dialogRef.current?.focus();
      const onKey = e => {
        if (e.key === 'Escape' && !busy) onClose();
      };
      document.addEventListener('keydown', onKey);
      return () => document.removeEventListener('keydown', onKey);
    }, [busy, onClose]);

    const applyLoadedData = (llm, nb) => {
      setLlmState(llm);
      if (llm?.defaultModel?.provider && llm?.defaultModel?.model) {
        setDefaultSelection(`${llm.defaultModel.provider}::${llm.defaultModel.model}`);
      }
      if (nb) {
        setNbState(nb);
        setNbForm(prev => ({
          mode: nb.mode || 'dsh',
          dshProvider: nb.dshProvider || '',
          dshModel: nb.dshModel || '',
          baseURL: nb.baseURL || '',
          apiKey: '',
          clearApiKey: false,
          model: nb.model || '',
          temperature: typeof nb.temperature === 'number' ? nb.temperature : prev.temperature,
        }));
      }
    };

    const reloadAll = async () => {
      setLoading(true);
      setError('');
      try {
        const [llm, nb] = await Promise.all([
          apiJson('/api/analysis/v1/llm/state'),
          apiJson('/api/briefer/v1/ai/config'),
        ]);
        applyLoadedData(llm, nb);
      } catch (e) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
    };

    useEffect(() => {
      void reloadAll();
    }, []);

    const modelOptions = [];
    for (const p of llmState?.configuredProviders || []) {
      if (!p.active || !Array.isArray(p.models)) continue;
      for (const m of p.models) {
        modelOptions.push({
          key: `${p.provider}::${m.id}`,
          provider: p.provider,
          providerName: p.displayName || p.provider,
          model: m.id,
          modelName: m.name || m.id,
        });
      }
    }

    const startPreset = preset => {
      setError('');
      setNotice('');
      setDiscovered([]);
      setDiscoverFilter('');
      setConfirmDelete('');
      const existing = (llmState?.configuredProviders || []).find(p => p.provider === preset.route);
      if (existing && preset.route) {
        startEditProvider(existing, preset);
        return;
      }
      setDraft(createEmptyDraft(preset));
    };

    const startEditProvider = (item, presetHint) => {
      setError('');
      setNotice('');
      setDiscovered([]);
      setDiscoverFilter('');
      setConfirmDelete('');
      const preset = presetHint || (llmState?.presets || []).find(p => p.route === item.provider);
      setDraft({
        isEdit: true,
        presetId: preset?.id || (item.isCatalog ? item.provider : 'custom'),
        isCatalog: Boolean(item.isCatalog),
        allowKeyless: Boolean(preset?.allowKeyless),
        provider: item.provider,
        displayName: item.displayName || '',
        api: item.api || (item.isCatalog ? '' : 'openai-completions'),
        baseURL: item.baseURL || '',
        placeholderBaseURL: preset?.placeholderBaseURL || 'https://api.example.com/v1',
        apiKey: '',
        keyConfigured: Boolean(item.keyConfigured),
        clearApiKey: false,
        modelsText: item.customModels ? formatModelsText(item.customModels) : '',
      });
    };

    const handleDiscoverProviderModels = async () => {
      if (!draft) return;
      setDiscovering(true);
      setError('');
      try {
        const result = await apiJson('/api/analysis/v1/llm/discover', {
          method: 'POST',
          body: JSON.stringify({
            provider: draft.provider.trim() || undefined,
            baseURL: draft.baseURL.trim() || undefined,
            api: draft.api || undefined,
            apiKey: draft.apiKey || undefined,
          }),
        });
        const list = result.models || [];
        setDiscovered(list);
        if (list.length === 0) {
          setNotice('接口返回空模型列表，请手动输入模型 ID');
        } else {
          setNotice(`已获取 ${list.length} 个可用模型，可在下方选择导入`);
        }
      } catch (e) {
        setError(e.message);
      } finally {
        setDiscovering(false);
      }
    };

    const appendModelsToDraft = entries => {
      if (!draft || !entries.length) return;
      const existing = parseModelsText(draft.modelsText);
      const seen = new Set(existing.map(m => m.id));
      const merged = [...existing];
      for (const entry of entries) {
        if (!entry?.id || seen.has(entry.id)) continue;
        seen.add(entry.id);
        merged.push({ id: entry.id, ...(entry.name && entry.name !== entry.id ? { name: entry.name } : {}) });
      }
      setDraft({ ...draft, modelsText: formatModelsText(merged) });
    };

    const saveProviderDraft = async e => {
      e.preventDefault();
      if (!draft) return;
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const parsedModels = parseModelsText(draft.modelsText);
        const payload = {
          presetId: draft.presetId,
          provider: draft.provider.trim(),
          displayName: draft.displayName.trim(),
          baseURL: draft.baseURL.trim(),
          api: draft.api || undefined,
          apiKey: draft.apiKey || undefined,
          clearApiKey: draft.clearApiKey,
          models: draft.isCatalog && parsedModels.length === 0 ? null : parsedModels,
        };
        const updatedLlm = await apiJson('/api/analysis/v1/llm/providers', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        const updatedNb = await apiJson('/api/briefer/v1/ai/config').catch(() => nbState);
        applyLoadedData(updatedLlm, updatedNb);
        setDraft(null);
        setDiscovered([]);
        setNotice(`✓ 已保存提供商 “${payload.displayName || payload.provider}”，并同步到对话助手与笔记本 AI`);
        onSaved?.();
      } catch (err) {
        setError(err.message);
      } finally {
        setBusy(false);
      }
    };

    const handleDeleteProvider = async providerId => {
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const updatedLlm = await apiJson(`/api/analysis/v1/llm/providers/${encodeURIComponent(providerId)}`, {
          method: 'DELETE',
        });
        const updatedNb = await apiJson('/api/briefer/v1/ai/config').catch(() => nbState);
        applyLoadedData(updatedLlm, updatedNb);
        if (draft?.provider === providerId) setDraft(null);
        setConfirmDelete('');
        setNotice(`✓ 已移除提供商 “${providerId}”`);
        onSaved?.();
      } catch (err) {
        setError(err.message);
      } finally {
        setBusy(false);
      }
    };

    const handleSaveDefaultModel = async () => {
      if (!defaultSelection) return;
      const splitAt = defaultSelection.indexOf('::');
      if (splitAt <= 0) return;
      const provider = defaultSelection.slice(0, splitAt);
      const model = defaultSelection.slice(splitAt + 2);
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const updatedLlm = await apiJson('/api/analysis/v1/llm/default-model', {
          method: 'POST',
          body: JSON.stringify({ provider, model }),
        });
        const updatedNb = await apiJson('/api/briefer/v1/ai/config').catch(() => nbState);
        applyLoadedData(updatedLlm, updatedNb);
        setNotice(`✓ 默认模型已设为 ${provider} / ${model}`);
        onSaved?.();
      } catch (err) {
        setError(err.message);
      } finally {
        setBusy(false);
      }
    };

    const handleDiscoverNotebookModels = async () => {
      setNbDiscovering(true);
      setError('');
      try {
        const res = await apiJson('/api/briefer/v1/ai/models', {
          method: 'POST',
          body: JSON.stringify({
            baseURL: nbForm.baseURL,
            apiKey: nbForm.apiKey || undefined,
          }),
        });
        const list = res.models || [];
        setNbModels(list);
        if (list.length > 0 && !nbForm.model.trim()) {
          setNbForm(prev => ({ ...prev, model: list[0].id }));
        }
        setNotice(list.length ? `已发现 ${list.length} 个可用模型` : '接口未返回模型列表，请手动填写模型 ID');
      } catch (err) {
        setError(err.message);
      } finally {
        setNbDiscovering(false);
      }
    };

    const handleTestNotebookConnection = async () => {
      setNbTesting(true);
      setNbTestResult(null);
      setError('');
      try {
        const result = await apiJson('/api/briefer/v1/ai/test', {
          method: 'POST',
          body: JSON.stringify({
            mode: nbForm.mode,
            dshProvider: nbForm.dshProvider,
            dshModel: nbForm.dshModel,
            baseURL: nbForm.baseURL,
            apiKey: nbForm.apiKey || undefined,
            model: nbForm.model,
          }),
        });
        setNbTestResult({ ok: true, text: `✓ 连接成功（${result.model} · ${result.latencyMs}ms）` });
      } catch (err) {
        setNbTestResult({ ok: false, text: `测试失败：${err.message}` });
      } finally {
        setNbTesting(false);
      }
    };

    const handleSaveNotebookConfig = async e => {
      e.preventDefault();
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const saved = await apiJson('/api/briefer/v1/ai/config', {
          method: 'PUT',
          body: JSON.stringify({
            mode: nbForm.mode,
            dshProvider: nbForm.dshProvider,
            dshModel: nbForm.dshModel,
            baseURL: nbForm.baseURL,
            apiKey: nbForm.apiKey || undefined,
            clearApiKey: nbForm.clearApiKey,
            model: nbForm.model,
            temperature: Number(nbForm.temperature),
          }),
        });
        applyLoadedData(llmState, saved);
        setNotice('✓ 笔记本 AI 修复 / 编辑配置已保存并生效');
        onSaved?.();
      } catch (err) {
        setError(err.message);
      } finally {
        setBusy(false);
      }
    };

    const selectedDshProviderObj = (llmState?.configuredProviders || []).find(
      p => p.provider === nbForm.dshProvider
    );
    const filteredDiscovered = discovered.filter(m => {
      const q = discoverFilter.trim().toLowerCase();
      if (!q) return true;
      return m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q);
    });
    const currentModelSet = new Set(parseModelsText(draft?.modelsText || '').map(m => m.id));

    return h('div', {
      className: 'dsh-notebook-manager-backdrop',
      'data-testid': 'model-api-modal-backdrop',
      onPointerDown: e => {
        if (e.target === e.currentTarget && !busy) onClose();
      },
    },
    h('section', {
      ref: dialogRef,
      role: 'dialog',
      'aria-modal': true,
      'aria-label': '多模型 API 配置',
      tabIndex: -1,
      className: 'dsh-notebook-manager dsh-model-api-modal',
    },
    h('header', null,
      h('div', null,
        h('h2', null, '模型 API 配置'),
        h('p', null, '接入 OpenAI、Claude、Gemini、OpenRouter、OneAPI 中转与 Ollama / vLLM 本地模型，同时驱动对话助手与笔记本 AI 修复/编辑。')),
      h('button', { type: 'button', 'aria-label': '关闭模型设置', disabled: busy, onClick: onClose }, '×')),

    h('div', { className: 'dsh-model-api-tabs', role: 'tablist', 'aria-label': '模型设置分类' },
      h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': tab === 'providers',
        onClick: () => { setTab('providers'); setError(''); setNotice(''); },
      }, '对话与 Agent 模型 API'),
      h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': tab === 'notebook',
        onClick: () => { setTab('notebook'); setError(''); setNotice(''); },
      }, '笔记本 AI 修复 / 编辑')),

    error && h('div', { role: 'alert', className: 'dsh-model-api-alert is-error' }, error),
    notice && h('div', { role: 'status', className: 'dsh-model-api-alert is-ok' }, notice),

    h('div', { className: 'dsh-model-api-body' },
      loading && !llmState ? h('p', { className: 'dsh-model-api-muted' }, '正在读取模型与凭据配置…')
        : tab === 'providers' ? h('div', { className: 'dsh-model-api-stack' },
          h('div', { className: 'dsh-model-api-card' },
            h('div', { className: 'dsh-model-api-row-between' },
              h('div', null,
                h('strong', null, '默认对话模型'),
                h('div', { className: 'dsh-model-api-sub' },
                  llmState?.defaultModel?.provider
                    ? `当前默认：${llmState.defaultModel.provider} / ${llmState.defaultModel.model}`
                    : '尚未设定默认模型')),
              h('div', { className: 'dsh-model-api-inline' },
                h('select', {
                  'aria-label': '选择默认模型',
                  value: defaultSelection,
                  disabled: busy || modelOptions.length === 0,
                  onChange: e => setDefaultSelection(e.target.value),
                },
                modelOptions.length === 0
                  ? h('option', { value: '' }, '暂无可用已激活模型')
                  : modelOptions.map(opt => h('option', { key: opt.key, value: opt.key }, `${opt.providerName} · ${opt.model}`))),
                h('button', {
                  type: 'button',
                  disabled: busy || !defaultSelection,
                  onClick: () => void handleSaveDefaultModel(),
                }, '设为默认')))),

          h('div', { className: 'dsh-model-api-section-head' },
            h('strong', null, '快速添加 / 接入提供商'),
            h('span', { className: 'dsh-model-api-sub' }, '配置后会自动同步到 DSH 设置 → 模型 与聊天框模型选择器')),
          h('div', { className: 'dsh-model-preset-grid' },
            (llmState?.presets || []).map(preset => {
              const configured = (llmState?.configuredProviders || []).some(p => p.provider === preset.route);
              const selected = draft && !draft.isEdit && draft.presetId === preset.id;
              return h('button', {
                key: preset.id,
                type: 'button',
                className: `dsh-model-preset-btn${selected ? ' is-active' : ''}`,
                disabled: busy || !llmState?.writable,
                onClick: () => startPreset(preset),
              },
              h('div', { className: 'dsh-model-preset-top' },
                h('strong', null, preset.displayName),
                configured && h('span', { className: 'dsh-model-badge is-ok' }, '已添加')),
              h('small', null, preset.description));
            })),

          draft && h('form', { className: 'dsh-model-api-form', onSubmit: saveProviderDraft },
            h('div', { className: 'dsh-model-api-row-between' },
              h('strong', null, draft.isEdit ? `编辑提供商 · ${draft.displayName || draft.provider}` : `配置新提供商 · ${draft.displayName || draft.provider || '自定义 API'}`),
              h('button', {
                type: 'button',
                disabled: busy,
                onClick: () => { setDraft(null); setDiscovered([]); },
              }, '收起')),
            h('div', { className: 'dsh-model-api-grid2' },
              h('label', null,
                h('span', null, '路由标识（小写字母/数字/连字符）'),
                h('input', {
                  type: 'text',
                  required: true,
                  disabled: busy || draft.isEdit || draft.isCatalog,
                  value: draft.provider,
                  placeholder: '例如 oneapi 或 my-relay',
                  onChange: e => setDraft({ ...draft, provider: e.target.value.toLowerCase() }),
                })),
              h('label', null,
                h('span', null, '显示名称'),
                h('input', {
                  type: 'text',
                  disabled: busy,
                  value: draft.displayName,
                  placeholder: draft.provider || '提供商名称',
                  onChange: e => setDraft({ ...draft, displayName: e.target.value }),
                }))),
            !draft.isCatalog && h('label', null,
              h('span', null, '接口协议'),
              h('select', {
                disabled: busy,
                value: draft.api,
                onChange: e => setDraft({ ...draft, api: e.target.value }),
              }, (llmState?.protocols || []).map(proto => h('option', { key: proto, value: proto }, protocolText(proto))))),
            h('label', null,
              h('span', null, draft.isCatalog ? 'Base URL（可选，留空使用官方默认地址）' : 'Base URL'),
              h('input', {
                type: 'url',
                required: !draft.isCatalog,
                disabled: busy,
                value: draft.baseURL,
                placeholder: draft.placeholderBaseURL || 'https://api.example.com/v1',
                onChange: e => setDraft({ ...draft, baseURL: e.target.value }),
              })),
            h('label', null,
              h('span', null,
                'API Key（安全保存在 .credentials.yaml 中）',
                draft.keyConfigured && h('span', { className: 'dsh-model-badge is-ok', style: { marginLeft: 8 } }, '已配置')),
              h('div', { className: 'dsh-model-api-inline' },
                h('input', {
                  type: 'password',
                  autoComplete: 'new-password',
                  disabled: busy || draft.clearApiKey,
                  value: draft.apiKey,
                  placeholder: draft.keyConfigured ? '已保存密钥（留空保持不变）' : draft.allowKeyless ? '本地免密服务可留空' : '粘贴 sk-... 密钥',
                  onChange: e => setDraft({ ...draft, apiKey: e.target.value }),
                }),
                draft.isEdit && draft.keyConfigured && h('label', { className: 'dsh-model-checkbox' },
                  h('input', {
                    type: 'checkbox',
                    checked: draft.clearApiKey,
                    disabled: busy,
                    onChange: e => setDraft({ ...draft, clearApiKey: e.target.checked, apiKey: e.target.checked ? '' : draft.apiKey }),
                  }),
                  h('span', null, '清除密钥')))),
            h('div', { className: 'dsh-model-api-field' },
              h('div', { className: 'dsh-model-api-row-between' },
                h('span', { className: 'dsh-model-api-label-text' },
                  draft.isCatalog
                    ? '模型列表（留空则自动使用官方完整模型目录，每行一个 model_id）'
                    : '模型列表（每行一个 model_id，可用 “id | 显示名”）'),
                h('button', {
                  type: 'button',
                  disabled: busy || discovering,
                  onClick: () => void handleDiscoverProviderModels(),
                }, discovering ? '正在获取…' : '获取可用模型')),
              h('textarea', {
                rows: 4,
                disabled: busy,
                value: draft.modelsText,
                placeholder: draft.isCatalog ? '留空继承全部内置模型；如需限定或自定义，每行填一个模型 ID' : '例如：\ngpt-4o\nclaude-sonnet-4-5 | Claude 4.5 Sonnet',
                onChange: e => setDraft({ ...draft, modelsText: e.target.value }),
              })),
            discovered.length > 0 && h('div', { className: 'dsh-model-discovery-box' },
              h('div', { className: 'dsh-model-api-row-between' },
                h('input', {
                  type: 'search',
                  value: discoverFilter,
                  placeholder: '筛选已发现的模型…',
                  onChange: e => setDiscoverFilter(e.target.value),
                }),
                h('button', {
                  type: 'button',
                  onClick: () => appendModelsToDraft(filteredDiscovered),
                }, `全部加入 (${filteredDiscovered.length})`)),
              h('div', { className: 'dsh-model-discovery-list' },
                filteredDiscovered.slice(0, 80).map(item => {
                  const added = currentModelSet.has(item.id);
                  return h('button', {
                    key: item.id,
                    type: 'button',
                    className: `dsh-model-chip${added ? ' is-added' : ''}`,
                    onClick: () => { if (!added) appendModelsToDraft([item]); },
                  }, added ? `✓ ${item.id}` : `+ ${item.id}`);
                }))),
            h('div', { className: 'dsh-model-api-actions' },
              h('button', { type: 'submit', className: 'dsh-model-btn-primary', disabled: busy }, busy ? '正在保存…' : '保存并启用'))),

          h('div', { className: 'dsh-model-api-section-head' },
            h('strong', null, '当前已配置提供商')),
          h('div', { className: 'dsh-model-provider-list' },
            (llmState?.configuredProviders || []).map(item => h('div', { key: item.provider, className: 'dsh-model-provider-row' },
              h('div', { className: 'dsh-model-provider-main' },
                h('div', { className: 'dsh-model-api-inline' },
                  h('span', { className: `dsh-model-dot ${item.keyConfigured && item.active ? 'is-ok' : 'is-warn'}` }),
                  h('strong', null, item.displayName || item.provider),
                  h('code', null, item.provider),
                  h('span', { className: 'dsh-model-badge' }, item.builtin ? '系统内置' : item.isCatalog ? '官方目录' : '自定义 API')),
                h('small', null,
                  `${item.models?.length || 0} 个模型`,
                  item.api ? ` · ${protocolText(item.api)}` : '',
                  item.baseURL ? ` · ${item.baseURL}` : '',
                  item.keyConfigured ? ' · 已配置 API Key' : ' · 未配置 API Key',
                  item.catalogError ? ` · 错误: ${item.catalogError}` : '')),
              h('div', { className: 'dsh-model-api-inline' },
                !item.builtin && h('button', {
                  type: 'button',
                  disabled: busy || !llmState?.writable,
                  onClick: () => startEditProvider(item),
                }, '编辑'),
                item.removable && (confirmDelete === item.provider
                  ? h('button', {
                    type: 'button',
                    className: 'is-danger',
                    disabled: busy,
                    onClick: () => void handleDeleteProvider(item.provider),
                  }, '确认删除')
                  : h('button', {
                    type: 'button',
                    className: 'is-danger',
                    disabled: busy,
                    onClick: () => setConfirmDelete(item.provider),
                  }, '删除'))))))
        )

        : h('form', { className: 'dsh-model-api-stack', onSubmit: handleSaveNotebookConfig },
          h('div', { className: 'dsh-model-api-card' },
            h('div', { className: 'dsh-model-api-inline' },
              h('span', { className: `dsh-model-dot ${nbState?.available ? 'is-ok' : 'is-warn'}` }),
              h('strong', null, nbState?.available ? '笔记本 AI 编辑 & AI 修复已就绪' : '笔记本 AI 尚未就绪'),
              h('span', { className: 'dsh-model-api-sub', style: { marginLeft: 'auto' } }, nbState?.label || ''))),

          h('div', { className: 'dsh-model-mode-group' },
            h('label', { className: `dsh-model-mode-option${nbForm.mode === 'dsh' ? ' is-active' : ''}` },
              h('input', {
                type: 'radio',
                name: 'notebook-ai-mode',
                checked: nbForm.mode === 'dsh',
                onChange: () => setNbForm({ ...nbForm, mode: 'dsh' }),
              }),
              h('div', null,
                h('strong', null, '复用已配置的对话模型（推荐）'),
                h('small', null, '直接使用上方已接入的 DeepSeek、OpenAI、Claude、Gemini、OpenRouter、OneAPI 或本地 Ollama/vLLM。'))),
            h('label', { className: `dsh-model-mode-option${nbForm.mode === 'custom-openai' ? ' is-active' : ''}` },
              h('input', {
                type: 'radio',
                name: 'notebook-ai-mode',
                checked: nbForm.mode === 'custom-openai',
                onChange: () => setNbForm({ ...nbForm, mode: 'custom-openai' }),
              }),
              h('div', null,
                h('strong', null, '使用独立的 OpenAI 兼容接口'),
                h('small', null, '单独为笔记本代码修复/编辑指定任意中转站、vLLM 或 Ollama（支持免密本地调用）。')))),

          nbForm.mode === 'dsh' ? h('div', { className: 'dsh-model-api-form' },
            h('label', null,
              h('span', null, '模型提供商'),
              h('select', {
                value: nbForm.dshProvider,
                disabled: busy,
                onChange: e => setNbForm({ ...nbForm, dshProvider: e.target.value, dshModel: '' }),
              },
              h('option', { value: '' }, '自动跟随默认模型（无密钥时自动匹配已启用模型）'),
              (llmState?.configuredProviders || []).map(p => h('option', { key: p.provider, value: p.provider },
                `${p.displayName || p.provider}${p.keyConfigured ? '' : '（未配密钥）'}`)))),
            nbForm.dshProvider && h('label', null,
              h('span', null, '指定模型（留空使用该提供商首个模型）'),
              h('select', {
                value: nbForm.dshModel,
                disabled: busy,
                onChange: e => setNbForm({ ...nbForm, dshModel: e.target.value }),
              },
              h('option', { value: '' }, '使用默认模型'),
              (selectedDshProviderObj?.models || []).map(m => h('option', { key: m.id, value: m.id }, `${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ''}`)))))

            : h('div', { className: 'dsh-model-api-form' },
              h('label', null,
                h('span', null, 'Base URL（OpenAI 兼容接口根地址）'),
                h('input', {
                  type: 'url',
                  required: true,
                  disabled: busy,
                  value: nbForm.baseURL,
                  placeholder: 'https://api.openai.com/v1 或 http://host.docker.internal:11434/v1',
                  onChange: e => setNbForm({ ...nbForm, baseURL: e.target.value }),
                })),
              h('label', null,
                h('span', null,
                  'API Key',
                  nbState?.hasApiKey && h('span', { className: 'dsh-model-badge is-ok', style: { marginLeft: 8 } }, '已保存')),
                h('div', { className: 'dsh-model-api-inline' },
                  h('input', {
                    type: 'password',
                    autoComplete: 'new-password',
                    disabled: busy || nbForm.clearApiKey,
                    value: nbForm.apiKey,
                    placeholder: nbState?.hasApiKey ? '已保存密钥（留空保持不变）' : '本地 Ollama / vLLM 免密可留空',
                    onChange: e => setNbForm({ ...nbForm, apiKey: e.target.value }),
                  }),
                  nbState?.hasApiKey && h('label', { className: 'dsh-model-checkbox' },
                    h('input', {
                      type: 'checkbox',
                      checked: nbForm.clearApiKey,
                      disabled: busy,
                      onChange: e => setNbForm({ ...nbForm, clearApiKey: e.target.checked, apiKey: e.target.checked ? '' : nbForm.apiKey }),
                    }),
                    h('span', null, '清除密钥')))),
              h('div', { className: 'dsh-model-api-field' },
                h('div', { className: 'dsh-model-api-row-between' },
                  h('span', { className: 'dsh-model-api-label-text' }, '模型 ID'),
                  h('button', {
                    type: 'button',
                    disabled: busy || nbDiscovering || !nbForm.baseURL.trim(),
                    onClick: () => void handleDiscoverNotebookModels(),
                  }, nbDiscovering ? '正在获取…' : '获取可用模型')),
                h('input', {
                  type: 'text',
                  required: true,
                  disabled: busy,
                  value: nbForm.model,
                  placeholder: '例如 gpt-4o-mini / qwen2.5-coder:7b / deepseek-chat',
                  onChange: e => setNbForm({ ...nbForm, model: e.target.value }),
                }),
                nbModels.length > 0 && h('div', { className: 'dsh-model-discovery-list' },
                  nbModels.slice(0, 40).map(m => h('button', {
                    key: m.id,
                    type: 'button',
                    className: `dsh-model-chip${nbForm.model === m.id ? ' is-added' : ''}`,
                    onClick: () => setNbForm({ ...nbForm, model: m.id }),
                  }, m.id)))),
              h('label', null,
                h('span', null, '生成温度 (Temperature, 0–2)'),
                h('input', {
                  type: 'number',
                  min: 0,
                  max: 2,
                  step: 0.1,
                  disabled: busy,
                  value: nbForm.temperature,
                  onChange: e => setNbForm({ ...nbForm, temperature: e.target.value }),
                }))),

          nbTestResult && h('div', {
            role: 'status',
            className: `dsh-model-api-alert ${nbTestResult.ok ? 'is-ok' : 'is-error'}`,
          }, nbTestResult.text),

          h('div', { className: 'dsh-model-api-actions' },
            h('button', {
              type: 'button',
              disabled: busy || nbTesting,
              onClick: () => void handleTestNotebookConnection(),
            }, nbTesting ? '正在测试…' : '测试连接'),
            h('button', {
              type: 'submit',
              className: 'dsh-model-btn-primary',
              disabled: busy,
            }, busy ? '正在保存…' : '保存配置'))
        )),

    h('footer', null, '所有 API Key 仅存储在本地运行目录中（权限 0600），绝不写入 Git、镜像或返回给前端。')));
  };
}
