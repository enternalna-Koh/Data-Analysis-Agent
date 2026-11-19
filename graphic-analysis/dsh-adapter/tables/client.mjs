import { createTableView, readTablePreference, writeTablePreference } from '../../table-host/view.mjs';
import { toolTable, resultText, tableToolLabels } from './model.mjs';
export { tableToolNames } from './model.mjs';

/** Mounted through DSH's public tool.call.toolview slot, using DSH's React instance. */
export function createToolTableView(React) {
  const { createElement: h, useState, useEffect, useMemo } = React;
  const TableView = createTableView(React);
  return function ToolTableView({ block, toolName, inspect }) {
    const [enabled, setEnabled] = useState(() => readTablePreference('dsh'));
    const [dark, setDark] = useState(document.body.hasAttribute('data-ds-dark-theme'));
    useEffect(() => { const ob = new MutationObserver(() => setDark(document.body.hasAttribute('data-ds-dark-theme'))); ob.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] }); return () => ob.disconnect(); }, []);
    const snapshot = useMemo(() => { const data = toolTable(block, toolName); return data ? { ...data, theme: dark ? 'dark' : 'light' } : null; }, [block, toolName, dark]);
    const running = block.kind !== 'tool-result', raw = resultText(block);
    return h('section', { 'data-testid': 'dsh-table-result', 'data-tool': toolName, style: { minWidth: 0, maxWidth: '100%', border: '1px solid #8884', borderRadius: 8, padding: 8, margin: '8px 0', fontSize: 12 } },
      h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 6 } },
        h('strong', null, tableToolLabels[toolName] ?? toolName),
        h('span', { role: running ? 'status' : undefined }, running ? '执行中…' : block.isError ? '执行失败' : '已完成'),
        snapshot && h('select', { 'aria-label': '工具结果显示', value: enabled ? 'vtable' : 'raw', style: { marginLeft: 'auto' }, onChange: e => { const value = e.target.value === 'vtable'; setEnabled(value); writeTablePreference('dsh', value); } }, h('option', { value: 'vtable' }, '表格'), h('option', { value: 'raw' }, '原始结果')),
        inspect && h('button', { type: 'button', onClick: inspect }, '调用详情')),
      snapshot && enabled ? h(TableView, { snapshot, height: Math.min(360, Math.max(165, snapshot.rows.length * 36 + 80)), testId: 'dsh-structured-table' }) : !running && h('pre', { role: block.isError ? 'alert' : undefined, style: { overflow: 'auto', maxHeight: 360, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, raw || '无返回内容'));
  };
}
