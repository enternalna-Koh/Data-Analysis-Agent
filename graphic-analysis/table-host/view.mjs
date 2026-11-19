/** Framework bridge: the host supplies its own React. The SDK has no React dependency. */
let sdkPromise, sdkAttempt = 0;
export function loadTableSdk() {
  sdkPromise ??= import(/* @vite-ignore */ '/features/graphic-analysis/table-sdk.js' + (sdkAttempt++ ? `?retry=${Date.now()}` : '')).catch(error => { sdkPromise = null; throw error; });
  return sdkPromise;
}

/** Failed snapshots never poison later valid updates or leave a broken SDK instance mounted. */
export function applyTableSnapshot(state, snapshot) {
  if (!state.sdk || !state.element) return false;
  try {
    // A previous failure hides the SDK surface while showing native fallback.
    // Restore its measured box before create/update; React clears the error next.
    if (state.element.style) state.element.style.display = '';
    if (state.handle) state.handle.update(snapshot);
    else state.handle = state.sdk.createTable(state.element, snapshot, state.options);
    return true;
  } catch (error) {
    try { state.handle?.dispose(); } catch { /* retain the original rendering error */ }
    state.handle = null;
    if (state.element.style) state.element.style.display = 'none';
    throw error;
  }
}

export function createTableView(React, loadSdk = loadTableSdk) {
  const { createElement: h, useEffect, useRef, useState } = React;
  return function TableView({ snapshot, height = 340, testId, onEvent, module = 'list', fallback }) {
    const element = useRef(null), table = useRef({ sdk: null, element: null, handle: null, options: null }), latest = useRef(snapshot), callback = useRef(onEvent);
    latest.current = snapshot; callback.current = onEvent;
    const [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
    const update = value => {
      table.current.element = element.current;
      table.current.options = { module, onEvent: event => callback.current?.(event) };
      try { if (applyTableSnapshot(table.current, value)) setError(''); }
      catch (e) { setError(e.message); }
    };
    useEffect(() => {
      let cancelled = false;
      setError('');
      loadSdk().then(sdk => {
        if (cancelled) return;
        table.current.sdk = sdk;
        update(latest.current);
      }).catch(e => { if (!cancelled) setError(e.message); });
      return () => { cancelled = true; table.current.handle?.dispose(); table.current.handle = null; table.current.sdk = null; };
    }, [attempt, module]);
    useEffect(() => { update(snapshot); }, [snapshot]);
    return h('div', { 'data-testid': testId, style: { minWidth: 0, width: '100%' } },
      error && h('div', { role: 'alert', style: { padding: 8 } }, '表格未能加载。', h('button', { type: 'button', onClick: () => setAttempt(x => x + 1) }, '重试')),
      h('div', { ref: element, style: { height, minHeight: 120, ...(error ? { display: 'none' } : {}) } }),
      error && (fallback ?? (module === 'list' && h('div', { style: { overflow: 'auto', maxHeight: 340 } }, h('table', { 'aria-label': snapshot.label },
        h('thead', null, h('tr', null, snapshot.columns.map(c => h('th', { key: c.key }, c.label ?? c.key)))),
        h('tbody', null, snapshot.rows.map((row, index) => h('tr', { key: index }, snapshot.columns.map(c => h('td', { key: c.key }, row[c.key] == null ? '—' : typeof row[c.key] === 'object' ? JSON.stringify(row[c.key]) : String(row[c.key])))))))))));
  };
}

export function readTablePreference(scope) {
  try { return localStorage.getItem(`analysis.table.${scope}`) !== 'native'; } catch { return true; }
}
export function writeTablePreference(scope, enabled) {
  try { localStorage.setItem(`analysis.table.${scope}`, enabled ? 'vtable' : 'native'); } catch { /* storage is optional */ }
}
