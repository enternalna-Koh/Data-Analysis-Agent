import { FILE_LIMITS } from '../../analysis-contracts/files.mjs';

const fail=code=>{throw Object.assign(new Error(code),{code});};
export function readCsvRows(bytes,delimiter=','){
  let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/^\uFEFF/,'');}catch{fail('CSV_INVALID');}
  if(text.includes('\0'))fail('CSV_INVALID');
  const rows=[];let row=[],cell='',quoted=false,closed=false,count=0;
  const pushCell=()=>{row.push(cell);cell='';closed=false;if(row.length>FILE_LIMITS.columns)fail('SHEET_LIMIT');if(++count>FILE_LIMITS.cells)fail('CELL_LIMIT');};
  const pushRow=()=>{pushCell();rows.push(row);row=[];if(rows.length>FILE_LIMITS.rows+1)fail('ROW_LIMIT');};
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){if(c==='"'){if(text[i+1]==='"'){cell+='"';i++;}else{quoted=false;closed=true;}}else cell+=c;continue;}
    if(c==='"'){if(cell||closed)fail('CSV_INVALID');quoted=true;}
    else if(c===delimiter||delimiter===null&&rows.length===0&&(c===','||c===';')){delimiter=c;pushCell();}
    else if(c==='\r'||c==='\n'){if(c==='\r'&&text[i+1]==='\n')i++;pushRow();}
    else {if(closed)fail('CSV_INVALID');cell+=c;}
  }
  if(quoted)fail('CSV_INVALID');
  if(cell||row.length||closed)pushRow();
  return rows;
}
