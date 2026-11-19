/** Read-only view state. Never edits a chart, its saved limit, or its input binding. */
export const TABLE_PAGE_SIZES = Object.freeze([20, 50, 100, 200]);
const copy = value => JSON.parse(JSON.stringify(value));
export const browserFieldType=field=>field?.dataType==='boolean'?'boolean':field?.dataType==='number'||!field?.dataType&&field?.semanticType==='quantitative'?'number':'text';
export function resultColumns(columns,rows) {
  return columns.map(column=>{const values=rows.map(row=>row[column.key]).filter(value=>value!=null);return {...column,type:values.length&&values.every(value=>typeof value==='number')?'number':values.length&&values.every(value=>typeof value==='boolean')?'boolean':'text'};});
}
function decimalIdentity(input) {
  const match=String(input).trim().match(/^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
  if(!match||!(match[2]+(match[3]??'')).length)return null;
  let digits=(match[2]+(match[3]??'')).replace(/^0+/,'');if(!digits)return '0';
  let exponent=Number(match[4]??0)-(match[3]?.length??0);
  while(digits.endsWith('0')){digits=digits.slice(0,-1);exponent++;}
  return `${match[1]==='-'?'-':''}${digits}e${exponent}`;
}
export function browserFilter(columns, input) {
  if (!input) return null;
  const column = columns.find(column => column.key === input.key);
  if (!column) throw new Error('筛选字段不在当前表格中。');
  if (input.op === 'null' || input.op === 'notNull') return {fid:column.key,rule:{type:input.op === 'null'?'one of':'not in',value:[null]}};
  if (input.op === 'contains') return {fid:column.key,rule:{type:'regexp',value:String(input.value).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),caseSensitive:false}};
  if (input.op !== 'equals') throw new Error('不支持的筛选方式。');
  let value = input.value;
  if (column.type === 'number') {
    if (!String(value).trim() || !Number.isFinite(Number(value))) throw new Error('请输入有效数字。');
    if(decimalIdentity(value)!==decimalIdentity(String(Number(value)))||Number.isInteger(Number(value))&&!Number.isSafeInteger(Number(value)))throw new Error('数值精度无法完整保留，不能使用近似值筛选。');
    value = Number(value);
  } else if (column.type === 'boolean') {
    if (!['true','false'].includes(String(value))) throw new Error('布尔值请输入 true 或 false。');
    value = value === 'true';
  } else value = String(value);
  return {fid:column.key,rule:{type:'one of',value:[value]}};
}
function viewSteps(columns, filter, sort) {
  const rule = browserFilter(columns,filter), steps = rule?[{type:'filter',filters:[rule]}]:[];
  if (sort) {
    if (!columns.some(column=>column.key===sort.key) || !['ascending','descending'].includes(sort.direction)) throw new Error('无效的排序字段或方向。');
    steps.push({type:'sort',by:[sort.key],sort:sort.direction});
  }
  return steps;
}
/** The caller's complete result set may intentionally be Top N. Never expand it. */
export function localTablePage(rows, columns, {page=0,size=50,filter=null,sort=null}={}) {
  const steps=viewSteps(columns,filter,sort);
  let result=rows;
  for(const step of steps) {
    if(step.type==='filter') {
      const {fid,rule}=step.filters[0];
      result=result.filter(row=>rule.type==='regexp'?new RegExp(rule.value,'i').test(String(row[fid]??'')):rule.type==='one of'?rule.value.some(value=>Object.is(value,row[fid]??null)):!rule.value.some(value=>Object.is(value,row[fid]??null)));
    } else {
      const key=step.by[0],direction=step.sort==='ascending'?1:-1;
      result=[...result].sort((a,b)=>{const x=a[key],y=b[key];if(x===y)return 0;if(x==null)return 1;if(y==null)return -1;return (x<y?-1:x>y?1:0)*direction;});
    }
  }
  const total=result.length, last=Math.max(0,Math.ceil(total/size)-1), current=Math.min(page,last);
  return {rows:result.slice(current*size,(current+1)*size),total,page:current,offset:current*size};
}
/** COUNT and pages run only against the existing fixed gw.query snapshot. */
export function createTablePageLoader({computation,workflow,columns,loadComplete}) {
  const counts=new Map();let complete;
  return async (options={})=>{
    const {page=0,size=50,filter=null,sort=null}=options;
    if(!TABLE_PAGE_SIZES.includes(size)||!Number.isSafeInteger(page)||page<0)throw new Error('无效的分页参数。');
    // Legacy GW filter/group/sort helpers coerce null and zero. For ephemeral
    // text/null filters and explicit sorting use the complete view, not a page.
    const typedNullFilter=filter&&(['contains','null','notNull'].includes(filter.op)||(filter.op==='equals'&&filter.value==='null'));
    if(loadComplete||typedNullFilter||sort) {
      complete??=Promise.resolve().then(loadComplete??(()=>computation({workflow:copy(workflow)}))).catch(error=>{complete=undefined;throw error;});
      return localTablePage(await complete,columns,{page,size,filter,sort});
    }
    const steps=viewSteps(columns,filter,sort), filtered=[...copy(workflow),...steps.filter(step=>step.type==='filter')];
    const countKey=JSON.stringify(filter);
    if(!counts.has(countKey))counts.set(countKey,computation({workflow:[...filtered,{type:'view',query:[{op:'aggregate',groupBy:[],measures:[{field:'*',agg:'count',asFieldKey:'__gw_browser_count'}]}]}],limit:1}).then(rows=>{
      const value=rows[0]?.__gw_browser_count??0;if(!Number.isSafeInteger(value)||value<0)throw new Error('无法确认完整结果行数。');return value;
    }).catch(error=>{counts.delete(countKey);throw error;}));
    const total=await counts.get(countKey),current=Math.min(page,Math.max(0,Math.ceil(total/size)-1)),offset=current*size;
    const rows=total?await computation({workflow:[...filtered,...steps.filter(step=>step.type==='sort')],limit:size,offset}):[];
    if(rows.length!==Math.min(size,Math.max(0,total-offset)))throw new Error('结果快照与分页行数不一致，请重新打开表格。');
    return {rows,total,page:current,offset};
  };
}
/** Typed dimension paths, never display labels or aggregate cell values. */
export function pivotDrillPlan({fields,filters=[],folds=[],limit=-1},paths) {
  const fail=reason=>({available:false,reason});
  if(!Array.isArray(fields)||!fields.some(field=>!field.computed&&!field.fid.startsWith('gw_')))return fail('没有可核验的输入字段，暂不能查看组成数据。');
  if(limit>0)return fail('当前透视表设置了数量限制，无法可靠还原该单元格的输入范围。');
  if(folds.length)return fail('当前视图包含度量折叠，暂不支持组成数据映射。');
  const byId=new Map(fields.map(field=>[field.fid,field]));
  const active=filters.filter(filter=>filter.rule);
  for(const filter of active)if(filter.enableAgg||filter.computed||!byId.has(filter.fid)||byId.get(filter.fid).computed)return fail('当前筛选包含聚合或计算字段，暂不能映射到输入记录。');
  const selected=new Map();
  for(const path of paths) {
    if(!Array.isArray(path))return fail('单元格缺少可靠的维度路径。');
    for(const {key,value} of path) {
      const field=byId.get(key);
      if(!field||field.computed||key.startsWith('gw_')||value===undefined||!['string','number','boolean'].includes(typeof value)&&value!==null)return fail('单元格维度无法直接映射到输入快照。');
      if(selected.has(key)&&!Object.is(selected.get(key),value))return fail('行列维度路径相互冲突。');
      selected.set(key,value);
    }
  }
  // Load the complete, already-filtered input: GW's legacy grouping joins values
  // as strings, so a narrowed query could hide a type/delimiter collision.
  const queryFilters=active.map(filter=>({fid:filter.fid,rule:copy(filter.rule)}));
  return {available:true,conditions:Array.from(selected,([key,value])=>({key,name:byId.get(key).name??key,value})),workflow:[...(queryFilters.length?[{type:'filter',filters:queryFilters}]:[]),{type:'view',query:[{op:'raw',fields:fields.filter(f=>!f.computed&&!f.fid.startsWith('gw_')).map(f=>f.fid)}]}]};
}
/** Recheck typed keys over the complete candidate set; no label coercion is allowed. */
export function selectDrillRows(rows,conditions) {
  if(conditions.length) {
    const legacyKey=conditions.map(({value})=>value).join('___');
    for(const row of rows)if(conditions.map(({key})=>row[key]).join('___')===legacyKey&&!conditions.every(({key,value})=>Object.hasOwn(row,key)&&Object.is(row[key],value)))throw new Error('输入中存在不同类型或分隔字符造成的聚合键冲突，无法可靠映射组成数据。');
  }
  return rows.filter(row=>conditions.every(({key,value})=>Object.hasOwn(row,key)&&Object.is(row[key],value)));
}
