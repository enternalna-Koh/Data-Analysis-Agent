import { capabilities, validateSnapshot, displayRows, loadedTsv } from './core/contracts.mjs';
import { mountList } from './modules/list/engine.mjs';
import { mountPivot } from './modules/pivot/engine.mjs';
import { pivotAsTable } from './modules/pivot/model.mjs';
import {pivotBodyEvent} from './modules/pivot/events.mjs';
export { capabilities };

const css = `:host{display:block;height:100%;min-height:120px;font:13px/1.5 system-ui,sans-serif;color:var(--table-fg,#18181b);background:var(--table-bg,#fff)}*{box-sizing:border-box}.root{height:100%;display:flex;flex-direction:column;min-width:0}.bar{display:flex;align-items:center;gap:8px;min-height:34px;padding:3px 6px;flex-wrap:wrap}.bar span{margin-right:auto;font-size:12px;opacity:.75}.bar button{font:inherit;color:inherit;background:transparent;border:1px solid var(--table-border,#ddd);border-radius:5px;padding:2px 8px;cursor:pointer}.bar button:focus-visible{outline:2px solid #2563eb}.body{position:relative;flex:1;min-height:0}.canvas{position:absolute;inset:0}.text{height:100%;overflow:auto;border:1px solid var(--table-border,#ddd)}table{border-collapse:collapse;min-width:100%}td,th{border:1px solid var(--table-border,#ddd);padding:6px 10px;text-align:left;white-space:pre-wrap;min-width:100px}th{position:sticky;top:0;background:var(--table-bg,#fff)}.status{position:absolute;inset:40px 0 0;display:flex;align-items:center;justify-content:center;pointer-events:none}.error{color:#b91c1c;font-size:12px;padding:4px 8px}[hidden]{display:none!important}`;

/** Synchronous mount; callers may lazy-load this module. Owns only its container child. */
export function createTable(container, initial, { module = 'list', onEvent = () => {} } = {}) {
  const implementation = { list: { prepare: validateSnapshot, mount: mountList }, pivot: { prepare: pivotAsTable, mount: mountPivot } }[module];
  if (!implementation) throw new Error(`TABLE_MODULE_UNSUPPORTED: ${module}`);
  let source = initial, snapshot = implementation.prepare(initial), values = displayRows(snapshot), disposed = false, engine, textMode = false;
  const doc = container.ownerDocument, host = doc.createElement('div');
  host.style.height = '100%'; host.dataset.tableSdk = module;
  const shadow = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style'); style.textContent = css;
  const root = doc.createElement('div'); root.className = 'root';
  const bar = doc.createElement('div'); bar.className = 'bar';
  const count = doc.createElement('span'), copy = doc.createElement('button'), toggle = doc.createElement('button');
  copy.textContent = '复制当前数据'; toggle.textContent = '文本视图'; copy.type = toggle.type = 'button';
  const body = doc.createElement('div'); body.className = 'body';
  const canvas = doc.createElement('div'); canvas.className = 'canvas';
  const text = doc.createElement('div'); text.className = 'text'; text.hidden = true;
  const status = doc.createElement('div'); status.className = 'status'; status.setAttribute('role', 'status');
  const error = doc.createElement('div'); error.className = 'error'; error.setAttribute('role', 'alert'); error.hidden = true;
  const hierarchy = doc.createElement('details'); hierarchy.style.cssText = 'max-height:110px;overflow:auto;font-size:12px;padding:0 6px'; hierarchy.hidden = module !== 'pivot';
  bar.append(count, copy, toggle); body.append(canvas, text, status); root.append(bar, error, hierarchy, body); shadow.append(style, root); container.append(host);
  const emit = event => { if (!disposed) onEvent(event); };
  function textTable() {
    text.replaceChildren();
    if (!textMode) return;
    const table = doc.createElement('table'); table.setAttribute('aria-label', snapshot.label ?? '数据表格');
    const head = table.createTHead().insertRow();
    for (const c of snapshot.columns) { const th = doc.createElement('th'); th.scope = 'col'; th.textContent = c.label ?? c.key; head.append(th); }
    const tbody = table.createTBody();
    for (const [rowIndex,row] of values.entries()) { const tr = tbody.insertRow(); for (const [columnIndex,value] of row.entries()) {
      const cell=tr.insertCell();
      const event=module==='pivot'&&source.cellDrilldown?pivotBodyEvent(source,rowIndex,columnIndex-source.rowLevels.length):null;
      if(event){const button=doc.createElement('button');button.type='button';button.textContent=value;button.setAttribute('aria-label',`查看组成数据：${value}`);button.style.cssText='font:inherit;color:inherit;background:transparent;border:0;cursor:pointer;text-decoration:underline';button.onclick=()=>emit(event);cell.append(button);}
      else if(module==='list'&&snapshot.rowDetails===true){
        const column=snapshot.columns[columnIndex],event={type:'cell-click',columnKey:column.key,rowIndex:rowIndex+(snapshot.offset??0),value:snapshot.rows[rowIndex]?.[column.key]};
        const button=doc.createElement('button');button.type='button';button.textContent=value;button.disabled=Boolean(snapshot.loading);button.setAttribute('aria-label',`查看第 ${event.rowIndex+1} 行原始记录：${column.label??column.key}`);button.style.cssText='font:inherit;color:inherit;background:transparent;border:0;cursor:pointer;text-align:inherit;text-decoration:underline';button.onclick=()=>{if(!button.disabled)emit(event);};cell.append(button);
      }
      else cell.textContent=value;
    } }
    text.append(table);
  }
  function presentation() {
    const dark = snapshot.theme === 'dark';
    host.style.setProperty('--table-bg', dark ? '#18181b' : '#fff'); host.style.setProperty('--table-fg', dark ? '#e4e4e7' : '#18181b'); host.style.setProperty('--table-border', dark ? '#3f3f46' : '#ddd');
    host.setAttribute('aria-label', snapshot.label ?? '数据表格'); host.setAttribute('aria-busy', String(Boolean(snapshot.loading)));
    bar.hidden = snapshot.showToolbar === false;
    host.style.minHeight = snapshot.showToolbar === false ? '0' : '';
    count.textContent = `${snapshot.rows.length} 行 · ${snapshot.columns.length} 列${snapshot.scopeLabel ? ' · ' + snapshot.scopeLabel : ''}`;
    copy.disabled = Boolean(snapshot.loading) || !values.length;
    status.textContent = snapshot.loading ? '正在加载…' : values.length ? '' : '暂无数据';
    status.hidden = textMode || (!snapshot.loading && values.length > 0);
    if (module === 'pivot') {
      const summary = doc.createElement('summary'); summary.textContent = '展开与收起'; hierarchy.replaceChildren(summary);
      let actions = 0;
      for (const axis of ['row', 'column']) {
        const visit = (nodes, path = []) => nodes.forEach(node => {
          const labels = [...path, node.label];
          if (typeof node.expanded === 'boolean') {
            actions++;
            const button = doc.createElement('button'); button.type = 'button'; button.disabled = Boolean(snapshot.loading);
            button.textContent = `${node.expanded ? '收起' : '展开'} ${axis === 'row' ? '行' : '列'}：${labels.join(' / ')}`;
            button.setAttribute('aria-expanded', String(node.expanded)); button.style.cssText = 'margin:4px;padding:3px 8px;font:inherit;color:inherit;background:transparent;border:1px solid var(--table-border,#ddd);border-radius:4px';
            button.onclick = () => emit({ type: 'pivot-toggle', axis, nodeId: node.id }); hierarchy.append(button);
          }
          if (node.children?.length) visit(node.children, labels);
        });
        visit(source[`${axis}Headers`]);
      }
      hierarchy.hidden = !actions;
    }
    textTable();
  }
  function showText(value) {
    textMode = value; text.hidden = !value; canvas.hidden = value; toggle.textContent = value ? '表格视图' : '文本视图';
    presentation(); if (!value) engine?.resize();
  }
  function fail(e) { console.error('[table-sdk]', e); error.hidden = false; error.textContent = '表格加载失败，已显示文本数据。'; toggle.disabled = true; engine?.dispose(); engine = undefined; showText(true); emit({ type: 'error', message: String(e.message ?? e) }); }
  toggle.addEventListener('click', () => showText(!textMode));
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(loadedTsv(snapshot.columns, values)); if (!disposed) { copy.textContent = '已复制'; emit({ type: 'copied', scope: 'loaded' }); } }
    catch { if (!disposed) { showText(true); error.hidden = false; error.textContent = '无法访问剪贴板，可在文本视图中选择并复制。'; } }
  });
  presentation();
  try { engine = implementation.mount(canvas, source, values, emit); host.dataset.tableEngine = 'vtable'; }
  catch (e) { fail(e); }
  let frame;
  const resize = () => { if (disposed || textMode) return; cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { if (!disposed) engine?.resize(); }); };
  const observer = new ResizeObserver(resize); observer.observe(body);
  return {
    update(next) {
      if (disposed) throw new Error('TABLE_DISPOSED');
      const prepared = implementation.prepare(next), nextValues = displayRows(prepared);
      source = next; snapshot = prepared; values = nextValues; copy.textContent = '复制当前数据'; presentation();
      try { engine?.update(source, values); } catch (e) { fail(e); }
    },
    getViewState() { return { module, renderer: textMode ? 'text' : 'vtable', rowCount: values.length, offset: snapshot.offset ?? 0, ...engine?.state() }; },
    resize,
    dispose() { if (disposed) return; disposed = true; observer.disconnect(); cancelAnimationFrame(frame); engine?.dispose(); host.remove(); },
  };
}
