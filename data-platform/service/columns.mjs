const invalid = message => Object.assign(new Error(message), { code:'INVALID_INGEST', status:400 });

/** Public labels are data, not SQL identifiers. Only this storage adapter maps them. */
export function storageColumns(columns) {
  if (!columns.length) throw invalid('数据集至少需要一列');
  const names = new Set();
  return columns.map((column, index) => {
    const name = column?.name;
    if (typeof name !== 'string' || !name.trim() || name.includes('\0') || name.length > 1024) throw invalid('列名不能为空、包含空字符或超过 1024 字符');
    if (names.has(name)) throw invalid(`列名重复：${name}`);
    names.add(name);
    const type = column.type ?? 'text';
    if (!['number','boolean','date','text'].includes(type)) throw invalid(`字段 ${name} 的类型无效`);
    return { ...column, name, type, physicalName:`c${index + 1}` };
  });
}

export const quoteIdentifier = value => `"${String(value).replaceAll('"', '""')}"`;

// File dates may have no timezone or be date-only. Preserve their exact value;
// type=date remains in the public metadata for consumers to interpret explicitly.
export const storageType = column => column.type === 'number' ? 'double precision' : column.type === 'boolean' ? 'boolean' : 'text';
