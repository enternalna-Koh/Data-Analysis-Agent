import {Worker} from 'node:worker_threads';
import {ConnectionError,check} from './errors.mjs';

export const FILE_IMPORT_LIMITS=Object.freeze({bytes:12*1024*1024,rows:100000,columns:256,cells:2000000});
export const FILE_IMPORT_FORMATS=Object.freeze(['xlsx','xls','csv']);
let activeWorkers=0;
export function importOptions(value={}){
  check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>['sheet','headerRow','columnTypes'].includes(k)),'文件解析选项无效。','INVALID_FILE_IMPORT');
  if(value.sheet!==undefined)check(typeof value.sheet==='string'&&value.sheet.length>0&&value.sheet.length<=255&&!value.sheet.includes('\0'),'工作表名称无效。','INVALID_FILE_IMPORT');
  if(value.headerRow!==undefined)check(Number.isInteger(value.headerRow)&&value.headerRow>=1&&value.headerRow<=100001,'表头行无效。','INVALID_FILE_IMPORT');
  if(value.columnTypes!==undefined){
    check(Array.isArray(value.columnTypes)&&value.columnTypes.length<=256,'字段类型选项无效。','INVALID_FILE_IMPORT');
    const seen=new Set();for(const c of value.columnTypes){check(c&&Object.keys(c).every(k=>['column','type'].includes(k))&&Number.isInteger(c.column)&&c.column>=1&&c.column<=256&&!seen.has(c.column)&&['text','number','boolean','date'].includes(c.type),'字段类型选项无效。','INVALID_FILE_IMPORT');seen.add(c.column);}
  }
  return {headerRow:value.headerRow??1,...(value.sheet===undefined?{}:{sheet:value.sheet}),...(value.columnTypes===undefined?{}:{columnTypes:value.columnTypes.map(c=>({...c})).sort((a,b)=>a.column-b.column)})};
}
const messages={SHEET_REQUIRED:'工作簿包含多个工作表，请先预览并指定 sheet。',SHEET_NOT_FOUND:'工作表不存在，请核对原文件。',FORMULA_RESULT_MISSING:'公式缺少已保存的计算结果，请先在 Excel 计算并保存。',EXCEL_CELL_ERROR:'工作表含错误单元格，请修正后导入。',TYPE_CONFLICT:'字段不能安全转换为所选类型，请核对类型或保留文本。',CSV_INVALID:'CSV 引号、列数或 UTF-8 编码无效。',EMPTY_SHEET:'所选表头下没有数据。',INVALID_HEADER:'所选表头行不在文件范围内。',INVALID_DATE:'文件日期无效。',SHEET_LIMIT:'文件超过行列上限。',ROW_LIMIT:'文件超过 100000 行。',CELL_LIMIT:'文件超过 200 万单元格。',FILE_TOO_LARGE:'文件超过 12 MB。'};
export function parseImportFile({filename,bytes,options={}}, {timeoutMs=30000}={}){
  const format=String(filename).match(/\.([^.]+)$/)?.[1]?.toLowerCase();
  check(FILE_IMPORT_FORMATS.includes(format),'仅支持 Excel 和 CSV 文件。','UNSUPPORTED_FILE');
  check(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=FILE_IMPORT_LIMITS.bytes,'文件不能为空或超过 12 MB。','FILE_TOO_LARGE',413);
  const normalized=importOptions(options);
  if(format==='csv')check(normalized.sheet===undefined,'CSV 文件不能指定工作表。','INVALID_FILE_IMPORT');
  check(activeWorkers<2,'文件解析繁忙，请稍后沿用原操作重试。','FILE_IMPORT_BUSY',503);
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./file-import-worker.mjs',import.meta.url),{workerData:{format,bytes,options:normalized},resourceLimits:{maxOldGenerationSizeMb:512},execArgv:[]});let done=false;
    activeWorkers++;
    const finish=(error,value)=>{if(done)return;done=true;activeWorkers--;clearTimeout(timer);void worker.terminate();error?reject(error):resolve(value);};
    const timer=setTimeout(()=>finish(new ConnectionError('FILE_TIMEOUT','文件解析超时，请缩小文件后重试。',504)),timeoutMs);
    worker.once('message',result=>result.ok?finish(null,result.value):finish(new ConnectionError(Object.hasOwn(messages,result.code)?result.code:'FILE_PARSE_FAILED',messages[result.code]??'文件无法安全解析，请核对表头、格式和字段类型。')));
    worker.once('error',()=>finish(new ConnectionError('FILE_PARSE_FAILED','文件解析失败。')));
    worker.once('exit',()=>{if(!done)finish(new ConnectionError('FILE_PARSE_FAILED','文件解析进程未完成。'));});
  });
}
