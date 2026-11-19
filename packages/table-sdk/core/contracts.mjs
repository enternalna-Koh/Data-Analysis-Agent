/** Application-owned contract. No VTable, React, DSH, GW, or network dependency. */
export const capabilities = Object.freeze({ version: 1, modules: Object.freeze(['list', 'pivot']), readOnly: true, copyScope: 'loaded', export: false });

export function cellText(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'object') return value instanceof Date ? value.toISOString() : JSON.stringify(value);
  return String(value);
}

export function validateSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.columns) || !Array.isArray(snapshot.rows)) throw new TypeError('Table requires columns and rows');
  const keys = new Set();
  for (const c of snapshot.columns) {
    if (!c || typeof c.key !== 'string' || !c.key || keys.has(c.key)) throw new TypeError('Table column keys must be nonempty and unique');
    keys.add(c.key);
  }
  if (!snapshot.rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) throw new TypeError('Table rows must be records');
  if (!Number.isSafeInteger(snapshot.offset ?? 0) || (snapshot.offset ?? 0) < 0) throw new TypeError('Invalid table offset');
  if (snapshot.showRowNumbers !== undefined && typeof snapshot.showRowNumbers !== 'boolean') throw new TypeError('showRowNumbers must be boolean');
  if (snapshot.rowDetails !== undefined && typeof snapshot.rowDetails !== 'boolean') throw new TypeError('rowDetails must be boolean');
  if (snapshot.showToolbar !== undefined && typeof snapshot.showToolbar !== 'boolean') throw new TypeError('showToolbar must be boolean');
  if (snapshot.fitWidth !== undefined && typeof snapshot.fitWidth !== 'boolean') throw new TypeError('fitWidth must be boolean');
  if (snapshot.textAlign !== undefined && !['left','right','center'].includes(snapshot.textAlign)) throw new TypeError('Invalid table textAlign');
  return snapshot;
}

export function displayRows(snapshot) {
  return snapshot.rows.map(row => snapshot.columns.map(column => {
    const value = Object.hasOwn(row, column.key) ? row[column.key] : undefined;
    return cellText(column.format ? column.format(value, row) : value);
  }));
}

/** Exact literal field keys (including dots) are translated only inside the engine boundary. */
export function engineRecords(values, offset = 0) {
  return values.map((cells, row) => Object.fromEntries([['_row', offset + row + 1], ...cells.map((value, col) => [`c${col}`, value])]));
}

export function loadedTsv(columns, values) {
  const escape = value => /[\t\r\n"]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  return [columns.map(c => c.label ?? c.key), ...values].map(row => row.map(v => escape(String(v))).join('\t')).join('\n');
}
