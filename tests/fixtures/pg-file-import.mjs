/** Deterministic synthetic data. The oracle is defined before the workbook writer,
 * not derived from the production parser or the imported database table. */
import {createHash} from 'node:crypto';
import * as XLSX from 'xlsx';

export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const pad=value=>String(value).padStart(6,'0');
const csvCell=value=>value===null?'':`"${String(value).replaceAll('"','""')}"`;

export function businessFileFixtures({rowCount=1007}={}){
  if(!Number.isSafeInteger(rowCount)||rowCount<501||rowCount>10000)throw new Error('Fixture must exercise full imports beyond the preview without excessive size');
  const columns=[
    {name:'订单编号',type:'text'},{name:'客户编号',type:'text'},{name:'超长编号',type:'text'},
    {name:'金额',type:'number'},{name:'数量',type:'number'},{name:'已付款',type:'boolean'},
    {name:'发生时间',type:'date'},{name:'带时区时间',type:'text'},
    {name:'备注',type:'text'},{name:'后段混合值',type:'text'},{name:'可空值',type:'text'},
  ];
  const rows=Array.from({length:rowCount},(_,i)=>({
    订单编号:pad(i+1),客户编号:`C${i%7+1}`,超长编号:String(12345678901234567890n+BigInt(i)),
    金额:(i%37+1)*1.25,数量:i%5+1,已付款:i%2===0,
    发生时间:`2026-10-${String(i%28+1).padStart(2,'0')}T09:01:02.123`,
    带时区时间:`2026-10-${String(i%28+1).padStart(2,'0')}T17:01:02.123456+08:00`,
    备注:i%41===0?'中文,逗号\n第二行 "引号"':i%17===0?'=文字，不执行公式':`记录${i+1}`,
    后段混合值:i<650?String(i):`待核查${i}`,可空值:i%11===0?null:`V${i%3}`,
  }));
  const customers=Array.from({length:7},(_,i)=>({客户编号:`C${i+1}`,区域:i%2?'南区':'北区',客户名称:`验收客户${i+1}`}));
  const book=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['说明'],['这是说明页，不是销售明细。请按明确选定的工作表导入。']]),'说明');
  const matrix=[['隔离验收销售明细：表头在第 2 行'],columns.map(c=>c.name),...rows.map(row=>columns.map(c=>row[c.name]))];
  const sheet=XLSX.utils.aoa_to_sheet(matrix);
  // True Excel numeric dates, including non-zero milliseconds, exercise the
  // 1900-date-system path. Offset/microsecond timestamps stay exact text.
  const epoch=Date.UTC(1899,11,30);
  for(let i=0;i<rowCount;i++)sheet[XLSX.utils.encode_cell({r:i+2,c:6})]={t:'n',v:(Date.parse(rows[i].发生时间+'Z')-epoch)/86400000,z:'yyyy-mm-dd hh:mm:ss.000'};
  // The first 650 values are numeric Excel cells; the late text must affect
  // whole-column inference, rather than only a preview sample.
  for(let i=0;i<Math.min(650,rowCount);i++)sheet[XLSX.utils.encode_cell({r:i+2,c:9})]={t:'n',v:i,z:'0'};
  XLSX.utils.book_append_sheet(book,sheet,'销售明细');
  XLSX.utils.book_append_sheet(book,XLSX.utils.json_to_sheet(customers),'客户');
  const xlsxBytes=XLSX.write(book,{type:'buffer',bookType:'xlsx'});
  const csvColumns=columns.filter(c=>['订单编号','超长编号','金额','带时区时间','备注','可空值'].includes(c.name));
  const csvRows=rows.map(row=>Object.fromEntries(csvColumns.map(c=>[c.name,row[c.name]])));
  const csvBytes=Buffer.from('\ufeff'+[csvColumns.map(c=>csvCell(c.name)).join(','),...csvRows.map(row=>csvColumns.map(c=>csvCell(row[c.name])).join(','))].join('\r\n')+'\r\n');
  const decimalRows=[{serial:'000001',decimal_exact:'1234567890.12345678901234567890'},{serial:'000002',decimal_exact:'0.10000000000000000000000001'}];
  const decimalBytes=Buffer.from('serial,decimal_exact\r\n'+decimalRows.map(row=>`${csvCell(row.serial)},${csvCell(row.decimal_exact)}`).join('\r\n')+'\r\n');
  const totals={rows:rowCount,amountCents:rows.reduce((n,r)=>n+Math.round(r.金额*100),0),quantity:rows.reduce((n,r)=>n+r.数量,0),nullCount:rows.filter(r=>r.可空值===null).length};
  return {
    xlsx:{filename:'销售验收.xlsx',bytes:xlsxBytes,sha256:sha256(xlsxBytes),options:{sheet:'销售明细',headerRow:2},columns,rows,sheets:['说明','销售明细','客户'],customers},
    csv:{filename:'销售验收.csv',bytes:csvBytes,sha256:sha256(csvBytes),options:{columnTypes:csvColumns.map((column,index)=>({column:index+1,type:column.type}))},columns:csvColumns,rows:csvRows},
    decimal:{filename:'高精度小数验收.csv',bytes:decimalBytes,sha256:sha256(decimalBytes),options:{},columns:[{name:'serial',type:'text'},{name:'decimal_exact',type:'text'}],rows:decimalRows},
    totals,
  };
}

export const businessImportAcceptancePlan={
  mode:'opt-in isolated live PostgreSQL, no LLM',
  resources:'New random workspace, external PostgreSQL connection, dedicated schema(s) and restricted temporary role; never import into an existing user table',
  cases:[
    'Original file SHA256 and complete bytes unchanged before/after import',
    'Explicit selected schema; built-in/default connection and disabled write capability denied',
    'Multiple sheets require exact selection; selected sales sheet uses header row 2, other sheets remain unimported',
    '1007 XLSX/CSV rows and all declared columns read back and compared with an independent oracle',
    'Leading-zero and 20-digit identifiers, late mixed values, NULL, booleans, Unicode, quotes, newlines and timestamp precision preserved',
    'Same operation retry and concurrent retry return one committed result; same identity with changed input is rejected',
    'Existing same-name target table is never replaced, truncated, appended to or otherwise changed',
    'Wrong workspace/file/version/hash/connection/schema and unauthorized role denied with no table writes',
    'Committed receipt identifies exact file, parsing options, connection revision, schema, table and row/column counts',
    'Freshly imported table appears through official catalog/discovery; existing read-only SQL gateway still rejects DDL',
    'Failure does not produce a successful receipt or leave a partial ready table; owned resources cleaned after all jobs stop',
  ],
};
