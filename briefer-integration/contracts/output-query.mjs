// Pure query over an immutable saved output. No SQL, kernel, file I/O or writes.
const fail=(code,message,status=400)=>{throw Object.assign(new Error(message),{code,status,details:{}});};
const requireValue=(value,message)=>{if(!value)fail('INVALID_OUTPUT_QUERY',message);};
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const only=(value,keys)=>object(value)&&Object.keys(value).every(key=>keys.includes(key));
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const operators=new Set(['eq','ne','contains','gt','gte','lt','lte','isNull','notNull']);
const field=value=>typeof value==='string'&&value.length>0&&value.length<=1024;
const scalar=value=>value===null||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value)||typeof value==='string'&&value.length<=1000;
export function validateOutputQuery(args){
  // BrieferClient overwrites dataWorkspaceId with the authorized host project
  // before namespacing projectId. It is wire metadata, never query authority.
  requireValue(only(args,['documentId','outputId','producerBlockId','expectedSchemaHash','expectedRevision','offset','limit','search','filters','sort','projectId','projectName','dataWorkspaceId','sessionId','viewId','viewToken']),'查询包含不支持的字段。');
  requireValue(uuid.test(args.documentId??'')&&uuid.test(args.outputId??'')&&uuid.test(args.producerBlockId??''),'需要当前笔记本、生产块和固定输出的真实 ID。');
  for(const key of ['expectedSchemaHash','expectedRevision'])if(args[key]!==undefined)requireValue(typeof args[key]==='string'&&/^[a-f0-9]{64}$/.test(args[key]),'需要有效的固定版本指纹。');
  requireValue(args.offset===undefined||Number.isSafeInteger(args.offset)&&args.offset>=0&&args.offset<=1000000,'offset 须为 0–1000000。');
  requireValue(args.limit===undefined||Number.isSafeInteger(args.limit)&&args.limit>=1&&args.limit<=500,'每页须为 1–500 行。');
  requireValue(args.search===undefined||typeof args.search==='string'&&args.search.length<=200,'搜索文字最多 200 字符。');
  requireValue(args.filters===undefined||Array.isArray(args.filters)&&args.filters.length<=16,'最多使用 16 个筛选条件。');
  for(const filter of args.filters??[]){
    requireValue(only(filter,['field','op','value'])&&field(filter.field)&&operators.has(filter.op),'筛选字段或操作无效。');
    requireValue(['isNull','notNull'].includes(filter.op)?!Object.hasOwn(filter,'value'):Object.hasOwn(filter,'value')&&scalar(filter.value),'筛选值无效。');
  }
  requireValue(args.sort===undefined||Array.isArray(args.sort)&&args.sort.length<=3,'最多使用 3 个排序字段。');
  const seen=new Set();for(const sort of args.sort??[]){requireValue(only(sort,['field','direction'])&&field(sort.field)&&['asc','desc'].includes(sort.direction)&&!seen.has(sort.field),'排序字段、方向或重复项无效。');seen.add(sort.field);}
  return args;
}
function dateKey(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/.test(value))return null;
  const day=value.slice(0,10),dayTime=Date.parse(day+'T00:00:00Z');
  if(!Number.isFinite(dayTime)||new Date(dayTime).toISOString().slice(0,10)!==day)return null;
  const explicitZone=/(?:Z|[+-]\d{2}:\d{2})$/.test(value),normalized=value.length===10?value+'T00:00:00Z':explicitZone?value:value+'Z';
  const time=Date.parse(normalized);if(!Number.isFinite(time))return null;
  return [time,(value.match(/T\d{2}:\d{2}:\d{2}\.(\d+)/)?.[1]??'').slice(3).padEnd(6,'0')];
}
const compare=(a,b)=>a===b?0:a<b?-1:1;
function typed(column,value,filter=false){
  if(value===null||value===undefined)return null;
  const type=column.type;
  if(type==='number'){requireValue(typeof value==='number'&&Number.isFinite(value),'数值列只能使用有限数字。');return value;}
  if(type==='boolean'){requireValue(typeof value==='boolean','布尔列只能使用 true 或 false。');return value;}
  if(type==='date'){const key=dateKey(value);requireValue(key,'日期列需要明确有效的 ISO 日期或时间。');return key;}
  if(filter)requireValue(typeof value==='string','文本列需要文本值，编号不能隐式转成数字。');
  return typeof value==='object'?JSON.stringify(value):String(value);
}
function typedCompare(column,a,b){
  const left=typed(column,a),right=typed(column,b);
  return column.type==='date'?compare(left[0],right[0])||compare(left[1],right[1]):compare(left,right);
}
export function queryFixedOutput(output,args){
  validateOutputQuery(args);
  if(!output)fail('OUTPUT_NOT_FOUND','此笔记本中找不到固定结果。',404);
  if(output.documentId!==args.documentId||output.outputId!==args.outputId||output.producerBlockId!==args.producerBlockId)fail('OUTPUT_SCOPE','固定输出不属于指定笔记本或生产块。',409);
  if(args.expectedSchemaHash!==undefined&&output.schemaHash!==args.expectedSchemaHash)fail('OUTPUT_VERSION_CONFLICT','结果字段版本已变化，请重新读取固定输出。',409);
  if(!Array.isArray(output.rows)||!Array.isArray(output.columns)||output.duplicateColumns||output.columns.length>2000||output.rows.length>20000||output.snapshotRowCount!==output.rows.length||!Number.isSafeInteger(output.rowCount)||output.rowCount<output.rows.length||!['complete','truncated'].includes(output.completeness)||typeof output.truncated!=='boolean'||output.completeness==='complete'&&(output.truncated||output.rowCount!==output.rows.length)||output.completeness==='truncated'&&!output.truncated)fail('INVALID_OUTPUT_SNAPSHOT','保存的结果不完整或字段无效。',409);
  const columns=new Map(output.columns.map(c=>[c.key??c.name,c]));
  if(columns.size!==output.columns.length)fail('INVALID_OUTPUT_SNAPSHOT','固定结果包含重复字段。',409);
  const getColumn=name=>{if(!columns.has(name))fail('OUTPUT_FIELD_NOT_FOUND','固定结果中没有指定字段。');return columns.get(name);};
  const filters=(args.filters??[]).map(filter=>{
    const column=getColumn(filter.field);
    if(filter.op==='contains')requireValue(!['number','date','boolean'].includes(column.type)&&typeof filter.value==='string','包含筛选仅支持文本列和文本值。');
    else if(!['isNull','notNull'].includes(filter.op)){requireValue(filter.value!==null||['eq','ne'].includes(filter.op),'空值请使用等于、不等于或空值筛选。');typed(column,filter.value,true);}
    return {...filter,column};
  });
  const sorts=(args.sort??[]).map(sort=>({...sort,column:getColumn(sort.field)}));
  const needle=(args.search??'').toLowerCase(),keys=[...columns.keys()];
  let selected=output.rows.map((row,index)=>({row,index})).filter(({row})=>{
    if(needle&&!keys.some(key=>row[key]!=null&&String(row[key]).toLowerCase().includes(needle)))return false;
    return filters.every(({column,field,op,value})=>{
      const actual=row[field]??null;
      if(op==='isNull')return actual===null;if(op==='notNull')return actual!==null;
      if(op==='eq'||op==='ne'){const equal=actual===null||value===null?actual===value:typedCompare(column,actual,value)===0;return op==='eq'?equal:!equal;}
      if(actual===null)return false;
      if(op==='contains')return String(actual).toLowerCase().includes(value.toLowerCase());
      const comparison=typedCompare(column,actual,value);
      return op==='gt'?comparison>0:op==='gte'?comparison>=0:op==='lt'?comparison<0:comparison<=0;
    });
  });
  if(sorts.length)selected.sort((a,b)=>{
    for(const {column,field,direction} of sorts){const left=a.row[field]??null,right=b.row[field]??null;
      // Null values stay last in either direction; ties retain original index.
      const ordering=left===null||right===null?left===right?0:left===null?1:-1:typedCompare(column,left,right)*(direction==='desc'?-1:1);
      if(ordering)return ordering;
    }return a.index-b.index;
  });
  const filteredCount=selected.length,offset=args.offset??0,limit=args.limit??50,rows=selected.slice(offset,offset+limit).map(({row})=>row);
  const fullResultAvailable=output.completeness==='complete'&&output.truncated===false&&output.rowCount===output.rows.length;
  const {rows:unused,...summary}=output;
  return {...summary,rows,offset,limit,filteredCount,returnedRowCount:rows.length,hasMore:offset+rows.length<filteredCount,nextOffset:offset+rows.length<filteredCount?offset+rows.length:null,fullResultAvailable,queryScope:fullResultAvailable?'complete-result':'captured-preview',nullOrdering:'last',stableOrder:'snapshot-row-index',searchCaseSensitive:false,filterCombination:'and',dateWithoutTimezone:'UTC',...(fullResultAvailable?{}:{warning:{code:'SNAPSHOT_TRUNCATED',message:'仅查询已保存的部分结果；筛选计数不代表完整原始结果，未读取未保存的数据。'}})};
}
