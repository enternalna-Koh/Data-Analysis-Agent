import { check, object } from '../../analysis-contracts/index.mjs';
import { FILE_LIMITS } from '../../analysis-contracts/files.mjs';

/** Legacy inference stays the default; a file adapter can supply validated storage types. */
export function normalizeDataset(input, format, parseCsv, columnTypes) {
  let rows = input;
  if (typeof input === 'string') rows = format === 'csv' ? parseCsv(input.replace(/^\uFEFF/, '')) : JSON.parse(input);
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= FILE_LIMITS.rows, 'INVALID_DATA', '请导入 1 到 100000 行表格记录');
  rows.forEach(row => { object(row, '数据行'); check(Object.values(row).every(v => v === null || ['string','boolean'].includes(typeof v) || typeof v === 'number' && Number.isFinite(v)), 'INVALID_DATA', '字段值仅支持文本、有限数值、布尔值和空值'); });
  const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
  check(keys.length > 0 && keys.length <= FILE_LIMITS.columns, 'INVALID_DATA', '字段数量必须为 1 到 256');
  if (columnTypes !== undefined) {
    check(Array.isArray(columnTypes) && columnTypes.length === keys.length, 'INVALID_DATA', '显式字段类型必须与数据列一一对应');
    columnTypes.forEach((c, i) => check(c.name === keys[i] && ['text','number','boolean','date'].includes(c.type), 'INVALID_DATA', '字段名称、顺序或类型不符合约定'));
  }
  const fields = keys.map((name, index) => {
    const values = rows.map(row => row[name]).filter(v => v !== null && v !== undefined && v !== '');
    const specified = columnTypes?.[index].type;
    if (specified) values.forEach(v => check(specified === 'text' ? typeof v === 'string' : specified === 'number' ? typeof v === 'number' : specified === 'boolean' ? typeof v === 'boolean' : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(v) && Number.isFinite(Date.parse(v)), 'INVALID_DATA', `字段 ${name} 的值不符合 ${specified} 类型`));
    const numeric = specified ? specified === 'number' : values.length > 0 && values.every(v => typeof v === 'number' && Number.isFinite(v) || typeof v === 'string' && /^[-+]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(v.trim()));
    const temporal = specified ? specified === 'date' : !numeric && values.length > 0 && values.every(v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(v) && Number.isFinite(Date.parse(v)));
    return { fid: `f${index + 1}`, name, semanticType: numeric ? 'quantitative' : temporal ? 'temporal' : 'nominal', analyticType: numeric ? 'measure' : 'dimension', ...(specified ? { dataType: specified } : {}) };
  });
  const data = rows.map(row => Object.fromEntries(fields.map(f => {
    const value = row[f.name];
    return [f.fid, value === '' || value === undefined ? null : f.semanticType === 'quantitative' && value !== null ? Number(value) : value];
  })));
  return { fields, rows: data };
}
