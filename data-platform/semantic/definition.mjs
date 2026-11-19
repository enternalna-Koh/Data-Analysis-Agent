import { createHash } from 'node:crypto';
import { ConnectionError } from '../connections/errors.mjs';

export const check = (value,message,code='INVALID_SEMANTIC_WORKFLOW',status=400) => { if(!value)throw new ConnectionError(code,message,status); };
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
export const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const quote = value => `"${String(value).replaceAll('"','""')}"`;
const name = (value,label,max=120) => {check(typeof value==='string'&&value.trim()&&value.length<=max&&!/[\u0000-\u001f]/.test(value),`${label}无效。`);return value.trim();};
const only = (value,keys,label) => {
  check(value&&typeof value==='object'&&!Array.isArray(value),`${label}须为对象。`);
  const unknown=Object.keys(value).filter(key=>!keys.includes(key));
  // Return the contract mismatch, never property values or a guessed repair.
  // Bounded, quoted names also keep malformed input from flooding the receipt.
  check(!unknown.length,`${label}包含不支持的属性。未知属性：${unknown.slice(0,12).map(key=>JSON.stringify(key.slice(0,80))).join('、')}${unknown.length>12?' 等':''}；允许属性：${keys.join('、')}。`);
};
export const tables = catalog => catalog.schemas.flatMap(schema=>schema.tables.map(table=>({...table,schema:schema.name,database:catalog.database})));
// Both public labels and storage names are valid references, but only within
// the caller's already-scoped catalog. Persist the public name so aliases do
// not change candidate hashes, validation SQL or published model lineage.
function resolveCatalogName(entries,value,label,kind,missingMessage){
  const matches=typeof value==='string'?entries.filter(entry=>entry.name===value||entry.physicalName===value):[];
  check(matches.length,missingMessage,`SEMANTIC_${kind}_NOT_FOUND`);
  const canonical=matches[0].name;
  check(matches.length===1&&entries.filter(entry=>entry.name===canonical||entry.physicalName===canonical).length===1,
    `${label} 与当前目录其他对象的逻辑名或物理名冲突，无法唯一解析。请核对当前目录。`,`SEMANTIC_${kind}_AMBIGUOUS`);
  return matches[0];
}
export function validateCandidate(input,catalog){
  only(input,['name','description','base','grain','joins','dimensions','measures','questions','businessDefinitions'],'候选模型');
  const available=tables(catalog),aliases=new Map();
  function relation(value){
    only(value,['schema','table','alias'],'数据表');
    const alias=name(value.alias,'表别名',30);check(/^[a-z][a-z0-9_]*$/.test(alias)&&!aliases.has(alias),'表别名须唯一并使用小写字母、数字或下划线。');
    const table=resolveCatalogName(available.filter(t=>t.schema===value.schema),value.table,`数据表 ${value.schema}.${value.table}`,'TABLE',
      `数据表 ${value.schema}.${value.table} 不在当前连接结构中。请从 semantic_discover 返回的真实表选择。`);
    aliases.set(alias,table);return {schema:table.schema,table:table.name,alias};
  }
  const base=relation(input.base);
  function field(value,numeric=false){
    only(value,['table','column'],'字段引用');
    const columns=aliases.get(value.table)?.columns??[];
    const column=resolveCatalogName(columns,value.column,`字段 ${value.table}.${value.column}`,'FIELD',
      `字段 ${value?.table}.${value?.column} 不存在。可用字段：${columns.map(c=>c.name).join('、')||'请先声明已发现的表别名'}。`);
    if(numeric)check(/number|int|numeric|decimal|real|double|float/i.test(column.type),'指标公式只能使用数值字段。');
    return {table:value.table,column:column.name};
  }
  check(Array.isArray(input.grain)&&input.grain.length>0&&input.grain.length<=8,'需要 1–8 个来源粒度键。');
  const grain=input.grain.map(column=>field({table:base.alias,column}).column);check(new Set(grain).size===grain.length,'粒度键不能重复。');
  check(Array.isArray(input.joins??[])&&(input.joins??[]).length<=5,'最多允许 5 条多对一关联。');
  const joins=(input.joins??[]).map(join=>{
    only(join,['relation','left','rightColumn','cardinality'],'关联');
    check(join.cardinality==='many_to_one','首版仅支持经过完整校验的多对一关联。');
    const left=field(join.left),right=relation(join.relation),rightField=field({table:right.alias,column:join.rightColumn});
    return {relation:right,left,rightColumn:rightField.column,cardinality:'many_to_one'};
  });
  let nodes=0;
  function expression(value){
    check(++nodes<=100,'指标公式过于复杂。');
    if(typeof value==='number'){check(Number.isFinite(value)&&Math.abs(value)<=1e12,'公式常量超出限制。');return value;}
    if(value?.column!==undefined){const f=field(value,true);check(f.table===base.alias,'可汇总指标仅允许引用事实表字段，避免重复累计维表金额。');return f;}
    only(value,['op','left','right'],'指标公式');check(['+','-','*','/'].includes(value.op),'不支持此公式运算。');
    return {op:value.op,left:expression(value.left),right:expression(value.right)};
  }
  check(Array.isArray(input.dimensions)&&input.dimensions.length<=12,'最多允许 12 个维度。');
  const dimensions=input.dimensions.map(d=>{only(d,['name','field','description'],'维度');return {name:name(d.name,'维度名称'),field:field(d.field),description:String(d.description??'').slice(0,500)};});
  check(Array.isArray(input.measures)&&input.measures.length>0&&input.measures.length<=12,'需要 1–12 个指标。');
  const measures=input.measures.map(m=>{
    only(m,['name','aggregate','expression','description','unit'],'指标');
    check(['sum','count'].includes(m.aggregate),'目前发布支持 SUM 与 COUNT 的可加指标；AVG、去重计数和比率需要单独定义分子分母。','SEMANTIC_NON_ADDITIVE_METRIC');
    check(m.aggregate!=='count'||m.expression===undefined,'COUNT 指标统计事实行，不接受字段或其他公式。');
    return {name:name(m.name,'指标名称'),aggregate:m.aggregate,...(m.aggregate==='sum'?{expression:expression(m.expression)}:{}),description:name(m.description,'指标业务口径',1000),unit:name(m.unit??'未指定','指标单位',80)};
  });
  const names=[...dimensions,...measures].map(v=>v.name);check(new Set(names).size===names.length&&names.every(n=>!n.startsWith('__')),'维度和指标名称不能重复或使用 __ 保留前缀。');
  const questions=input.questions??[];check(Array.isArray(questions)&&questions.length<=20&&questions.every(q=>typeof q==='string'&&q.length<=500),'待确认问题无效。');
  return {name:name(input.name,'模型名称'),description:String(input.description??'').slice(0,1500),base,grain,joins,dimensions,measures,questions,businessDefinitions:String(input.businessDefinitions??'').slice(0,2000)};
}

/** Pure SQL compiler. All identifiers resolve through the captured catalog; no free SQL fragments. */
export function compileCandidate(candidate,catalog){
  const c=validateCandidate(candidate,catalog),all=tables(catalog),rels=[c.base,...c.joins.map(j=>j.relation)];
  const target=r=>all.find(t=>t.schema===r.schema&&t.name===r.table);
  const table=r=>{const t=target(r);return [catalog.provider==='snowflake'?catalog.database:null,t.schema,t.physicalName??t.name].filter(Boolean).map(quote).join('.');};
  const field=f=>{const t=target(rels.find(r=>r.alias===f.table));const column=t.columns.find(col=>col.name===f.column);return `${quote(f.table)}.${quote(column.physicalName??column.name)}`;};
  const expr=e=>typeof e==='number'?String(e):e.column!==undefined?field(e):`(${expr(e.left)} ${e.op} ${e.op==='/'?`NULLIF(${expr(e.right)}, 0)`:expr(e.right)})`;
  const baseFrom=`${table(c.base)} AS ${quote(c.base.alias)}`;
  let from=baseFrom;const checks=[];
  const key=c.grain.map(column=>field({table:c.base.alias,column}));
  checks.push({id:'grain',label:'事实表粒度键唯一且非空',sql:`SELECT COUNT(*) AS "violations" FROM (SELECT ${key.join(', ')}, COUNT(*) AS "n" FROM ${baseFrom} GROUP BY ${key.join(', ')} HAVING COUNT(*) > 1 OR ${key.map(k=>`${k} IS NULL`).join(' OR ')}) AS "invalid_grain"`});
  for(const [i,j] of c.joins.entries()){
    const right=field({table:j.relation.alias,column:j.rightColumn}),rightFrom=`${table(j.relation)} AS ${quote(j.relation.alias)}`;
    checks.push({id:`join_${i}_unique`,label:`${j.relation.table} 关联键唯一且非空`,sql:`SELECT COUNT(*) AS "violations" FROM (SELECT ${right}, COUNT(*) AS "n" FROM ${rightFrom} GROUP BY ${right} HAVING COUNT(*) > 1 OR ${right} IS NULL) AS "invalid_key"`});
    from+=` LEFT JOIN ${rightFrom} ON ${field(j.left)} = ${right}`;
    checks.push({id:`join_${i}_matched`,label:`${j.relation.table} 关联没有孤立事实行`,sql:`SELECT COUNT(*) AS "violations" FROM ${from} WHERE ${right} IS NULL`});
  }
  const metrics=c.measures.map(m=>m.aggregate==='count'?'COUNT(*)':`SUM(${expr(m.expression)})`);
  const dim=c.dimensions.map(d=>field(d.field));
  const selections=[...dim.map((s,i)=>`${s} AS ${quote(c.dimensions[i].name)}`),...metrics.map((s,i)=>`${s} AS ${quote(c.measures[i].name)}`)];
  const groupedSql=`SELECT ${selections.join(', ')} FROM ${from}${dim.length?` GROUP BY ${dim.join(', ')}`:''}`;
  const referenceSql=`SELECT COUNT(*) AS "__source_rows", ${metrics.map((s,i)=>`${s} AS ${quote(c.measures[i].name)}`).join(', ')} FROM ${baseFrom}`;
  const joinedSql=`SELECT COUNT(*) AS "__source_rows", ${metrics.map((s,i)=>`${s} AS ${quote(c.measures[i].name)}`).join(', ')} FROM ${from}`;
  return {candidate:c,checks,groupedSql,referenceSql,joinedSql};
}

/** This starter supplies an explicit hypothesis; all evidence still comes from real queries. */
export function tpchOrdersCandidate(catalog){
  const found=tables(catalog),orders=found.find(t=>t.name==='ORDERS'&&t.schema==='TPCH_SF1')??found.find(t=>t.name==='ORDERS');
  check(orders,'当前连接没有可用的 TPCH ORDERS 表。','SEMANTIC_TEMPLATE_UNAVAILABLE');
  const field=(table,column)=>({table,column});
  return validateCandidate({name:'TPCH · 各国家订单金额',description:'Snowflake 官方 TPC-H 样例。按客户所属国家和订单状态汇总；订单总额不等同于实收收入。',base:{schema:orders.schema,table:'ORDERS',alias:'o'},grain:['O_ORDERKEY'],joins:[
    {relation:{schema:orders.schema,table:'CUSTOMER',alias:'c'},left:field('o','O_CUSTKEY'),rightColumn:'C_CUSTKEY',cardinality:'many_to_one'},
    {relation:{schema:orders.schema,table:'NATION',alias:'n'},left:field('c','C_NATIONKEY'),rightColumn:'N_NATIONKEY',cardinality:'many_to_one'}
  ],dimensions:[{name:'客户国家',field:field('n','N_NAME')},{name:'订单状态',field:field('o','O_ORDERSTATUS')}],measures:[
    {name:'订单数',aggregate:'count',description:'客户提交的订单数量。',unit:'单'},
    {name:'订单总额',aggregate:'sum',expression:field('o','O_TOTALPRICE'),description:'客户订单的金额合计。',unit:'样例金额单位'}
  ],questions:[],businessDefinitions:'TPC-H 基准数据，不映射实际企业会计口径。订单以 O_ORDERKEY 为唯一粒度；订单总额累加 O_TOTALPRICE，包含所有订单状态，不代表支付、退款后净额或会计收入。订单状态保留原始编码。'},catalog);
}
