import { ListTableSimple, registerMenu, registerTooltip } from '@visactor/vtable';
import { tableTheme } from '../../core/theme.mjs';
import { engineRecords } from '../../core/contracts.mjs';
import { listDomStyles } from './dom-styles.mjs';
import { canvasRatio, observeResolution } from '../../core/resolution.mjs';

// VTable 1.26.8's base table expects its HTML menu handler even for a text-only list.
registerMenu();
registerTooltip();

/** All upstream-specific imports/options stay in this module. */
export function mountList(container, snapshot, values, emit) {
  const indexColumns = data => data.showRowNumbers === false ? 0 : 1;
  const options = (data, cells) => ({
    container, pixelRatio: canvasRatio(container), records: engineRecords(cells, data.offset),
    columns: [
      ...(indexColumns(data) ? [{ field: '_row', title: '#', width: 52, style: { textAlign: data.textAlign ?? 'right' }, ...(data.textAlign ? {headerStyle:{textAlign:data.textAlign}} : {}) }] : []),
      ...data.columns.map((c, i) => ({ field: `c${i}`, title: c.label ?? c.key, width: c.width ?? 180, minWidth: 80, style: { textAlign: data.textAlign ?? c.align ?? 'left' }, ...(data.textAlign ? {headerStyle:{textAlign:data.textAlign}} : {}) })),
    ],
    theme: tableTheme(data.theme === 'dark'),
    defaultRowHeight: 36, defaultHeaderRowHeight: 40,
    widthMode: data.fitWidth ? 'adaptive' : 'standard', heightMode: 'standard', autoFillWidth: true,
    frozenColCount: indexColumns(data), keyboardOptions: { copySelected: true },
  });
  let current = snapshot;
  const style = container.ownerDocument.createElement('style');
  style.textContent = listDomStyles;
  let table;
  try { table = new ListTableSimple(options(snapshot, values)); }
  catch (error) { style.remove(); throw error; }
  // VTable clears its container during construction. Install the ShadowRoot
  // structural CSS afterwards so the input helper cannot push down the canvas.
  container.append(style);
  const resolution = observeResolution(container, table);
  table.on('click_cell', ({ col, row }) => {
    const column = current.columns[col - indexColumns(current)];
    if (!column) return;
    if (row === 0) emit({ type: 'header-click', columnKey: column.key });
    if (row > 0) emit({ type: 'cell-click', columnKey: column.key, rowIndex: row - 1 + (current.offset ?? 0), value: current.rows[row - 1]?.[column.key] });
  });
  return {
    update(data, cells) {
      const compatible = JSON.stringify(current.columns.map(({ key, label, width, align }) => ({ key, label, width, align }))) === JSON.stringify(data.columns.map(({ key, label, width, align }) => ({ key, label, width, align }))) && current.theme === data.theme && indexColumns(current) === indexColumns(data) && current.textAlign === data.textAlign;
      const sameSizing = current.fitWidth === data.fitWidth;
      current = data;
      if (compatible && sameSizing) table.setRecords(engineRecords(cells, data.offset));
      else table.updateOption(options(data, cells));
    },
    resize() { resolution.sync(); table.resize(); },
    state() { return { scrollLeft: table.scrollLeft, scrollTop: table.scrollTop, columnWidths: table.getColsWidths().slice(indexColumns(current)) }; },
    dispose() { resolution.dispose(); table.release(); style.remove(); },
  };
}
