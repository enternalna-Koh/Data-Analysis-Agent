import css from './data-sources.css';
import { createRealtimeSources, createRealtimeQueryNotice } from './realtime-sources.mjs';
import { scheduleQueryRefresh } from './query-refresh.mjs';
import { createSqlEditor } from './sql-editor.mjs';
import { createDatabaseDialog } from './create-database.mjs';
import { DataSourcesClient, connectionForm, connectionInput, connectionMissingFields, activeQuery, queryStatusLabels, previewTable, tableSql, jobMetadata, requiresPartialConfirmation } from './sources-client.mjs';

const providers = [
  { id: 'snowflake', name: 'Snowflake', caption: '云数据仓库', available: true },
  { id: 'postgresql', name: 'PostgreSQL', caption: '外部关系型数据库', available: true },
  { id: 'bigquery', name: 'BigQuery', mark: 'BQ', caption: 'Google Cloud' },
  { id: 'databricks', name: 'Databricks', mark: 'DB', caption: '湖仓平台' },
  { id: 'redshift', name: 'Amazon Redshift', mark: 'RS', caption: 'AWS 数据仓库' },
  { id: 'mysql', name: 'MySQL', mark: 'My', caption: '关系型数据库' },
  { id: 'sqlserver', name: 'SQL Server', mark: 'SQL', caption: 'Microsoft 数据库' },
  { id: 'clickhouse', name: 'ClickHouse', mark: 'CH', caption: '列式分析数据库' },
];
const dateTime = value => value ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const count = value => typeof value === 'number' ? value.toLocaleString('zh-CN') : '—';
const tableId = table => table.datasetId ?? table.physicalName ?? table.name;
const statusLabels = { untested: '未测试', connected: '连接正常', error: '连接失败', succeeded: '成功', failed: '失败', running: '进行中', ...queryStatusLabels };
const elapsed = job => job.durationMs == null ? job.startedAt && job.completedAt ? `${(Math.max(0, new Date(job.completedAt) - new Date(job.startedAt)) / 1000).toFixed(1)} 秒` : '—' : `${(job.durationMs / 1000).toFixed(1)} 秒`;

export function createDataSources(React) {
  const { createElement: h, useState, useEffect, useMemo, useRef } = React;
  const SqlEditor = createSqlEditor(React);
  const RealtimeSources = createRealtimeSources(React);
  const RealtimeQueryNotice = createRealtimeQueryNotice(React);
  function Icon({ name, size = 16, ...props }) {
    const paths = {
      back: 'M15 5l-7 7 7 7M8 12h13', plus: 'M12 5v14M5 12h14', close: 'M6 6l12 12M18 6L6 18',
      search: 'M21 21l-5-5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0',
      refresh: 'M20 7v5h-5M4 17v-5h5M5.5 7a7 7 0 0 1 11.7-2L20 8M4 16l2.8 3a7 7 0 0 0 11.7-2',
      clock: 'M12 8v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
      database: 'M20 6c0 2.2-16 2.2-16 0s16-2.2 16 0M4 6v12c0 2.7 16 2.7 16 0V6M4 12c0 2.7 16 2.7 16 0',
      table: 'M3 4h18v16H3zM3 9h18M9 9v11',
      model: 'M12 3l9 5-9 5-9-5 9-5zM3 12l9 5 9-5M3 16l9 5 9-5',
      arrow: 'M9 5l7 7-7 7', check: 'M5 12l4 4L19 6',
    };
    return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, ...props }, h('path', { d: paths[name] ?? paths.database }));
  }
  function ProviderIcon({ provider, large = false }) {
    if (provider === 'snowflake') return h('span', { className: `ds-provider-icon snowflake${large ? ' large' : ''}` }, h('svg', { viewBox: '0 0 32 32', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', 'aria-hidden': true }, ...Array.from({ length: 6 }, (_, i) => h('path', { key: i, d: 'M16 15V3M16 8l-4-3M16 8l4-3', transform: `rotate(${i * 60} 16 16)` })), h('circle', { cx: 16, cy: 16, r: 2, fill: 'currentColor', stroke: 'none' })));
    if (provider === 'postgresql') return h('span', { className: `ds-provider-icon postgresql${large ? ' large' : ''}` }, h(Icon, { name: 'database', size: large ? 30 : 23 }));
    return h('span', { className: `ds-provider-icon ${provider}${large ? ' large' : ''}` }, providers.find(p => p.id === provider)?.mark ?? 'DB');
  }
  const Badge = ({ status, children }) => h('span', { className: `ds-badge ${status ?? ''}` }, h('i', { 'aria-hidden': true }), children ?? statusLabels[status] ?? status);
  function Dialog({ title, subtitle, onClose, busy, className = '', children }) {
    const ref = useRef(null), titleId = useRef(`ds-dialog-${crypto.randomUUID()}`);
    useEffect(() => {
      const node = ref.current, previous = document.activeElement;
      if (!node.open) node.showModal();
      return () => { node.close(); if (previous?.isConnected) previous.focus(); };
    }, []);
    return h('dialog', { ref, className: `ds-dialog ${className}`, 'aria-labelledby': titleId.current, onCancel: event => { event.preventDefault(); if (!busy) onClose(); }, onClick: event => {
      const rect = event.currentTarget.getBoundingClientRect();
      if (!busy && event.target === event.currentTarget && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) onClose();
    } }, h('header', { className: 'ds-dialog-header' }, h('div', null, h('h2', { id: titleId.current }, title), subtitle && h('p', null, subtitle)), h('button', { type: 'button', className: 'ds-icon-button', 'aria-label': '关闭窗口', disabled: busy, onClick: onClose }, h(Icon, { name: 'close', size: 19 }))), children);
  }
  function Empty({ icon = 'database', title, children }) {
    return h('div', { className: 'ds-empty' }, h(Icon, { name: icon, size: 28 }), h('strong', null, title), children && h('p', null, children));
  }
  const CreateDatabaseDialog = createDatabaseDialog(React, Dialog);
  function LoadError({ message, onRetry }) {
    return h('div', { className: 'ds-error ds-load-error', role: 'alert' }, h('span', null, message), h('button', { className: 'ds-button', onClick: onRetry }, '重试'));
  }
  function Search({ label, placeholder, value, onChange }) {
    return h('label', { className: 'ds-search' }, h(Icon, { name: 'search', size: 15 }), h('input', { type: 'search', 'aria-label': label, placeholder, value, onChange: event => onChange(event.target.value) }));
  }
  function ProviderChooser({ builtin, onChoose, onBuiltin, onClose }) {
    return h(Dialog, { title: '添加数据连接', subtitle: '选择数据平台，连接工作区需要的数据。', onClose, className: 'ds-provider-dialog' },
      h('div', { className: 'ds-provider-grid' }, ...providers.map(provider => h('button', { key: provider.id, type: 'button', className: 'ds-provider-card', disabled: !provider.available && !(provider.builtin && builtin), onClick: () => provider.builtin ? onBuiltin(builtin) : onChoose(provider.id) }, h(ProviderIcon, { provider: provider.id, large: true }), h('strong', null, provider.name), h('small', null, provider.caption), h('span', { className: `ds-provider-label${provider.available ? ' available' : ''}` }, provider.available ? '添加连接' : provider.builtin ? '内置连接' : '未接入')))),
      h('p', { className: 'ds-dialog-note' }, '查询保持只读。PostgreSQL 可单独配置文件导入和新建数据库权限。'));
  }
  function ConnectionDialog({ api, connection, provider=connection?.provider??'snowflake', onClose, onSaved }) {
    const [form, setForm] = useState(() => connectionForm(connection,provider)), [busy, setBusy] = useState(''), [error, setError] = useState(''), [result, setResult] = useState(null);
    const isPostgres=provider==='postgresql',providerName=isPostgres?'PostgreSQL':'Snowflake';
    const credentialsKept = connection?.hasCredentials && connection.config.authType === form.authType;
    const update = (key, value) => { setForm(previous => ({ ...previous, [key]: value })); setError(''); setResult(null); };
    const valid = () => { const missing = connectionMissingFields(form, connection); if (!missing.length) return true; setError(`请填写${missing.join('、')}。`); return false; };
    async function test() {
      if (busy || !valid()) return;
      setBusy('test'); setError(''); setResult(null);
      try { setResult(await api.test(connectionInput(form, connection))); }
      catch (err) { setError(err.message); }
      finally { setBusy(''); }
    }
    async function save(event) {
      event.preventDefault(); if (busy || !valid()) return;
      setBusy('save'); setError('');
      try { const saved = await api.save(connectionInput(form, connection)); onSaved(saved); }
      catch (err) { setError(err.message); }
      finally { setBusy(''); }
    }
    const field = (key, label, options = {}) => h('label', { className: `ds-field${options.full ? ' full' : ''}`, key }, h('span', null, label, options.optional && h('small', null, '可选')), options.textarea ? h('textarea', { rows: options.rows ?? 3, value: form[key], onChange: event => update(key, event.target.value), placeholder: options.placeholder, autoComplete: 'off', spellCheck: false, maxLength: options.maxLength ?? 20000 }) : h('input', { value: form[key], onChange: event => update(key, event.target.value), type: options.secret ? 'password' : 'text', placeholder: options.placeholder, autoComplete: options.secret ? 'new-password' : 'off', autoFocus: key === 'name', maxLength: options.maxLength ?? (options.secret ? 4096 : 255), spellCheck: false }), options.help && h('small', { className: 'ds-field-help' }, options.help));
    return h(Dialog, { title: `${connection?'编辑':'连接'} ${providerName}`, subtitle: '配置连接信息，测试通过后可读取数据库结构。', onClose, busy: !!busy, className: 'ds-connection-dialog' },
      h('form', { onSubmit: save, noValidate: true }, h('div', { className: 'ds-form-scroll' },
        h('fieldset', { disabled: !!busy }, h('div', { className: 'ds-form-grid' }, field('name', '连接名称', { full: true, placeholder: '例如：生产分析仓库', maxLength: 120 }), field('description', '说明', { full: true, optional: true, textarea: true, rows: 2, placeholder: '说明此连接的数据用途', maxLength: 1000 })),
          h('div', { className: 'ds-form-divider' }, '连接信息'), (isPostgres ? h('div', { className: 'ds-form-grid' }, field('host','Host',{placeholder:'数据库主机名或 IP'}),field('port','Port',{placeholder:'5432'}),field('username','Username'),field('database','Database'),field('schema','默认 Schema',{placeholder:'public',help:'未写 Schema 的表名从这里读取。'}),field('allowedSchemasText','允许访问的 Schema',{full:true,optional:true,textarea:true,rows:3,maxLength:4096,placeholder:'每行一个 Schema；留空只允许默认 Schema',help:'最多 16 个，必须包含默认 Schema。保存权限范围后，需重新读取表结构并重新开始已有建模任务。'}),h('label',{className:'ds-field'},h('span',null,'TLS 模式'),h('select',{value:form.sslMode,onChange:e=>update('sslMode',e.target.value)},h('option',{value:'verify-full'},'校验证书与主机名（推荐）'),h('option',{value:'require'},'加密，不校验身份'),h('option',{value:'disable'},'关闭（仅可信本地测试）')))) : h('div', { className: 'ds-form-grid' }, field('account', 'Account', { full: true, maxLength: 160, placeholder: 'organization-account', help: '填写 Snowflake 账户标识，例如 myorg-myaccount。' }), field('username', 'Username', { placeholder: '用户名' }), field('database', 'Database', { placeholder: '数据库名称' }), field('warehouse', 'Warehouse', { optional: true, placeholder: '使用账户默认计算仓库' }), field('schema', 'Schema', { optional: true, placeholder: '读取可访问的 Schema' }), field('role', 'Role', { optional: true, placeholder: '使用用户默认角色' }))),
          isPostgres && h('div',null,h('div',{className:'ds-form-divider'},'文件导入与建库'),
            h('label',{className:'ds-field'},h('span',null,h('input',{type:'checkbox',checked:form.fileImportEnabled===true,onChange:event=>update('fileImportEnabled',event.target.checked)}),' 允许将项目文件导入为新表')),
            form.fileImportEnabled&&field('allowedImportSchemasText','允许导入的 Schema',{full:true,textarea:true,rows:2,maxLength:4096,placeholder:'留空仅允许默认 Schema',help:'每行一个，须属于允许访问的范围并包含默认 Schema。仅新建表，不覆盖或追加已有表。'}),
            h('label',{className:'ds-field'},h('span',null,h('input',{type:'checkbox',checked:form.databaseCreationEnabled===true,onChange:event=>update('databaseCreationEnabled',event.target.checked)}),' 允许在此服务器新建数据库')),
            h('p',{className:'ds-field-help'},'这些权限默认关闭。启用后仍需数据库账号具备对应权限；普通分析 SQL 始终只读。')),
          h('div', { className: 'ds-form-divider' }, '身份验证'), h('label', { className: 'ds-field' }, h('span', null, '验证方式'), h('select', { value: form.authType, onChange: event => { setForm(previous => ({ ...previous, authType: event.target.value, privateKey: '', passphrase: '', password: '' })); setError(''); setResult(null); } }, !isPostgres && h('option', { value: 'keypair' }, '密钥对 · 推荐'), h('option', { value: 'password' }, '用户名和密码'))),
          credentialsKept && h('p', { className: 'ds-field-help ds-credential-note' }, '已保存凭据。编辑时留空可保留原凭据。'),
          form.authType === 'password' ? field('password', '密码', { secret: true, placeholder: credentialsKept ? '留空以保留已保存的密码' : '输入数据库密码', full: true }) : h('div', { className: 'ds-form-grid' }, field('privateKey', '私钥（PEM）', { full: true, textarea: true, rows: 5, maxLength: 32000, placeholder: credentialsKept ? '留空以保留已保存的私钥' : '-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----' }), field('passphrase', '私钥口令', { full: true, optional: true, secret: true, placeholder: credentialsKept ? '留空以保留已保存的口令' : '仅加密私钥需要填写' }))),
        error && h('p', { className: 'ds-error', role: 'alert' }, error),
        result && h('div', { className: `ds-test-result ${result.success ? 'success' : 'failure'}`, role: 'status' }, h('strong', null, result.success ? '连接测试通过' : '连接测试失败'), h('p', null, result.success ? `已验证 ${providerName} 连接${result.context?.database ? ` · ${result.context.database}` : ''}。` : result.error?.message ?? '未能连接，请检查账户信息与凭据。'), result.durationMs != null && h('small', null, `耗时 ${(result.durationMs / 1000).toFixed(1)} 秒`))),
        h('footer', { className: 'ds-dialog-footer' }, h('button', { type: 'button', className: 'ds-button', disabled: !!busy, onClick: test }, h(Icon, { name: 'check', size: 14 }), busy === 'test' ? '正在测试…' : '测试连接'), h('span', { className: 'ds-footer-spacer' }), h('button', { type: 'button', className: 'ds-button', disabled: !!busy, onClick: onClose }, '取消'), h('button', { type: 'submit', className: 'ds-button primary', disabled: !!busy }, busy === 'save' ? '保存中…' : '保存连接'))));
  }
  function useQueryRunner({ api, connection, initialJobId, initialJob, onJobChanged }) {
    const [queryJob, setQueryJob] = useState(initialJob ?? null), [queryId, setQueryId] = useState(initialJobId ?? null), [error, setError] = useState(''), [pending, setPending] = useState(''), [revision, setRevision] = useState(0);
    const mounted = useRef(true), guard = useRef(false), changeRef = useRef(onJobChanged), lastInput = useRef(null);
    changeRef.current = onJobChanged;
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    useEffect(() => {
      if (!queryId) return;
      let current = true, timer;
      const controller = new AbortController();
      async function poll() {
        try {
          const value = await api.queryJob(queryId, { signal: controller.signal });
          if (!current) return;
          setQueryJob(value); setError(''); changeRef.current?.(value);
          if (activeQuery(value)) timer = setTimeout(poll, 1000);
        } catch (err) { if (current) setError(err.message); }
      }
      poll();
      return () => { current = false; clearTimeout(timer); controller.abort(); };
    }, [api, queryId, revision]);
    async function run(input) {
      if (guard.current || activeQuery(queryJob)) return;
      guard.current = true; lastInput.current = input; setPending('start'); setError(''); setQueryId(null); setQueryJob(null);
      try {
        const value = await api.query(connection.id, input);
        changeRef.current?.(value);
        if (mounted.current) { setQueryJob(value); setQueryId(value.id); }
      } catch (err) { if (mounted.current) setError(err.message); }
      finally { guard.current = false; if (mounted.current) setPending(''); }
    }
    async function cancel() {
      if (guard.current || !queryId || !activeQuery(queryJob)) return;
      guard.current = true; setPending('cancel'); setError('');
      try {
        const value = await api.cancelQuery(queryId);
        changeRef.current?.(value);
        if (mounted.current) { setQueryJob(value); setRevision(previous => previous + 1); }
      } catch (err) { if (mounted.current) setError(err.message); }
      finally { guard.current = false; if (mounted.current) setPending(''); }
    }
    return { job: queryJob, error, pending, running: !!pending || activeQuery(queryJob), run, cancel, retry: () => queryId ? setRevision(value => value + 1) : lastInput.current && run(lastInput.current) };
  }
  function ResultSaver({ api, job, onOpenDataset, onCreateModel }) {
    const [open, setOpen] = useState(false), [name, setName] = useState(() => `${job.connectionName || '数据库'} · ${job.kind === 'preview' ? '表预览' : '查询结果'}`), [accepted, setAccepted] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState(job.materialized ?? null);
    const operationId = useRef(crypto.randomUUID()), mounted = useRef(true), guard = useRef(false);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    async function save(event) {
      event.preventDefault(); if (guard.current || !name.trim() || (requiresPartialConfirmation(job.result) && !accepted)) return;
      guard.current = true; setBusy(true); setError('');
      try { const value = await api.materialize(job.id, { name: name.trim(), operationId: operationId.current, ...(accepted ? { acceptTruncated: true } : {}) }); if (mounted.current) setSaved(value); }
      catch (err) { if (mounted.current) setError(err.message); }
      finally { guard.current = false; if (mounted.current) setBusy(false); }
    }
    if (saved) return h('div', { className: 'ds-result-saved', role: 'status' }, h(Icon, { name: 'check', size: 15 }), h('span', null, `${saved.name ? `已保存“${saved.name}”` : '已保存为工作区数据集'} · 版本 ${saved.version ?? saved.datasetVersion ?? 1}`), onOpenDataset && h('button', { className: 'ds-button', onClick: () => onOpenDataset(saved) }, '打开数据集'), onCreateModel && h('button', { className: 'ds-button', onClick: () => onCreateModel(saved) }, '创建数据模型'));
    if (!open) return h('button', { className: 'ds-button', onClick: () => setOpen(true) }, h(Icon, { name: 'plus', size: 14 }), '保存为工作区数据集');
    return h('form', { className: 'ds-result-save-form', onSubmit: save }, h('div', { className: 'ds-result-save-line' }, h('label', { className: 'ds-field' }, h('span', null, '数据集名称'), h('input', { 'aria-label': '查询结果数据集名称', value: name, maxLength: 120, disabled: busy, onChange: event => setName(event.target.value), autoFocus: true })), h('button', { className: 'ds-button primary', type: 'submit', disabled: busy || !name.trim() || (requiresPartialConfirmation(job.result) && !accepted) }, busy ? '保存中…' : '保存数据集'), h('button', { className: 'ds-button', type: 'button', disabled: busy, onClick: () => setOpen(false) }, '取消')),
      requiresPartialConfirmation(job.result) && h('label', { className: 'ds-truncated-confirm' }, h('input', { type: 'checkbox', checked: accepted, disabled: busy, onChange: event => setAccepted(event.target.checked) }), `仅保存当前页的 ${count(job.result.rowCount)} 行结果，不包含全部数据`),
      h('p', { className: 'ds-field-help' }, `保存当前结果快照及来源信息${job.result.offset ? `（从第 ${count(job.result.offset + 1)} 行开始）` : ''}，后续可用于数据模型和分析。`), error && h('p', { className: 'ds-error', role: 'alert' }, error));
  }
  function QueryResult({ runner, api, onOpenDataset, onCreateModel }) {
    const { job, error, pending } = runner, result = job?.result;
    const cell = value => value == null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    return h('div', { className: 'ds-query-result' },
      h('div', { className: 'ds-query-status', role: 'status' }, job ? h(React.Fragment, null, h(Badge, { status: job.status }), h('span', null, job.kind === 'preview' ? '表预览' : 'SQL 查询'), job.completedAt && h('span', null, `耗时 ${elapsed(job)}`), result && h('span', null, `${count(result.rowCount)} 行 · ${count(result.columns.length)} 列`), activeQuery(job) && h('button', { className: 'ds-button', onClick: runner.cancel, disabled: !!pending || job.status === 'cancelling' }, job.status === 'cancelling' || pending === 'cancel' ? '正在取消…' : '取消执行')) : pending ? '正在提交查询…' : '运行查询后，在这里查看结果。'),
      error && h(LoadError, { message: error, onRetry: runner.retry }),
      job?.error && h('p', { className: 'ds-error', role: 'alert' }, job.error.message ?? '查询失败，请稍后重试。'),
      job?.status === 'interrupted' && !job.error && h('p', { className: 'ds-muted' }, '服务重启导致任务中断，可重新执行。'),
      result && h(React.Fragment, null,
        h('div', { className: 'ds-result-meta' }, h('span', null, `取数时间 ${dateTime(result.executedAt || job.completedAt)}`), result.offset > 0 && h('span', null, `起始行 ${count(result.offset + 1)}`), result.truncated && h('strong', null, `当前显示 ${count(result.rowCount)} 行，还有更多结果`)),
        h('div', { className: 'ds-table-wrap ds-result-table-wrap' }, h('table', { className: 'ds-table ds-result-table', 'aria-label': '数据库查询结果' }, h('thead', null, h('tr', null, h('th', null, '#'), ...result.columns.map((column, index) => h('th', { key: `${column.name}-${index}` }, column.name, h('small', null, column.sourceType || column.type))))), h('tbody', null, ...result.rows.map((row, index) => h('tr', { key: index }, h('td', { className: 'ds-row-number' }, (result.offset || 0) + index + 1), ...result.columns.map((column, colIndex) => { const value = cell(row[column.name]); return h('td', { key: `${column.name}-${colIndex}`, title: value, className: row[column.name] == null ? 'ds-cell-null' : '' }, value); })))))),
        !result.rows.length && h('p', { className: 'ds-query-empty' }, '查询已完成，没有返回数据。'),
        job.status === 'succeeded' && h(ResultSaver, { key: job.id, api, job, onOpenDataset, onCreateModel })));
  }
  function TablePreview({ api, connection, database, schema, table, onJobChanged, onOpenDataset, onCreateModel }) {
    const runner = useQueryRunner({ api, connection, onJobChanged }), [offset, setOffset] = useState(0), started = useRef(null);
    const selected = previewTable(connection, database, schema, table), pageSize = 100;
    const run = () => runner.run({ kind: 'preview', table: selected, limit: pageSize, offset });
    useEffect(() => { if (started.current === offset) return; started.current = offset; run(); }, [offset]);
    return h('div', { className: 'ds-table-preview' }, h(QueryResult, { runner, api, onOpenDataset, onCreateModel }),
      h('div', { className: 'ds-preview-pagination' }, h('span', null, `每页 ${pageSize} 行 · 第 ${Math.floor(offset / pageSize) + 1} 页`), h('button', { className: 'ds-button', disabled: runner.running || offset === 0, onClick: () => setOffset(value => Math.max(0, value - pageSize)) }, '上一页'), h('button', { className: 'ds-button', disabled: runner.running || !runner.job?.result?.truncated, onClick: () => setOffset(value => value + pageSize) }, '下一页'), h('button', { className: 'ds-button', disabled: runner.running, onClick: run }, h(Icon, { name: 'refresh', size: 14 }), '重新查询')),
      h('p', { className: 'ds-field-help' }, '预览按数据库返回顺序分页；需要固定顺序时，可在 SQL 查询中设置 ORDER BY。'));
  }
  function QueryDialog({ api, connection, initialJob, initialSql, onClose, onJobChanged, onOpenDataset, onCreateModel }) {
    const [refreshSeconds,setRefreshSeconds]=useState(0);
    const [sql, setSql] = useState(initialSql || initialJob?.input?.sql || initialJob?.sql || ''), [limit, setLimit] = useState(initialJob?.input?.limit || initialJob?.limit || 100), populated = useRef(!initialJob?.id || !!initialSql || !!initialJob?.input?.sql || !!initialJob?.sql);
    const runner = useQueryRunner({ api, connection, initialJobId: initialJob?.id, initialJob, onJobChanged });
    useEffect(() => {
      if (!runner.job || populated.current) return;
      populated.current = true;
      const input = runner.job.input ?? runner.job;
      if (input.sql) setSql(input.sql);
      else if (input.table) setSql(tableSql(connection, input.table.database, input.table.schema, { ...input.table, physicalName: input.table.name }));
      if (input.limit) setLimit(input.limit);
    }, [runner.job, connection]);
    const run = () => { if (!runner.running && connection.querySupported && sql.trim()) runner.run({ kind: 'query', sql: sql.trim(), limit: Number(limit), offset: 0 }); };
    useEffect(()=>{
      if(!refreshSeconds||runner.running||!sql.trim())return;
      if(runner.error||['failed','cancelled','interrupted'].includes(runner.job?.status)){setRefreshSeconds(0);return;}
      return scheduleQueryRefresh({seconds:refreshSeconds,run});
    },[refreshSeconds,runner.running,runner.job,runner.error,sql,limit]);
    return h(Dialog, { title: `查询数据 · ${connection.name}`, subtitle: '执行只读 SQL，预览结果或保存为工作区数据集。', className: 'ds-query-dialog', onClose },
      h('div', { className: 'ds-query-scroll' }, h(RealtimeQueryNotice,{api,connectionId:connection.id,onSelectSql:value=>{if(!runner.running){setRefreshSeconds(0);setSql(value);}}}),h('div', { className: 'ds-field ds-sql-field' }, h('span', null, 'SQL'), h(SqlEditor, { value: sql, onChange: value=>{setRefreshSeconds(0);setSql(value);}, onRun: run, provider: connection.provider, readOnly: runner.running, autoFocus: !initialJob })),
        h('div', { className: 'ds-query-actions' }, h('button', { className: 'ds-button primary', onClick: run, disabled: runner.running || !sql.trim() || !connection.querySupported }, runner.pending === 'start' ? '提交中…' : runner.running ? '执行中…' : '运行查询'), h('label', null, '最多返回', h('select', { 'aria-label': '查询结果行数上限', value: limit, disabled: runner.running, onChange: event => setLimit(Number(event.target.value)) }, ...[100, 500, 1000].map(value => h('option', { key: value, value }, `${value} 行`)))), h('label',null,'自动刷新',h('select',{'aria-label':'自动刷新频率',value:refreshSeconds,onChange:e=>setRefreshSeconds(Number(e.target.value))},...[0,...(connection.provider==='snowflake'?[60,300]:[5,15,30,60])].map(value=>h('option',{key:value,value},value?`${value} 秒`:'关闭')))), h('span', { className: 'ds-field-help' }, 'Ctrl / ⌘ + Enter')),
        h(QueryResult, { runner, api, onOpenDataset, onCreateModel })),
      h('footer', { className: 'ds-dialog-footer ds-query-footer' }, h('span', null, '仅在当前页面可见时自动查询；关闭窗口停止刷新。每次查询可能消耗数据库计算资源。'), h('span', { className: 'ds-footer-spacer' }), h('button', { className: 'ds-button', onClick: onClose }, '关闭')));
  }
  function SchemaDialog({ api, connection, onClose, onRefresh, onQuery, onJobChanged, onOpenDataset, onCreateModel }) {
    const [data, setData] = useState(null), [error, setError] = useState(''), [refreshError, setRefreshError] = useState(''), [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0), [search, setSearch] = useState(''), [selected, setSelected] = useState(null);
    const [tab, setTab] = useState(connection.querySupported ? 'preview' : 'columns'), [copied, setCopied] = useState(false);
    useEffect(() => {
      let current = true; setLoading(true); setError('');
      api.schema(connection.id).then(value => { if (current) { setData(value); const firstSchema = value.schemas.find(schema => schema.tables.length); setSelected(previous => previous && value.schemas.some(schema => schema.name === previous.schema && schema.tables.some(table => tableId(table) === previous.id)) ? previous : firstSchema ? { schema: firstSchema.name, id: tableId(firstSchema.tables[0]) } : null); } }).catch(err => { if (current) setError(err.message); }).finally(() => { if (current) setLoading(false); });
      return () => { current = false; };
    }, [api, connection.id, revision]);
    async function refresh() { if (busy) return; setBusy(true); setRefreshError(''); try { const result = await onRefresh(connection); if (result?.status === 'succeeded') setRevision(value => value + 1); else setRefreshError(result?.error?.message ?? '结构刷新失败，请稍后重试。'); } catch (err) { setRefreshError(err.message); } finally { setBusy(false); } }
    const selectedSchema = data?.schemas.find(schema => schema.name === selected?.schema), table = selectedSchema?.tables.find(item => tableId(item) === selected?.id);
    const schemas = (data?.schemas ?? []).map(schema => ({ ...schema, tables: schema.tables.filter(item => `${schema.name}.${item.name}`.toLowerCase().includes(search.toLowerCase())) })).filter(schema => schema.tables.length);
    return h(Dialog, { title: connection.name, subtitle: '数据库表、字段与数据预览', onClose, busy, className: 'ds-schema-dialog' },
      h('div', { className: 'ds-schema-toolbar' }, h('span', null, data?.refreshedAt ? `最近刷新 ${dateTime(data.refreshedAt)} · ${count(data.tableCount)} 张表` : '尚未读取结构'), h('button', { className: 'ds-button', onClick: refresh, disabled: busy || loading }, h(Icon, { name: 'refresh', size: 14 }), busy ? '刷新中…' : '刷新结构')),
      refreshError && h('p', { className: 'ds-error ds-schema-refresh-error', role: 'alert' }, refreshError),
      loading ? h('p', { className: 'ds-loading', role: 'status' }, '正在读取数据库结构…') : error ? h(LoadError, { message: error, onRetry: () => setRevision(value => value + 1) }) : !data?.schemas.length ? h(Empty, { title: data?.refreshedAt ? '未发现可访问的数据表' : '尚无结构快照' }, data?.refreshedAt ? '检查连接的数据库、Schema 和角色权限。' : '点击“刷新结构”，读取数据库中的表与字段。') : h('div', { className: 'ds-schema-body' },
        h('aside', { className: 'ds-schema-tree', 'aria-label': '数据库表目录' }, h('div', { className: 'ds-schema-database' }, h(Icon, { name: 'database', size: 15 }), data.database || '数据库'), h(Search, { label: '搜索数据库表', placeholder: '搜索表', value: search, onChange: setSearch }), ...schemas.map(schema => h('details', { key: schema.name, open: true }, h('summary', null, schema.name, h('small', null, schema.tables.length)), ...schema.tables.map(item => h('button', { key: tableId(item), className: 'ds-schema-table-button', 'aria-current': selected?.schema === schema.name && selected?.id === tableId(item) ? 'true' : undefined, onClick: () => setSelected({ schema: schema.name, id: tableId(item) }) }, h(Icon, { name: 'table', size: 14 }), h('span', null, item.name, schema.tables.filter(candidate => candidate.name === item.name).length > 1 && h('small', null, item.physicalName || item.datasetId)))))), !schemas.length && h('p', { className: 'ds-muted ds-tree-empty' }, '没有匹配的数据表')),
        h('main', { className: 'ds-schema-detail' }, table ? h(React.Fragment, null,
          h('div', { className: 'ds-breadcrumb' }, [data.database, selected.schema].filter(Boolean).join(' / ')),
          h('h3', null, h(Icon, { name: 'table', size: 19 }), table.name), h('p', { className: 'ds-muted' }, `${table.type === 'VIEW' ? '视图' : '数据表'} · ${count(table.columns.length)} 个字段`),
          h('div', { className: 'ds-physical-table' }, h('span', null, 'SQL 表名'), h('code', null, `${selected.schema}.${table.physicalName || table.name}`), h('button', { className: 'ds-button', onClick: async () => { try { await navigator.clipboard.writeText(tableSql(connection, data.database, selected.schema, table)); setCopied(true); } catch { setCopied(false); } } }, copied ? '已复制 SQL' : '复制 SQL')),
          h('div', { className: 'ds-schema-tabs', role: 'tablist', 'aria-label': '数据表信息' }, h('button', { role: 'tab', 'aria-selected': tab === 'preview', disabled: !connection.querySupported, onClick: () => setTab('preview') }, '预览'), h('button', { role: 'tab', 'aria-selected': tab === 'columns', onClick: () => setTab('columns') }, `字段（${count(table.columns.length)}）`), h('span', { className: 'ds-footer-spacer' }), h('button', { className: 'ds-button', disabled: !connection.querySupported, onClick: () => onQuery(connection, tableSql(connection, data.database, selected.schema, table)) }, 'SQL 查询')),
          connection.querySupported && h('div', { hidden: tab !== 'preview' }, h(TablePreview, { key: `${selected.schema}:${selected.id}`, api, connection, database: data.database, schema: selected.schema, table, onJobChanged, onOpenDataset, onCreateModel })),
          h('div', { hidden: tab !== 'columns', className: 'ds-table-wrap' }, h('table', { className: 'ds-table ds-columns-table' }, h('thead', null, h('tr', null, h('th', null, '字段名称'), h('th', null, '类型'), h('th', null, '允许空值'))), h('tbody', null, ...table.columns.map((column, index) => h('tr', { key: `${column.name}-${index}` }, h('td', null, column.name), h('td', null, h('code', null, column.type)), h('td', null, column.nullable === true ? '是' : column.nullable === false ? '否' : '—'))))))) : h(Empty, { icon: 'table', title: '选择数据表查看字段' }))));
  }

  function QueryHistory({ items, loading, error, onReload, onOpen, onCancel }) {
    const [search, setSearch] = useState(''), [status, setStatus] = useState('all');
    const shown = items.filter(item => `${item.connectionName} ${item.kind} ${item.table?.name || item.input?.table?.name || ''} ${item.error?.message || ''}`.toLowerCase().includes(search.trim().toLowerCase()) && (status === 'all' || (status === 'active' ? activeQuery(item) : status === item.status)));
    return h('section', { className: 'ds-section', 'data-section': 'queries', 'aria-label': '查询记录' },
      h('div', { className: 'ds-section-heading' }, h('div', null, h('h2', null, '查询记录'), h('p', null, '查看当前工作区的表预览与 SQL 查询，继续打开结果或取消任务。')), h('button', { className: 'ds-button', onClick: onReload, disabled: loading }, h(Icon, { name: 'refresh', size: 14 }), '重新加载')),
      h('div', { className: 'ds-tools' }, h(Search, { label: '搜索查询记录', placeholder: '搜索连接或表名', value: search, onChange: setSearch }), h('select', { 'aria-label': '筛选查询状态', value: status, onChange: event => setStatus(event.target.value) }, ...[['all', '全部状态'], ['active', '执行中'], ['succeeded', '已完成'], ['failed', '失败'], ['cancelled', '已取消'], ['interrupted', '已中断']].map(([value, label]) => h('option', { key: value, value }, label))), h('span', { className: 'ds-result-count' }, `${shown.length} 条记录`)),
      loading && h('p', { className: 'ds-loading', role: 'status' }, '正在加载查询记录…'), error && h(LoadError, { message: error, onRetry: onReload }),
      !error && !!shown.length && h('div', { className: 'ds-table-wrap' }, h('table', { className: 'ds-table ds-query-history-table', 'aria-label': '查询记录' }, h('thead', null, h('tr', null, ...['数据连接 / 任务', '状态', '开始时间', '耗时', '结果', '操作'].map(label => h('th', { key: label }, label)))), h('tbody', null, ...shown.map(item => h('tr', { key: item.id },
        h('td', null, h('strong', null, item.connectionName), h('small', { className: 'ds-table-subline' }, item.kind === 'preview' ? `表预览${item.table?.name || item.input?.table?.name ? ` · ${item.table?.name || item.input.table.name}` : ''}` : 'SQL 查询')),
        h('td', null, h(Badge, { status: item.status })), h('td', null, dateTime(item.startedAt || item.createdAt)), h('td', null, elapsed(item)),
        h('td', null, item.status === 'succeeded' ? `${count(item.rowCount)} 行${item.truncated || Number(item.input?.offset || 0) > 0 ? ' · 部分结果' : ''}` : item.error?.message ? h('span', { className: 'ds-history-error' }, item.error.message) : '—'),
        h('td', null, h('div', { className: 'ds-row-actions' }, h('button', { onClick: () => onOpen(item), 'aria-label': `打开查询 ${item.connectionName} ${item.id}` }, '打开'), activeQuery(item) && h('button', { disabled: item.status === 'cancelling', onClick: () => onCancel(item) }, item.status === 'cancelling' ? '正在取消…' : '取消执行')))))))),
      !loading && !error && !shown.length && h(Empty, { icon: 'clock', title: search || status !== 'all' ? '没有匹配的查询记录' : '暂无查询记录' }, '选择数据连接执行预览或 SQL 查询，任务和结果会保留在这里。'));
  }

  return function DataSources({ projectId, workspaceName, onBack, onSemanticProjects, onOpenSemanticProject, onOpenDataset, onCreateModel }) {
    const api = useMemo(() => new DataSourcesClient(projectId), [projectId]);
    const [connections, setConnections] = useState([]), [history, setHistory] = useState([]), [projects, setProjects] = useState([]), [queries, setQueries] = useState([]);
    const [loading, setLoading] = useState({ connections: true, history: true, projects: true, queries: true }), [errors, setErrors] = useState({});
    const [connectionSearch, setConnectionSearch] = useState(''), [historySearch, setHistorySearch] = useState(''), [historyStatus, setHistoryStatus] = useState('all'), [projectSearch, setProjectSearch] = useState('');
    const [modal, setModal] = useState(null), [job, setJob] = useState(null), [notice, setNotice] = useState(null), [activeSection, setActiveSection] = useState('connections');
    const mainRef = useRef(null), generation = useRef(0), jobGuard = useRef(false), currentApi = useRef(api), mounted = useRef(true);
    currentApi.current = api;
    async function loadPart(part, current = generation.current) {
      setLoading(value => ({ ...value, [part]: true })); setErrors(value => ({ ...value, [part]: '' }));
      try {
        const data = await (part === 'connections' ? api.connections() : part === 'history' ? api.history() : part === 'queries' ? api.queries() : api.semanticProjects());
        if (current !== generation.current) return;
        (part === 'connections' ? setConnections : part === 'history' ? setHistory : part === 'queries' ? setQueries : setProjects)(data);
      } catch (err) { if (current === generation.current) setErrors(value => ({ ...value, [part]: err.message })); }
      finally { if (current === generation.current) setLoading(value => ({ ...value, [part]: false })); }
    }
    useEffect(() => {
      const current = ++generation.current;
      mounted.current = true; setConnections([]); setHistory([]); setProjects([]); setQueries([]); setModal(null); setNotice(null);
      for (const part of ['connections', 'history', 'projects', 'queries']) loadPart(part, current);
      return () => { mounted.current = false; generation.current++; };
    }, [api]);
    const hasActiveQueries = queries.some(activeQuery);
    useEffect(() => {
      if (!hasActiveQueries) return;
      const controller = new AbortController(); let current = true, timer;
      async function poll() {
        try { const items = await api.queries({ signal: controller.signal }); if (current) { setQueries(items); setErrors(value => ({ ...value, queries: '' })); } }
        catch (err) { if (current) setErrors(value => ({ ...value, queries: err.message })); }
        if (current) timer = setTimeout(poll, 1000);
      }
      timer = setTimeout(poll, 1000);
      return () => { current = false; clearTimeout(timer); controller.abort(); };
    }, [api, hasActiveQueries]);
    function queryChanged(value) {
      if (!mounted.current || api !== currentApi.current) return;
      const metadata = jobMetadata(value);
      setQueries(previous => [metadata, ...previous.filter(item => item.id !== value.id)].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 100));
    }
    async function cancelFromHistory(value) {
      try { queryChanged(await api.cancelQuery(value.id)); }
      catch (err) { if (mounted.current && api === currentApi.current) setNotice({ success: false, text: err.message }); }
    }
    const openQuery = (connection, sql = '') => setModal({ type: 'query', connection, sql });
    const openJob = value => setModal({ type: 'query', connection: connections.find(item => item.id === value.connectionId) ?? { id: value.connectionId, name: value.connectionName, provider: value.provider, querySupported: false }, queryJob: value });
    const openDataset = onOpenDataset ? value => { setModal(null); onOpenDataset(value); } : undefined;
    const createModel = onCreateModel ? value => { setModal(null); onCreateModel(value); } : undefined;
    useEffect(() => {
      const root = mainRef.current;
      if (!root || !globalThis.IntersectionObserver) return;
      const observer = new IntersectionObserver(entries => { const visible = entries.filter(entry => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top); if (visible[0]) setActiveSection(visible[0].target.dataset.section); }, { root, rootMargin: '0px 0px -65% 0px', threshold: 0 });
      root.querySelectorAll('[data-section]').forEach(node => observer.observe(node));
      return () => observer.disconnect();
    }, []);
    async function act(connection, action) {
      if (jobGuard.current) return null;
      const current = generation.current;
      jobGuard.current = true; setJob({ id: connection.id, action }); setNotice(null);
      try {
        const result = await (action === 'test' ? api.test({ id: connection.id }) : api.refresh(connection.id));
        if (current !== generation.current) return null;
        const success = action === 'test' ? result.success : result.status === 'succeeded';
        setNotice({ success, text: success ? action === 'test' ? `“${connection.name}”连接测试通过。` : `“${connection.name}”结构已刷新，共 ${count(result.tableCount)} 张表。` : result.error?.message ?? (action === 'test' ? '连接测试失败。' : '结构刷新失败。') });
        await Promise.all([loadPart('connections', current), ...(action === 'refresh' ? [loadPart('history', current)] : [])]);
        return result;
      } catch (err) { if (current === generation.current) { setNotice({ success: false, text: err.message }); await Promise.all([loadPart('connections', current), ...(action === 'refresh' ? [loadPart('history', current)] : [])]); } return { status: 'failed', success: false, error: { message: err.message } }; }
      finally { jobGuard.current = false; if (current === generation.current) setJob(null); }
    }
    const navigate = section => { setActiveSection(section); mainRef.current?.querySelector(`[data-section="${section}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    const match = (text, search) => text.toLowerCase().includes(search.trim().toLowerCase());
    const shownConnections = connections.filter(item => match(`${item.name} ${item.provider} ${item.description ?? ''} ${item.config.database ?? ''}`, connectionSearch));
    const shownHistory = history.filter(item => match(`${item.connectionName} ${item.provider} ${item.error?.message ?? ''}`, historySearch) && (historyStatus === 'all' || item.status === historyStatus));
    const shownProjects = projects.filter(item => match(`${item.name} ${item.description ?? ''}`, projectSearch));
    const sectionTitle = (title, description, button) => h('div', { className: 'ds-section-heading' }, h('div', null, h('h2', null, title), h('p', null, description)), button);
    const actionButton = (label, onClick, icon, disabled = false, primary = false) => h('button', { className: `ds-button${primary ? ' primary' : ''}`, onClick, disabled }, icon && h(Icon, { name: icon, size: 14 }), label);
    return h('div', { className: 'data-sources' }, h('style', null, css),
      h('header', { className: 'ds-page-header' }, h('div', { className: 'ds-page-breadcrumb' }, h('button', { onClick: onBack, disabled: !!job }, h(Icon, { name: 'back', size: 16 }), '数据浏览器'), h('span', { 'aria-hidden': true }, '/'), h('strong', null, '数据源')), h('span', { className: 'ds-workspace' }, workspaceName || '当前工作区')),
      h('div', { className: 'ds-layout' }, h('nav', { className: 'ds-navigation', 'aria-label': '数据源设置' }, h('div', { className: 'ds-navigation-label' }, '工作区设置'), ...[['connections', 'database', '数据连接'], ['realtime', 'refresh', '实时数据测试'], ['refreshes', 'clock', '结构刷新记录'], ['queries', 'table', '查询记录'], ['projects', 'model', '语义项目']].map(([id, icon, label]) => h('button', { key: id, 'aria-current': activeSection === id ? 'location' : undefined, onClick: () => navigate(id) }, h(Icon, { name: icon }), label))),
        h('main', { className: 'ds-main', ref: mainRef }, h('div', { className: 'ds-content' }, h('div', { className: 'ds-page-intro' }, h('h1', null, '数据源'), h('p', null, '管理工作区的数据连接、结构同步与语义项目。')),
          notice && h('div', { role: notice.success ? 'status' : 'alert', className: `ds-notice ${notice.success ? 'success' : 'failure'}` }, h('span', null, notice.text), h('button', { className: 'ds-icon-button', 'aria-label': '关闭提示', onClick: () => setNotice(null) }, h(Icon, { name: 'close', size: 15 }))),
          h('section', { className: 'ds-section', 'data-section': 'connections', 'aria-label': '数据连接' }, sectionTitle('数据连接', '连接数据库，集中管理可供分析的数据。', actionButton('添加连接', () => setModal({ type: 'chooser' }), 'plus', !!job, true)),
            h('div', { className: 'ds-tools' }, h(Search, { label: '搜索数据连接', placeholder: '搜索连接', value: connectionSearch, onChange: setConnectionSearch }), h('span', { className: 'ds-result-count' }, `${connections.length} 个连接`), actionButton('重新加载', () => loadPart('connections'), 'refresh', loading.connections || !!job)),
            loading.connections && h('p', { className: 'ds-loading', role: 'status' }, '正在加载数据连接…'), errors.connections && h(LoadError, { message: errors.connections, onRetry: () => loadPart('connections') }),
            !errors.connections && !!shownConnections.length && h('div', { className: 'ds-table-wrap' }, h('table', { className: 'ds-table ds-connections-table', 'aria-label': '数据连接' }, h('thead', null, h('tr', null, ...['名称', '类型', '状态', '最近结构刷新', '操作'].map(label => h('th', { key: label }, label)))), h('tbody', null, ...shownConnections.map(connection => h('tr', { key: connection.id }, h('td', null, h('div', { className: 'ds-connection-name' }, h(ProviderIcon, { provider: connection.provider }), h('div', null, h('strong', null, connection.name), h('small', null, connection.description || connection.config.database || '—')))), h('td', null, h('span', null, connection.provider === 'snowflake' ? 'Snowflake' : 'PostgreSQL'), connection.builtin && h('small', { className: 'ds-table-subline' }, '工作区内置')), h('td', null, h(Badge, { status: connection.status }), connection.lastTestAt && h('small', { className: 'ds-table-subline' }, dateTime(connection.lastTestAt))), h('td', null, dateTime(connection.lastRefreshAt), connection.lastRefreshAt && h('small', { className: 'ds-table-subline' }, `${count(connection.tableCount)} 张表`)), h('td', null, h('div', { className: 'ds-row-actions' }, h('button', { onClick: () => setModal({ type: 'schema', connection }), disabled: !!job }, '查看结构'), h('button', { disabled: !!job || !connection.querySupported, onClick: () => openQuery(connection) }, '查询数据'), h('button', { disabled: !!job, onClick: () => act(connection, 'test') }, job?.id === connection.id && job.action === 'test' ? '测试中…' : '测试连接'), h('button', { disabled: !!job, onClick: () => act(connection, 'refresh') }, job?.id === connection.id && job.action === 'refresh' ? '刷新中…' : '刷新结构'), connection.provider === 'postgresql' && connection.config.databaseCreationEnabled === true && h('button', { disabled: !!job, onClick: () => setModal({ type: 'createDatabase', connection }) }, '新建数据库'), !connection.readOnly && h('button', { disabled: !!job, onClick: () => setModal({ type: 'edit', connection }) }, '编辑')))))))),
            !loading.connections && !errors.connections && !shownConnections.length && h(Empty, { title: connectionSearch ? '没有匹配的数据连接' : '添加第一个数据连接' }, connectionSearch ? '尝试其他连接名称或数据库名称。' : '选择数据平台并填写连接信息。')),
          h(RealtimeSources,{api,connections,onQuery:openQuery,projects,onOpenSemanticProject}),
          h('section', { className: 'ds-section', 'data-section': 'refreshes' }, sectionTitle('结构刷新记录', '查看数据库表与字段的同步结果。', actionButton('重新加载', () => loadPart('history'), 'refresh', loading.history || !!job)),
            h('div', { className: 'ds-tools' }, h(Search, { label: '搜索结构刷新记录', placeholder: '搜索连接或错误信息', value: historySearch, onChange: setHistorySearch }), h('select', { 'aria-label': '筛选刷新状态', value: historyStatus, onChange: event => setHistoryStatus(event.target.value) }, h('option', { value: 'all' }, '全部状态'), h('option', { value: 'succeeded' }, '成功'), h('option', { value: 'failed' }, '失败')), h('span', { className: 'ds-result-count' }, `${shownHistory.length} 条记录`)),
            loading.history && h('p', { className: 'ds-loading', role: 'status' }, '正在加载刷新记录…'), errors.history && h(LoadError, { message: errors.history, onRetry: () => loadPart('history') }),
            !errors.history && !!shownHistory.length && h('div', { className: 'ds-table-wrap' }, h('table', { className: 'ds-table ds-history-table', 'aria-label': '结构刷新记录' }, h('thead', null, h('tr', null, ...['数据连接', '状态', '开始时间', '耗时', '刷新结果'].map(label => h('th', { key: label }, label)))), h('tbody', null, ...shownHistory.map(item => h('tr', { key: item.id }, h('td', null, h('strong', null, item.connectionName)), h('td', null, h(Badge, { status: item.status })), h('td', null, dateTime(item.startedAt)), h('td', null, item.durationMs == null ? '—' : `${(item.durationMs / 1000).toFixed(1)} 秒`), h('td', { className: item.status === 'failed' ? 'ds-history-error' : '' }, item.status === 'succeeded' ? `${count(item.schemaCount)} 个 Schema · ${count(item.tableCount)} 张表` : item.error?.message ?? '—')))))),
            !loading.history && !errors.history && !shownHistory.length && h(Empty, { icon: 'clock', title: historySearch || historyStatus !== 'all' ? '没有匹配的刷新记录' : '暂无结构刷新记录' }, historySearch || historyStatus !== 'all' ? '调整搜索内容或状态筛选。' : '对数据连接执行“刷新结构”后，可在这里查看结果。')),
          h(QueryHistory, { items: queries, loading: loading.queries, error: errors.queries, onReload: () => loadPart('queries'), onOpen: openJob, onCancel: cancelFromHistory }),
          h('section', { className: 'ds-section', 'data-section': 'projects' }, sectionTitle('语义项目', '以业务语义组织模型，统一分析中的维度与指标。', onSemanticProjects && actionButton('创建语义项目', () => onSemanticProjects({ create: true }), 'plus', !!job)),
            h('div', { className: 'ds-tools' }, h(Search, { label: '搜索数据源语义项目', placeholder: '搜索语义项目', value: projectSearch, onChange: setProjectSearch }), h('span', { className: 'ds-result-count' }, `${projects.length} 个项目`)),
            loading.projects && h('p', { className: 'ds-loading', role: 'status' }, '正在加载语义项目…'), errors.projects && h(LoadError, { message: errors.projects, onRetry: () => loadPart('projects') }),
            !errors.projects && !!shownProjects.length && h('div', { className: 'ds-table-wrap' }, h('table', { className: 'ds-table ds-projects-table', 'aria-label': '语义项目' }, h('thead', null, h('tr', null, ...['项目名称', '数据源', '说明', '模型', ''].map((label, i) => h('th', { key: i, 'aria-label': i === 4 ? '打开项目' : undefined }, label)))), h('tbody', null, ...shownProjects.map(project => h('tr', { key: project.id }, h('td', null, h('button', { className: 'ds-project-link', disabled: !onOpenSemanticProject || !!job, onClick: () => onOpenSemanticProject(project) }, h(Icon, { name: 'model', size: 17 }), project.name)), h('td', null, project.sourceLabel || '待绑定数据源'), h('td', { className: 'ds-project-description' }, project.description || '暂无说明'), h('td', null, `${count(project.modelCount)} 个模型`), h('td', null, h('button', { className: 'ds-icon-button', 'aria-label': `打开语义项目 ${project.name}`, disabled: !onOpenSemanticProject || !!job, onClick: () => onOpenSemanticProject(project) }, h(Icon, { name: 'arrow', size: 16 }))))))),
            !loading.projects && !errors.projects && !shownProjects.length && h(Empty, { icon: 'model', title: projectSearch ? '没有匹配的语义项目' : '暂无语义项目' }, projectSearch ? '尝试其他项目名称。' : '创建语义项目，将相关的模型组织在一起。'))))),
      modal?.type === 'chooser' && h(ProviderChooser, { builtin: connections.find(connection => connection.builtin), onChoose: provider => setModal({ type: 'edit',provider }), onBuiltin: connection => setModal({ type: 'schema', connection }), onClose: () => setModal(null) }),
      modal?.type === 'createDatabase' && h(CreateDatabaseDialog, {key:modal.connection.id,api,connection:modal.connection,onClose:()=>setModal(null),onCreated:result=>{setModal(null);setNotice({success:true,text:`数据库“${result.database??result.target?.database}”已创建并加入当前工作区，可以在对话中指定它导入表格。`});loadPart('connections');}}),
      modal?.type === 'edit' && h(ConnectionDialog, { key: modal.connection?.id ?? modal.provider ?? 'new', api, provider:modal.provider??modal.connection?.provider, connection: modal.connection, onClose: () => setModal(null), onSaved: () => { setModal(null); setNotice({ success: true, text: '连接配置已保存。可测试连接并刷新数据库结构。' }); loadPart('connections'); } }),
      modal?.type === 'schema' && h(SchemaDialog, { api, connection: modal.connection, onClose: () => setModal(null), onRefresh: connection => act(connection, 'refresh'), onQuery: openQuery, onJobChanged: queryChanged, onOpenDataset: openDataset, onCreateModel: createModel }),
      modal?.type === 'query' && h(QueryDialog, { key: modal.queryJob?.id || modal.connection.id, api, connection: modal.connection, initialJob: modal.queryJob, initialSql: modal.sql, onClose: () => setModal(null), onJobChanged: queryChanged, onOpenDataset: openDataset, onCreateModel: createModel })));
  };
}
