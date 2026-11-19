import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import JSZip from 'jszip';
import {check} from '../../analysis-contracts/index.mjs';
import {FILE_LIMITS} from '../../analysis-contracts/files.mjs';

// These are versioned application templates, never user-supplied ZIP/XML programs.
// Only worksheet values/ranges are changed. Styles, theme, fonts and original
// column widths stay as their original XML bytes (including built-in date 58).
const templates={
  summary:['eds-summary-v1.xlsx','c30a6772d4471417e38752e679512ce3ba463b8fa892531e4c8449d69aaf4b79'],
  details:['eds-details-v1.xlsx','fea90ca8afbd2b606d69d323db428e29ddb85d1ffc7fd0d36835d383ae57f476'],
};
const key=(...values)=>JSON.stringify(values);
const natural=(a,b)=>a.localeCompare(b,'zh-CN',{numeric:true});
const letters=n=>{let text='';for(;n>0;n=Math.floor((n-1)/26))text=String.fromCharCode(65+(n-1)%26)+text;return text;};
const attr=(text,name)=>new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(text)?.[1];
const setAttr=(text,name,value)=>{
  const pattern=new RegExp(`\\s${name}="[^"]*"`);
  return pattern.test(text)?text.replace(pattern,` ${name}="${value}"`):`${text} ${name}="${value}"`;
};
const escape=value=>String(value).replace(/_x[0-9a-f]{4}_/gi,match=>'_x005F_'+match.slice(1)).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/[\u0000-\u0008\u000b-\u001f]/g,c=>`_x${c.charCodeAt(0).toString(16).padStart(4,'0')}_`);
const unescape=text=>text.replace(/&#x([0-9a-f]+);|&#(\d+);|&(amp|lt|gt|quot|apos);/gi,(_,hex,num,name)=>hex?String.fromCodePoint(parseInt(hex,16)):num?String.fromCodePoint(Number(num)):({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"})[name]).replace(/_x([0-9a-f]{4})_/gi,(_,n)=>String.fromCharCode(parseInt(n,16)));
const textRuns=xml=>[...xml.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g,'').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(m=>unescape(m[1])).join('');
function readRows(xml,strings) {
  const rows=new Map(),cells=new Map();
  for(const match of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const row={attributes:match[1],cells:new Map()};rows.set(Number(attr(match[1],'r')),row);
    for(const c of (match[2]??'').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const address=attr(c[1],'r'),body=c[2]??'',type=attr(c[1],'t'),raw=/<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      const value=type==='s'?strings[Number(raw)]:type==='inlineStr'?textRuns(body):raw===undefined?null:type==='str'||type==='e'?unescape(raw):Number(raw);
      const cell={attributes:c[1],body,value};row.cells.set(address.replace(/\d+/g,''),cell);cells.set(address,cell);
    }
  }
  return {rows,cells};
}
async function loadTemplate(kind) {
  const [name,sha]=templates[kind],bytes=await readFile(new URL(`./templates/${name}`,import.meta.url));
  check(createHash('sha256').update(bytes).digest('hex')===sha,'REPORT_TEMPLATE_CHANGED','报表模板校验失败，请恢复已登记的模板。');
  const zip=await JSZip.loadAsync(bytes,{checkCRC32:true});
  const sheet=await zip.file('xl/worksheets/sheet1.xml').async('string');
  const stringPart=zip.file('xl/sharedStrings.xml'),stringXml=stringPart?await stringPart.async('string'):'';
  const strings=[...stringXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(m=>textRuns(m[1]));
  return {zip,sheet,...readRows(sheet,strings)};
}
function writeCell(original,address,value,keep=false) {
  let attributes=setAttr(original?.attributes??'','r',address);
  if(keep)return `<c${attributes}>${original?.body??''}</c>`;
  attributes=attributes.replace(/\st="[^"]*"/g,'');
  if(value===null||value===undefined)return `<c${attributes}/>`;
  if(typeof value==='number'){check(Number.isFinite(value),'REPORT_LIMIT','报表数字超出范围');return `<c${attributes}><v>${value}</v></c>`;}
  if(typeof value==='boolean')return `<c${attributes} t="b"><v>${value?1:0}</v></c>`;
  // Inline strings also prevent Excel from treating user text beginning '=' as a formula.
  return `<c${attributes} t="inlineStr"><is><t xml:space="preserve">${escape(value)}</t></is></c>`;
}
function writeRow(original,index,columns,values=new Map(),{clear=false,height}={}) {
  let attributes=setAttr(original.attributes,'r',index);
  attributes=setAttr(attributes,'spans',`1:${columns.length}`);
  if(height!==undefined){attributes=setAttr(attributes,'ht',height);attributes=setAttr(attributes,'customHeight','1');}
  return `<row${attributes}>${columns.map(column=>{
    const cell=original.cells.get(letters(column.original)),address=`${letters(column.index)}${index}`;
    return writeCell(cell,address,values.get(column.index),!clear&&!values.has(column.index));
  }).join('')}</row>`;
}
function compensated(values) {let sum=0,correction=0;for(const value of values){const adjusted=value-correction,next=sum+adjusted;correction=(next-sum)-adjusted;sum=next;}return sum;}
const serial=date=>date.getTime()/86400000+25569;
function createGroups(selected) {
  const stations = new Map();
  let addedIssueCount = 0;
  for (const row of selected) {
    if (!stations.has(row.station)) stations.set(row.station, { name: row.station, original: false,
      total: 127, channels: new Map(), issues: new Map(), records: [] });
    const station = stations.get(row.station);
    if (!station.channels.has(row.line)) station.channels.set(row.line, new Set());
    station.channels.get(row.line).add(row.instance);
    if (!station.issues.has(row.issue)) {
      station.issues.set(row.issue, { issue: row.issue, display: row.issue, row: 11, added: true, records: [] });
      addedIssueCount++;
    }
    station.issues.get(row.issue).records.push(row);
    station.records.push(row);
  }
  for (const station of stations.values()) {
    for (const [line, instances] of station.channels) station.channels.set(line, [...instances].sort(natural));
    station.issues = [...station.issues.values()].sort((a, b) => natural(a.issue, b.issue));
  }
  const groups = [...stations.values()].sort((a, b) => natural(a.name, b.name));
  return { groups, addedIssueCount, addedStationCount: groups.length };
}
function createColumns(groups) {
  const names = [...new Set(groups.flatMap(group => [...group.channels.keys()]))].sort(natural);
  const columns = Array.from({ length: 5 }, (_, index) => ({ index: index + 1, original: index + 1, role: 'label' }));
  const lines = [];
  const sides = names.length > 1 ? ['left', 'right'] : ['left'];
  const splitAt = Math.ceil(names.length / 2);
  for (const side of sides) {
    for (const name of (side === 'left' ? names.slice(0, splitAt) : names.slice(splitAt))) {
      const first = columns.length + 1;
      const slots = Math.max(2, ...groups.map(group => group.channels.get(name)?.length ?? 0));
      for (let slot = 0; slot < slots; slot++) {
        columns.push({ index: columns.length + 1, original: (side === 'left' ? 6 : 19) + Math.min(slot, 1), role: 'data', side, line: name, slot });
      }
      lines.push({ line: name, label: name, side, first, last: columns.length, added: true });
    }
    columns.push({ index: columns.length + 1, original: side === 'left' ? 18 : 27, role: 'total', side });
  }
  check(columns.length <= FILE_LIMITS.columns, 'REPORT_LIMIT', '模板扩展超过 256 列，请缩小筛选范围。');
  return { columns, lines, sides };
}
async function finish(template,sheet) {
  const {zip}=template;zip.file('xl/worksheets/sheet1.xml',sheet);
  // Values are computed from this request. Remove obsolete external caches and
  // calculation links so Excel never prompts for the old EDS source workbook.
  for(const name of Object.keys(zip.files))if(name.startsWith('xl/externalLinks/')||name==='xl/calcChain.xml')zip.remove(name);
  for(const name of ['xl/workbook.xml','xl/_rels/workbook.xml.rels','[Content_Types].xml']){
    const file=zip.file(name);if(!file)continue;let xml=await file.async('string');
    xml=xml.replace(/<externalReferences\b[^>]*>[\s\S]*?<\/externalReferences>/g,'').replace(/<Relationship\b[^>]*(?:externalLink|calcChain)[^>]*\/>/g,'').replace(/<Override\b[^>]*(?:externalLinks|calcChain)[^>]*\/>/g,'');
    zip.file(name,xml);
  }
  return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE',compressionOptions:{level:6}});
}
function summarySheet(template,args,report) {
  const {groups,addedIssueCount,addedStationCount}=createGroups(report.selected),{columns,lines,sides}=createColumns(groups);
  const plannedRows=9+groups.reduce((sum,group)=>sum+group.issues.length*2+2+(group.original?0:1),0);
  check(plannedRows<=FILE_LIMITS.rows&&plannedRows*columns.length<=FILE_LIMITS.cells,'REPORT_LIMIT','扩展模板超过行数或单元格限制，请缩小筛选范围。');
  const originalData=/<sheetData>[\s\S]*?<\/sheetData>/,allRows=[],merges=['D7:D8','E2:E3','E4:E6'];
  const totals=Object.fromEntries(columns.filter(c=>c.role==='total').map(c=>[c.side,c.index]));
  for(const side of sides){const start=side==="left"?6:totals.left+1,end=letters(totals[side]);merges.push(`${letters(start)}1:${end}1`,`${end}7:${end}8`);}
  for(const line of lines)merges.push(`${letters(line.first)}7:${letters(line.last)}7`);
  for(let r=1;r<=8;r++) {
    const updates=new Map();
    if(r===1){updates.set(4,serial(new Date(`${args.date}T00:00:00Z`)));updates.set(5,args.shift);}
    for(const c of columns.filter(c=>c.role==='data')){
      const line=lines.find(line=>line.line===c.line);
      if(r===1&&c.index!==6&&c.index!==totals.left+1)updates.set(c.index,null);
      if(r===2)updates.set(c.index,line.label);
      if(r===3)updates.set(c.index,line.line);
      if(r>=4&&r<=6)updates.set(c.index,null);
      if(r===7)updates.set(c.index,c.slot===0?line.label:null);
      if(r===8)updates.set(c.index,`${c.slot+1}#`);
    }
    if(r===1&&totals.right)updates.set(totals.left+1,"报警统计");
    allRows.push(writeRow(template.rows.get(r),r,columns,updates));
  }
  let next=9;const ranges=[],missingLines=lines.filter(l=>!report.selected.some(r=>r.line===l.line)).map(l=>l.line),groupCoverage=[];
  const availableLines=new Set(report.selected.map(r=>r.line));
  for(const group of groups) {
    const first=next;
    // Original three machine families retain their top headers. New station
    // families get the same channel-header styling directly above their data.
    if(!group.original){
      const values=new Map([[1,group.name],[2,null],[3,args.shift],[4,null],[5,'通道']]);
      for(const c of columns.filter(c=>c.role==='data'))values.set(c.index,group.channels.get(c.line)?.[c.slot]??null);
      for(const c of columns.filter(c=>c.role==='total'))values.set(c.index,'SUM');
      const channelRow={...template.rows.get(8),cells:new Map(template.rows.get(8).cells)};
      channelRow.cells.set('A',template.rows.get(9).cells.get('A'));
      allRows.push(writeRow(channelRow,next++,columns,values,{clear:true,height:33}));
    }
    const dataStart=next;
    for(const issue of group.issues){
      const countRow=next;merges.push(`D${countRow}:D${countRow+1}`);
      const metrics=new Map();
      for(const record of issue.records){const k=key(record.line,record.instance);if(!metrics.has(k))metrics.set(k,[]);metrics.get(k).push(record.seconds);}
      for(let offset=0;offset<2;offset++){
        const values=new Map([[3,args.shift]]);
        if(issue.added||!group.original){values.set(2,issue.issue);values.set(4,offset===0?issue.display:null);values.set(5,offset===0?'次数':'时间(min)');}
        values.set(1,next===first?group.name:null);
        for(const c of columns.filter(c=>c.role==='data')){
          const instance=group.channels.get(c.line)?.[c.slot],numbers=metrics.get(key(c.line,instance))??[];
          values.set(c.index,availableLines.has(c.line)&&instance?(offset===0?numbers.length:compensated(numbers)/60):null);
        }
        for(const side of sides){const nums=columns.filter(c=>c.role==='data'&&c.side===side).map(c=>values.get(c.index)).filter(v=>typeof v==='number');values.set(totals[side],nums.length?compensated(nums):null);}
        const original=template.rows.get(issue.row+offset);
        // Existing rows keep their exact heights; only appended descriptions
        // may grow to fit, instead of being cut to the template's short text.
        const h=issue.added?Math.max(Number(attr(original.attributes,'ht')??16.5),Math.min(120,Math.ceil(issue.issue.length/54)*8.5)):undefined;
        allRows.push(writeRow(original,next++,columns,values,{height:h}));
      }
    }
    const lastIssue=next-1;merges.push(`D${next}:D${next+1}`);
    for(let offset=0;offset<2;offset++){
      const values=new Map([[1,null],[2,null],[3,args.shift],[4,offset===0?'TLL':null],[5,offset===0?'次数':'时间(min)']]);
      for(const c of columns.filter(c=>c.role==='data')){const instance=group.channels.get(c.line)?.[c.slot],records=group.records.filter(r=>r.line===c.line&&r.instance===instance);values.set(c.index,availableLines.has(c.line)&&instance?(offset===0?records.length:compensated(records.map(r=>r.seconds))/60):null);}
      for(const side of sides){const nums=columns.filter(c=>c.role==='data'&&c.side===side).map(c=>values.get(c.index)).filter(v=>typeof v==='number');values.set(totals[side],nums.length?compensated(nums):null);}
      allRows.push(writeRow(template.rows.get(group.total+offset),next++,columns,values));
    }
    merges.push(`A${first}:A${next-1}`);ranges.push({first:dataStart,last:lastIssue});
    groupCoverage.push({name:group.name,firstRow:first,subtotalRow:next-2,rowCount:group.records.length,totalSeconds:compensated(group.records.map(r=>r.seconds))});
  }
  allRows.push(writeRow(template.rows.get(347),next,columns,new Map(),{clear:true}));
  check(next*columns.length<=FILE_LIMITS.cells&&next<=FILE_LIMITS.rows,'REPORT_LIMIT','扩展模板超过行数或单元格限制，请缩小筛选范围。');
  let sheet=template.sheet.replace(originalData,`<sheetData>${allRows.join('')}</sheetData>`).replace(/<dimension\b[^>]*\/>/,`<dimension ref="A1:${letters(columns.length)}${next}"/>`).replace(/<mergeCells\b[^>]*>[\s\S]*?<\/mergeCells>/,`<mergeCells count="${merges.length}">${merges.map(ref=>`<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`);
  // Keep both original conditional-formatting rule bodies; extend their scopes
  // to newly inserted issue rows and columns, excluding subtotal/header rows.
  sheet=sheet.replace(/<conditionalFormatting\b([^>]*)>/g,(_,attributes)=>{
    const refs=sides.flatMap(side=>ranges.map(range=>`${letters(side==='left'?6:totals.left+1)}${range.first}:${letters(totals[side]-1)}${range.last}`));
    return `<conditionalFormatting${setAttr(attributes,'sqref',refs.join(' '))}>`;
  });
  const coverage={matchedRows:report.selected.length,unmatchedRows:0,totalRows:report.selected.length,addedIssueCount,addedStationCount,addedLineCount:lines.filter(l=>l.added).length,groups:groupCoverage};
  const warnings=[`按工作日 ${args.date}、${args.shift}统计；夜班跨午夜仍归原工作日。`,`沿用表2样式，新增 ${addedIssueCount} 个异常项目、${addedStationCount} 个工站；所选 ${report.selected.length} 条明细全部计入汇总。`];
  if(missingLines.length)warnings.push(`所选记录未覆盖模板线体 ${missingLines.join('、')}，相应结果留空；不代表已确认零报警。`);
  warnings.push('小计包含该组全部选中异常；所有数值均取自本次筛选的明细。','Excel 为结果快照，修改明细后需回网站重新生成汇总。');
  return {sheet,coverage,warnings};
}
function detailsSheet(template,report,fields) {
  const columns=fields.map((_,i)=>({index:i+1,original:i+1})),rows=[writeRow(template.rows.get(1),1,columns)];
  for(const [index,record] of report.selected.entries()){
    const values=new Map(fields.map((name,i)=>[i+1,name==='Start time'?serial(record.start):name==='End time'?serial(record.end):name==='工作日'?serial(new Date(`${record.workday}T00:00:00Z`)):record.row[name]??null]));
    rows.push(writeRow(template.rows.get(2),index+2,columns,values,{clear:true}));
  }
  const end=rows.length;
  return template.sheet.replace(/<sheetData>[\s\S]*?<\/sheetData>/,`<sheetData>${rows.join('')}</sheetData>`).replace(/<dimension\b[^>]*\/>/,`<dimension ref="A1:N${end}"/>`);
}
export async function generateTemplateReports({args,report,fields}) {
  const [summaryTemplate,detailsTemplate]=await Promise.all([loadTemplate('summary'),loadTemplate('details')]);
  const {sheet,coverage,warnings}=summarySheet(summaryTemplate,args,report);
  const [summary,details]=await Promise.all([finish(summaryTemplate,sheet),finish(detailsTemplate,detailsSheet(detailsTemplate,report,fields))]);
  return {summary,details,templateCoverage:coverage,warnings,templateVersion:'eds-v1'};
}
