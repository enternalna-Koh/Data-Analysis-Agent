/** Only explicit outputs of this exact cell may replace its execution preview. */
export function explorerOutputs(attrs, catalog) {
  if (!catalog?.loaded || catalog.error) return [];
  const ids = new Set((Array.isArray(attrs.notebookOutputs) ? attrs.notebookOutputs : []).map(item => item.outputId));
  return (catalog.outputs ?? []).filter(output => ids.has(output.outputId) && output.producerBlockId === attrs.id && ['explicit-python', 'sql-result'].includes(output.outputOwnershipHint));
}

export function pageWindow(count, page, size) {
  const pages = Math.max(1, Math.ceil(count / size));
  const current = Math.min(Math.max(0, page), pages - 1);
  return {pages, page: current, offset: current * size, first: count ? current * size + 1 : 0, last: Math.min(count, (current + 1) * size)};
}

export function nextColumnSort(sort, field) {
  return sort?.[0]?.field === field ? sort[0].direction === 'asc' ? [{field, direction: 'desc'}] : [] : [{field, direction: 'asc'}];
}

export function explorerFilter(column, op, text) {
  if (!column) throw new Error('请先选择筛选字段。');
  if (op === 'isNull' || op === 'notNull') return {field: column.key, op};
  const type = String(column.type ?? '').toLowerCase();
  let value = text;
  if (['number', 'integer', 'float', 'double', 'decimal', 'numeric'].includes(type) && op !== 'contains') {
    if (!String(text).trim() || !Number.isFinite(Number(text))) throw new Error('该字段需要有效数字。');
    value = Number(text);
    const decimal = input => {
      const match = String(input).trim().match(/^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
      if (!match || !(match[2] + (match[3] ?? '')).length) return null;
      let digits = (match[2] + (match[3] ?? '')).replace(/^0+/, '');
      if (!digits) return '0';
      let exponent = Number(match[4] ?? 0) - (match[3]?.length ?? 0);
      while (digits.endsWith('0')) { digits = digits.slice(0, -1); exponent++; }
      return `${match[1] === '-' ? '-' : ''}${digits}e${exponent}`;
    };
    if (decimal(text) !== decimal(String(value))) throw new Error('数值精度无法完整保留，请勿使用近似值筛选。');
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error('数值超出安全精度，不能使用近似值筛选。');
  } else if (['boolean', 'bool'].includes(type) && op !== 'contains') {
    if (!['true', 'false'].includes(text)) throw new Error('布尔字段请输入 true 或 false。');
    value = text === 'true';
  }
  return {field: column.key, op, value};
}

export function recordText(value) {
  if (value === null || value === undefined) return 'NULL';
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}
