import { AnalysisError } from './index.mjs';

// A small, explicit JSON Schema subset. No DSH, GW or validation-library dependency.
const kind = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
const matchesType = (value, type) => type === 'integer' ? Number.isSafeInteger(value) : type === 'number' ? typeof value === 'number' && Number.isFinite(value) : kind(value) === type;
const display = value => JSON.stringify(value)?.slice(0, 240) ?? String(value);
export function contractError(code, path, expected, value, example) {
  const details = { path, expected, received: value === undefined ? 'missing' : kind(value) };
  if (example !== undefined) details.example = example;
  return new AnalysisError(code, `${path}：${expected}；收到 ${display(value)}${example === undefined ? '' : `。示例：${JSON.stringify(example)}`}`, details);
}

export function validate(schema, value, path, code) {
  const fail = expected => { throw contractError(code, path, expected, value, schema.examples?.[0]); };
  if (schema.oneOf) {
    const candidates = schema.oneOf.filter(s => !s.type || matchesType(value, s.type));
    const results = candidates.map(s => { try { validate(s, value, path, code); return null; } catch (e) { return e; } });
    const count = results.filter(e => e === null).length;
    if (count === 1) return value;
    if (count > 1) fail('只能选择一种参数结构，不能混用');
    if (candidates.length === 1) throw results[0];
    if (kind(value) === 'object') {
      // Select discriminated branches so errors name the actual nested field.
      const chosen = candidates.findIndex(s => Object.entries(s.properties ?? {}).some(([key, child]) =>
        Object.hasOwn(child, 'const') && value[key] === child.const));
      if (chosen >= 0) throw results[chosen];
      const byKey = candidates.filter(s => (s.required ?? []).some(key => Object.hasOwn(value, key) && !candidates.every(c => (c.required ?? []).includes(key))));
      if (byKey.length === 1) return validate(byKey[0], value, path, code);
    }
    fail(schema.description || '参数结构不符合约定');
  }
  if (schema.type && !matchesType(value, schema.type)) fail(`必须是 ${schema.type}`);
  if (schema.enum && !schema.enum.includes(value)) fail(`只允许 ${schema.enum.map(display).join(' / ')}`);
  if (Object.hasOwn(schema, 'const') && value !== schema.const) fail(`必须是 ${display(schema.const)}`);
  if (typeof value === 'string') {
    if (schema.minLength && value.trim().length < schema.minLength) fail('不能为空');
    if (schema.maxLength && value.length > schema.maxLength) fail(`长度不能超过 ${schema.maxLength}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail(`不能小于 ${schema.minimum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) fail(`必须大于 ${schema.exclusiveMinimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(`不能大于 ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(`至少需要 ${schema.minItems} 项`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(`最多允许 ${schema.maxItems} 项`);
    if (schema.items) value.forEach((v, i) => validate(schema.items, v, `${path}[${i}]`, code));
  }
  if (kind(value) === 'object') {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) throw contractError(code, `${path}.${key}`, '缺少必填参数', undefined, schema.properties?.[key]?.examples?.[0] ?? schema.examples?.[0]);
    for (const [key, v] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties ?? {}, key)) validate(schema.properties[key], v, `${path}.${key}`, code);
      else if (schema.additionalProperties === false) throw contractError(code, `${path}.${key}`, `未知参数；允许 ${Object.keys(schema.properties ?? {}).join(', ')}`, v, schema.examples?.[0]);
    }
  }
  return value;
}

// DSH's public schema DSL has per-property required flags and fewer constraints.
// Project structural constraints directly; retain numeric/length limits in descriptions.
export function toDshSchema(schema) {
  const result = {};
  for (const key of ['type','enum','const','description','examples']) if (key in schema) result[key] = schema[key];
  if (!schema.type && !schema.oneOf) result.type = 'json';
  if (schema.oneOf) result.oneOf = schema.oneOf.map(toDshSchema);
  if (schema.items) result.items = toDshSchema(schema.items);
  if (schema.type === 'object') {
    result.additionalProperties = schema.additionalProperties !== false;
    result.properties = Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, node]) => [key, { ...toDshSchema(node), ...((schema.required ?? []).includes(key) ? {required:true} : {}) }]));
  }
  const limits = ['minLength','maxLength','minimum','exclusiveMinimum','maximum','minItems','maxItems'].filter(k => k in schema).map(k => `${k}=${schema[k]}`);
  if (limits.length) result.description = [result.description, `约束：${limits.join(', ')}；服务端严格校验。`].filter(Boolean).join(' ');
  return result;
}
