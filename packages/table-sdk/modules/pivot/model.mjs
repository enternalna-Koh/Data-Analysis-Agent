import { cellText } from '../../core/contracts.mjs';

/** Display-only pivot contract: the caller supplies the final matrix, never raw facts. */
export function headerLeaves(nodes, path = []) {
  return nodes.flatMap(node => node.children?.length ? headerLeaves(node.children, [...path, node]) : [[...path, node]]);
}

export function validatePivot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.values)) throw new TypeError('Pivot requires a value matrix');
  if (snapshot.textAlign !== undefined && !['left','right','center'].includes(snapshot.textAlign)) throw new TypeError('Invalid pivot textAlign');
  for (const axis of ['row', 'column']) {
    const levels = snapshot[`${axis}Levels`], headers = snapshot[`${axis}Headers`], ids = new Set();
    if (!Array.isArray(levels) || !levels.length || !Array.isArray(headers)) throw new TypeError('Pivot requires explicit header levels');
    const visit = (nodes, depth) => nodes.forEach(node => {
      if (!node || typeof node.id !== 'string' || !node.id || ids.has(node.id) || typeof node.label !== 'string') throw new TypeError('Pivot header IDs must be unique and labels must be strings');
      ids.add(node.id);
      const span = node.span ?? 1;
      if (!Number.isSafeInteger(span) || span < 1 || depth + span > levels.length) throw new TypeError('Invalid pivot header span');
      if (node.children?.length) visit(node.children, depth + span);
      else if (depth + span !== levels.length) throw new TypeError('Pivot header must reach the final level');
    });
    visit(headers, 0);
  }
  const rows = headerLeaves(snapshot.rowHeaders), columns = headerLeaves(snapshot.columnHeaders);
  if (snapshot.values.length !== rows.length || snapshot.values.some(row => !Array.isArray(row) || row.length !== columns.length)) throw new TypeError('Pivot matrix does not match visible header leaves');
  return snapshot;
}

/** Flat, readable snapshot for text fallback and copying; preserves every visible result. */
export function pivotAsTable(input) {
  const snapshot = validatePivot(input);
  const rowPaths = headerLeaves(snapshot.rowHeaders), columnPaths = headerLeaves(snapshot.columnHeaders);
  return {
    ...snapshot, offset: 0,
    columns: [
      ...snapshot.rowLevels.map((label, i) => ({ key: `r${i}`, label })),
      ...columnPaths.map((path, i) => ({ key: `v${i}`, label: path.map(node => node.label).join(' / ') })),
    ],
    rows: rowPaths.map((path, r) => {
      const labels = path.flatMap(node => [node.label, ...Array((node.span ?? 1) - 1).fill('')]);
      return Object.fromEntries([...labels.map((label, i) => [`r${i}`, label]), ...snapshot.values[r].map((v, i) => [`v${i}`, cellText(v)])]);
    }),
  };
}
