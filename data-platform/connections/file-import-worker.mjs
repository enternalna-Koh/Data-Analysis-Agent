import {parentPort,workerData} from 'node:worker_threads';
import {importSheet} from '../../graphic-analysis/file-adapter/excel.mjs';
import {normalizeSheet} from '../../graphic-analysis/file-adapter/normalize.mjs';

const fail=code=>{throw Object.assign(new Error(code),{code});};
function decimalIdentity(value){
  const match=/^([+-]?)(\d*\.?\d+)(?:e([+-]?\d+))?$/i.exec(value.trim());
  if(!match)return null;
  const fraction=match[2].split('.')[1]?.length??0;
  let digits=match[2].replace('.','').replace(/^0+/,'');
  if(!digits)return '0';
  let power=Number(match[3]??0)-fraction;
  while(digits.endsWith('0')){digits=digits.slice(0,-1);power++;}
  return `${match[1]==='-'?'-':''}${digits}e${power}`;
}
function csvRows(bytes,headerRow){
  let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/^\uFEFF/,'');}catch{fail('CSV_INVALID');}
  if(text.includes('\0'))fail('CSV_INVALID');
  const rows=[];let row=[],cell='',quoted=false,closed=false;
  const pushCell=()=>{row.push(cell);cell='';closed=false;if(row.length>256)fail('SHEET_LIMIT');};
  const pushRow=()=>{pushCell();rows.push(row);row=[];if(rows.length>100001)fail('ROW_LIMIT');};
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){if(c==='"'){if(text[i+1]==='"'){cell+='"';i++;}else{quoted=false;closed=true;}}else cell+=c;continue;}
    if(c==='"'){if(cell||closed)fail('CSV_INVALID');quoted=true;}
    else if(c===',')pushCell();
    else if(c==='\r'||c==='\n'){if(c==='\r'&&text[i+1]==='\n')i++;pushRow();}
    else {if(closed)fail('CSV_INVALID');cell+=c;}
  }
  if(quoted)fail('CSV_INVALID');
  if(cell||row.length||closed)pushRow();
  const width=rows[headerRow-1]?.length??0;
  if(!width)fail('INVALID_HEADER');
  if(rows.slice(headerRow).some(row=>row.length!==width&&row.some(v=>v!=='')))fail('CSV_INVALID');
  if(rows.length*width>2000000)fail('CELL_LIMIT');
  return rows.map((row,index)=>(index<headerRow-1?Array(width).fill(''):row).map(text=>{
    if(text==='')return {value:null,text,kind:'text'};
    if(/^(true|false)$/i.test(text))return {value:text.toLowerCase()==='true',text,kind:'boolean'};
    // Preserve identifiers, timestamps, long decimals and long integers verbatim.
    // A numeric column is inferred only when conversion is safely representable.
    const numeric=/^[-+]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(text),number=Number(text);
    const significant=text.replace(/^[+-]?0*|[.eE+-]/g,'').length;
    if(numeric&&Number.isFinite(number)&&significant<=15&&(!Number.isInteger(number)||Number.isSafeInteger(number))&&decimalIdentity(text)===decimalIdentity(String(number)))return {value:number,text,kind:'number'};
    return {value:text,text,kind:'text'};
  }));
}
try{
  const {format,bytes,options}=workerData;
  // Keep text numbers intact until our lossless conversion check. The shared
  // Excel normalizer otherwise converts explicit numeric overrides via Number.
  const decoding={...options,columnTypes:(options.columnTypes??[]).filter(c=>c.type!=='number')};
  const parsed=format==='csv'?normalizeSheet(csvRows(bytes,options.headerRow??1),decoding):importSheet(bytes,decoding);
  for(const override of options.columnTypes??[]){
    if(override.type!=='number')continue;
    const column=parsed.columns[override.column-1];if(!column)fail('TYPE_CONFLICT');
    for(const row of parsed.rows){
      const value=row[column.name];if(value===null)continue;
      const number=Number(value);
      if(!['number','string'].includes(typeof value)||!Number.isFinite(number)||Number.isInteger(number)&&!Number.isSafeInteger(number)||typeof value==='string'&&(!decimalIdentity(value)||decimalIdentity(value)!==decimalIdentity(String(number))))fail('TYPE_CONFLICT');
      row[column.name]=number;
    }
    column.type='number';
  }
  const used=new Set(),warnings=[...(parsed.warnings??[])];
  const columns=parsed.columns.map((column,index)=>{
    let physicalName=column.name;
    if(Buffer.byteLength(physicalName,'utf8')>63||physicalName.includes('\0')||used.has(physicalName)){
      const base=`column_${index+1}`;let suffix=1;physicalName=base;
      while(used.has(physicalName)||parsed.columns.some(c=>c.name===physicalName))physicalName=`${base}_${suffix++}`;
      warnings.push(`字段「${column.name}」使用物理列名 ${physicalName}；原字段名称保留在映射中。`);
    }
    used.add(physicalName);
    return {name:column.name,physicalName,type:column.type,storageType:column.type==='number'?'numeric':column.type==='boolean'?'boolean':'text'};
  });
  for(const row of parsed.rows)for(const c of columns)if(typeof row[c.name]==='string'&&row[c.name].includes('\0'))fail('TYPE_CONFLICT');
  parentPort.postMessage({ok:true,value:{columns,rows:parsed.rows,rowCount:parsed.rowCount,sheet:parsed.selectedSheet??null,headerRow:options.headerRow??1,warnings}});
}catch(error){parentPort.postMessage({ok:false,code:error.code??'FILE_PARSE_FAILED'});}
