import { PivotTableSimple, registerMenu, registerTooltip } from '@visactor/vtable';
import { tableTheme } from '../../core/theme.mjs';
import { cellText } from '../../core/contracts.mjs';
import { listDomStyles } from '../list/dom-styles.mjs';
import { canvasRatio, observeResolution } from '../../core/resolution.mjs';
import {pivotClickEvent} from './events.mjs';

registerMenu();
registerTooltip();

/** Only this boundary knows VTable's custom trees and matrix display API. */
export function mountPivot(container, initial, _values, emit) {
  let current = initial, nodes;
  function options(snapshot) {
    const theme=tableTheme(snapshot.theme === 'dark');
    if(snapshot.textAlign)for(const key of ['defaultStyle','headerStyle','rowHeaderStyle','bodyStyle','cornerHeaderStyle'])theme[key]={...theme[key],textAlign:snapshot.textAlign};
    nodes = { row: new Map(), column: new Map() };
    const tree = (headers, axis, depth = 0) => headers.map(node => {
      nodes[axis].set(node.id, node);
      return { dimensionKey: `${axis}${depth}`, value: node.id, levelSpan: node.span ?? 1,
        ...(node.children?.length ? { children: tree(node.children, axis, depth + (node.span ?? 1)) } : {}) };
    });
    const rowTree = tree(snapshot.rowHeaders, 'row'), columnTree = tree(snapshot.columnHeaders, 'column');
    const dimensions = axis => snapshot[`${axis}Levels`].map((title, depth) => ({
      dimensionKey: `${axis}${depth}`, title, width: 150,
      headerFormat: value => { const node = nodes[axis].get(value); return node ? `${typeof node.expanded === 'boolean' ? (node.expanded ? '− ' : '+ ') : ''}${node.label}` : String(value); },
    }));
    return {
      container, pixelRatio: canvasRatio(container), rows: dimensions('row'), columns: dimensions('column'), rowTree, columnTree,
      indicators: [], hideIndicatorName: true,
      rowHierarchyType: 'grid', columnHierarchyType: 'grid',
      // GW/caller owns all aggregation, totals, sorting and collapse queries.
      customConfig: { enableDataAnalysis: false }, records: snapshot.values.map(row => row.map(cellText)),
      corner: { titleOnDimension: 'row' }, theme,
      defaultColWidth: 150, defaultRowHeight: 36, defaultHeaderRowHeight: 36,
      widthMode: 'standard', heightMode: 'standard', keyboardOptions: { copySelected: true },
    };
  }
  const style = container.ownerDocument.createElement('style'); style.textContent = listDomStyles;
  let table;
  try { table = new PivotTableSimple(options(initial)); } catch (e) { style.remove(); throw e; }
  // The constructor clears container children, including any preinstalled CSS.
  container.append(style);
  const resolution = observeResolution(container, table);
  table.on('click_cell', ({ col, row }) => {
    const location = table.getCellLocation(col, row);
    if(current.loading||!['body','rowHeader','columnHeader'].includes(location))return;
    const event=pivotClickEvent(location,table.getCellHeaderPaths(col,row),nodes,current.loading);
    if(event)emit(event);
  });
  return {
    update(next) { current = next; table.updateOption(options(next)); },
    resize() { resolution.sync(); table.resize(); },
    state() { return { scrollLeft: table.scrollLeft, scrollTop: table.scrollTop, columnWidths: table.getColsWidths() }; },
    dispose() { resolution.dispose(); table.release(); style.remove(); },
  };
}
