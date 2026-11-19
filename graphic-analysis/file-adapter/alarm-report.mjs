import ExcelJS from 'exceljs';
import { check } from '../../analysis-contracts/index.mjs';
import { FILE_LIMITS } from '../../analysis-contracts/files.mjs';
import { importSheet } from './excel.mjs';
import { generateTemplateReports } from './alarm-report-template.mjs';

export const ALARM_FIELDS = ['LineType','Line','Station','Instance','Event','DT Types','Classifications','Alarm Code','Issue Description','Start time','End time','DT（s）','工作日','班次'];
export const EMPTY_ISSUE = '未填写异常描述';
const compare = (a,b) => a.localeCompare(b,'zh-CN',{numeric:true});
const requiredText = (value,name,row) => {
  check(typeof value === 'string' && value.trim() && value.length <= 32767,'INVALID_REPORT_SOURCE',`第 ${row} 行「${name}」必须为非空文本`);
  return value;
};
export function exactDate(value,label='工作日') {
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value,'INVALID_REPORT_DATE',`${label}必须是有效的 YYYY-MM-DD 日期`);
  return value;
}
function timestamp(value,name,row) {
  // The shared Excel adapter normalizes an exact-midnight serial to a date-only
  // string even for a datetime column. It still represents a precise midnight.
  if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)){exactDate(value,`第 ${row} 行「${name}」`);return new Date(`${value}T00:00:00Z`);}
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z?$/.test(value),'INVALID_REPORT_SOURCE',`第 ${row} 行「${name}」不是明确的日期时间`);
  exactDate(value.slice(0,10),`第 ${row} 行「${name}」`);
  const time=value.slice(11).replace(/Z$/,'').split(':');
  check(Number(time[0])<24 && Number(time[1])<60 && Number(time[2])<60,'INVALID_REPORT_SOURCE',`第 ${row} 行「${name}」时间无效`);
  const date=new Date(value.replace(' ','T').replace(/Z?$/,'Z'));
  check(Number.isFinite(date.getTime()),'INVALID_REPORT_SOURCE',`第 ${row} 行「${name}」时间无效`);
  return date;
}
const sumCorrections=new WeakMap();
function add(target,seconds) {
  const adjusted=seconds-(sumCorrections.get(target)??0),sum=target.seconds+adjusted;
  sumCorrections.set(target,(sum-target.seconds)-adjusted);
  target.count++; target.seconds=sum;
  check(Number.isFinite(target.seconds) && target.seconds <= Number.MAX_SAFE_INTEGER,'REPORT_LIMIT','累计时长超出安全数值范围');
}
const metric = () => ({count:0,seconds:0});
const finish = value => ({...value,minutes:value.seconds/60});
const tuple = (...values) => JSON.stringify(values);

// Input is the complete parsed sheet, never a model's preview or Notebook sample.
export function aggregateAlarmReport(parsed,args) {
  exactDate(args.date);
  check(['白班','夜班'].includes(args.shift),'INVALID_REPORT_SHIFT','班次必须是白班或夜班');
  check(Array.isArray(parsed.rows) && parsed.rows.length > 0 && parsed.rows.length <= FILE_LIMITS.rows,'REPORT_LIMIT','源明细必须包含 1 到 100000 行');
  const names=(parsed.columns??[]).map(c=>c.name);
  check(names.length<=FILE_LIMITS.columns && ALARM_FIELDS.every(name=>names.includes(name)) && new Set(names).size===names.length,'INVALID_REPORT_FIELDS','源文件缺少必需字段或表头重复',{required:ALARM_FIELDS,missing:ALARM_FIELDS.filter(name=>!names.includes(name))});
  check(!(parsed.warnings??[]).some(message=>message.includes('重复表头')),'INVALID_REPORT_FIELDS','源文件包含重复表头，不能确定统计字段');
  const normalized=parsed.rows.map((row,index)=>{
    const at=index+2,workday=exactDate(row['工作日'],`第 ${at} 行工作日`),shift=requiredText(row['班次'],'班次',at);
    check(['白班','夜班'].includes(shift),'INVALID_REPORT_SOURCE',`第 ${at} 行班次不是白班或夜班`);
    const line=requiredText(row.Line,'Line',at),station=requiredText(row.Station,'Station',at),instance=requiredText(row.Instance,'Instance',at);
    const rawIssue=row['Issue Description'];
    check(rawIssue==null || typeof rawIssue==='string','INVALID_REPORT_SOURCE',`第 ${at} 行异常描述必须是文本`);
    const issue=rawIssue?.trim()?rawIssue:EMPTY_ISSUE,seconds=row['DT（s）'];
    check(typeof seconds==='number' && Number.isFinite(seconds) && seconds>=0 && seconds<=Number.MAX_SAFE_INTEGER,'INVALID_REPORT_DURATION',`第 ${at} 行 DT（s）必须为非负有限数值`);
    const start=timestamp(row['Start time'],'Start time',at),end=timestamp(row['End time'],'End time',at);
    check(end>=start,'INVALID_REPORT_SOURCE',`第 ${at} 行结束时间早于开始时间`);
    for(const field of ALARM_FIELDS) check(row[field]==null || (typeof row[field]==='string'&&row[field].length<=32767) || (typeof row[field]==='number'&&Number.isFinite(row[field])) || typeof row[field]==='boolean','INVALID_REPORT_SOURCE',`第 ${at} 行「${field}」不是可导出的单元格值或文本过长`);
    return {row,line,station,instance,issue,seconds,workday,shift,start,end};
  });
  const period=normalized.filter(row=>row.workday===args.date && row.shift===args.shift),filters=args.filters??{};
  const filterMap={lines:'line',stations:'station',instances:'instance',issues:'issue'};
  const warnings=[...(parsed.warnings??[])];
  for(const [key,field] of Object.entries(filterMap)) {
    const present=new Set(period.map(row=>row[field]));
    const missing=(filters[key]??[]).filter(value=>!present.has(value));
    if(missing.length)warnings.push(`所选工作日和班次未覆盖${({lines:'线体',stations:'站点',instances:'实例',issues:'异常描述'})[key]}：${missing.join('、')}；未填充为 0。`);
  }
  const selected=period.filter(row=>Object.entries(filterMap).every(([key,field])=>!filters[key]?.length || filters[key].includes(row[field])));
  check(selected.length,'REPORT_NO_DATA','所选工作日、班次和筛选条件没有明细，未生成空报表',{date:args.date,shift:args.shift,warnings});
  const stations=new Map(),total=metric();
  for(const row of selected) {
    if(!stations.has(row.station))stations.set(row.station,{station:row.station,...metric(),channels:new Map(),issues:new Map()});
    const group=stations.get(row.station),key=tuple(row.line,row.instance);
    if(!group.channels.has(key))group.channels.set(key,{line:row.line,instance:row.instance,...metric()});
    if(!group.issues.has(row.issue))group.issues.set(row.issue,{issue:row.issue,...metric(),channels:new Map()});
    const issue=group.issues.get(row.issue);
    if(!issue.channels.has(key))issue.channels.set(key,metric());
    for(const target of [total,group,group.channels.get(key),issue,issue.channels.get(key)])add(target,row.seconds);
  }
  const groups=[...stations.values()].sort((a,b)=>compare(a.station,b.station)).map(group=>({station:group.station,...finish({count:group.count,seconds:group.seconds}),channels:[...group.channels.entries()].sort(([,a],[,b])=>compare(a.line,b.line)||compare(a.instance,b.instance)).map(([key,value])=>({key,...finish(value)})),issues:[...group.issues.values()].sort((a,b)=>compare(a.issue,b.issue)).map(issue=>({...finish({issue:issue.issue,count:issue.count,seconds:issue.seconds}),channels:Object.fromEntries([...issue.channels].map(([key,value])=>[key,finish(value)]))}))}));
  const summaryCells=groups.reduce((sum,group)=>sum+(group.issues.length*2+7)*(group.channels.length+3),0);
  check(summaryCells <= FILE_LIMITS.cells && groups.every(group=>group.channels.length+3<=FILE_LIMITS.columns),'REPORT_LIMIT','汇总表超过 200 万单元格或 256 列，请缩小筛选范围');
  warnings.push('按源文件「工作日」及「班次」筛选；夜班跨午夜记录保留在源工作日，不按开始时间重新划班。','小计包含所有选中明细，不继承旧模板的排除行或失效公式；次数按明细行数，时长按 DT（s）÷60。','按真实 Station 分组，列仅包含选中明细实际出现的 Line 和 Instance，不推断旧模板的自定义工站映射。','当前导出为选定数据的值快照；在 Excel 中修改明细不会重新计算汇总，需要回网站重新生成。');
  if(selected.some(row=>row.issue===EMPTY_ISSUE))warnings.push('空异常描述在汇总中归为「未填写异常描述」；明细保留原空值。');
  return {groups,selected,counts:{rowCount:total.count,totalSeconds:total.seconds,totalMinutes:total.seconds/60},coverage:{sourceRows:normalized.length,stationCount:groups.length,lineCount:new Set(selected.map(r=>r.line)).size,instanceCount:new Set(selected.map(r=>tuple(r.line,r.station,r.instance))).size},warnings};
}

const navy='17365D',blue='DCE6F1',green='E2EFDA',gray='D9E1F2';
const textHeight=(text,width,minimum=24,maximum=240)=>Math.min(maximum,Math.max(minimum,String(text??'').split('\n').reduce((lines,line)=>lines+Math.max(1,Math.ceil([...line].reduce((sum,c)=>sum+(c.charCodeAt(0)>255?2:1),0)/width)),0)*14+8));
function formatRow(row,columns,{fill,bold=false,color='1F2937',height=24}={}) {
  row.height=height;
  for(let i=1;i<=columns;i++) {
    const cell=row.getCell(i);cell.font={name:'微软雅黑',size:10,bold,color:{argb:color}};
    cell.alignment={vertical:'middle',horizontal:i<=2?'left':'center',wrapText:true};
    cell.border={top:{style:'thin',color:{argb:'CBD5E1'}},bottom:{style:'thin',color:{argb:'CBD5E1'}},left:{style:'thin',color:{argb:'CBD5E1'}},right:{style:'thin',color:{argb:'CBD5E1'}}};
    if(fill)cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:fill}};
  }
}
function mergedLine(sheet,row,columns,text,options={}) {
  sheet.mergeCells(row,1,row,columns);sheet.getCell(row,1).value=text;formatRow(sheet.getRow(row),columns,options);
  sheet.getCell(row,1).alignment={vertical:'middle',horizontal:'left',wrapText:true};
}
function book() {const result=new ExcelJS.Workbook();result.creator='DSH 数据分析平台';result.created=new Date();result.modified=result.created;return result;}
function notes(book,args,source,report) {
  const sheet=book.addWorksheet('统计说明');sheet.columns=[{width:22},{width:105}];
  const filters=Object.entries({lines:'线体',stations:'站点',instances:'实例',issues:'异常描述'}).flatMap(([key,label])=>(args.filters?.[key]??['全部']).map(value=>[`${label}筛选`,value]));
  const rows=[['统计日期',args.date],['班次',args.shift],['源文件',source.filename],['源文件版本',source.version],['源工作表',source.sheet],['明细行数',report.counts.rowCount],['总时长（秒）',report.counts.totalSeconds],['总时长（分钟）',report.counts.totalMinutes],...filters,...report.warnings.map(w=>['统计说明',w])];
  rows.forEach(([label,value])=>{
    const pieces=typeof value==='string'&&value.length>600?value.match(/[\s\S]{1,600}/g):[value];
    pieces.forEach((piece,index)=>{const row=sheet.addRow([index?`${label}（续）`:label,piece]);formatRow(row,2,{fill:row.number%2?blue:undefined,height:textHeight(piece,100,34)});});
  });
  sheet.views=[{state:'frozen',ySplit:1}];
}
function summaryBook(args,source,report) {
  const result=book(),sheet=result.addWorksheet('报警汇总'),width=Math.max(4,...report.groups.map(group=>group.channels.length+3));
  sheet.getColumn(1).width=53;sheet.getColumn(2).width=12;for(let i=3;i<=width;i++)sheet.getColumn(i).width=19;
  mergedLine(sheet,1,width,`${args.date} ${args.shift} 报警汇总`,{fill:navy,color:'FFFFFF',bold:true,height:34});
  mergedLine(sheet,2,width,`明细 ${report.counts.rowCount} 条｜总时长 ${report.counts.totalMinutes.toFixed(2)} 分钟｜小计包含全部筛选后明细`,{fill:blue,height:28});
  let r=4;
  for(const group of report.groups) {
    const columns=group.channels.length+3;
    mergedLine(sheet,r++,columns,group.station,{fill:navy,color:'FFFFFF',bold:true,height:29});
    const lineRow=r++,instanceRow=r++;
    for(const [column,name] of [[1,'异常描述'],[2,'指标'],[columns,'合计']]){sheet.mergeCells(lineRow,column,instanceRow,column);sheet.getCell(lineRow,column).value=name;}
    let start=0;
    while(start<group.channels.length){let end=start;while(end+1<group.channels.length&&group.channels[end+1].line===group.channels[start].line)end++;if(end>start)sheet.mergeCells(lineRow,start+3,lineRow,end+3);sheet.getCell(lineRow,start+3).value=group.channels[start].line;start=end+1;}
    group.channels.forEach((channel,index)=>{sheet.getCell(instanceRow,index+3).value=channel.instance;});
    formatRow(sheet.getRow(lineRow),columns,{fill:blue,bold:true});formatRow(sheet.getRow(instanceRow),columns,{fill:blue,bold:true,height:36});
    for(const issue of group.issues) {
      sheet.mergeCells(r,1,r+1,1);sheet.getCell(r,1).value=issue.issue;
      for(const [offset,key,label] of [[0,'count','次数'],[1,'minutes','分钟']]) {
        sheet.getCell(r+offset,2).value=label;
        group.channels.forEach((channel,index)=>{const cell=sheet.getCell(r+offset,index+3);cell.value=issue.channels[channel.key]?.[key]??0;cell.numFmt=key==='count'?'0':'0.00';});
        sheet.getCell(r+offset,columns).value=issue[key];sheet.getCell(r+offset,columns).numFmt=key==='count'?'0':'0.00';
        formatRow(sheet.getRow(r+offset),columns,{fill:offset?undefined:'F3F6FA',height:Math.max(24,textHeight(issue.issue,50,48)/2)});
      }
      r+=2;
    }
    sheet.mergeCells(r,1,r+1,1);sheet.getCell(r,1).value='小计（全部选中异常）';
    for(const [offset,key,label] of [[0,'count','次数'],[1,'minutes','分钟']]) {
      sheet.getCell(r+offset,2).value=label;group.channels.forEach((channel,index)=>{sheet.getCell(r+offset,index+3).value=channel[key];sheet.getCell(r+offset,index+3).numFmt=key==='count'?'0':'0.00';});sheet.getCell(r+offset,columns).value=group[key];sheet.getCell(r+offset,columns).numFmt=key==='count'?'0':'0.00';formatRow(sheet.getRow(r+offset),columns,{fill:green,bold:true});
    }
    r+=4;
  }
  sheet.views=[{state:'frozen',xSplit:2,ySplit:2}];sheet.pageSetup={orientation:'landscape',fitToPage:true,fitToWidth:1,fitToHeight:0};notes(result,args,source,report);return result;
}
function detailsBook(args,source,report) {
  const result=book(),sheet=result.addWorksheet('报警明细');
  sheet.columns=ALARM_FIELDS.map(name=>({width:name==='Event'?65:name==='Issue Description'?50:['Start time','End time'].includes(name)?24:20}));
  mergedLine(sheet,1,14,`${args.date} ${args.shift} 报警明细`,{fill:navy,color:'FFFFFF',bold:true,height:34});
  mergedLine(sheet,2,14,`保留源文件 E:R 的 14 个字段｜${report.counts.rowCount} 条｜DT（s）为源秒数`,{fill:blue,height:26});
  const header=sheet.getRow(3);header.values=ALARM_FIELDS;formatRow(header,14,{fill:gray,bold:true});
  for(const record of report.selected) {
    const row=sheet.addRow(ALARM_FIELDS.map(name=>name==='Start time'?record.start:name==='End time'?record.end:name==='工作日'?new Date(`${record.workday}T00:00:00Z`):record.row[name]??null));
    const height=Math.max(30,...ALARM_FIELDS.map((name,index)=>textHeight(record.row[name],sheet.getColumn(index+1).width-2,30)));
    formatRow(row,14,{fill:row.number%2?'F3F6FA':undefined,height});row.getCell(10).numFmt=row.getCell(11).numFmt='yyyy-mm-dd hh:mm:ss';row.getCell(12).numFmt='0.000';row.getCell(13).numFmt='yyyy-mm-dd';
  }
  sheet.views=[{state:'frozen',xSplit:4,ySplit:3}];sheet.autoFilter={from:{row:3,column:1},to:{row:3,column:14}};sheet.pageSetup={orientation:'landscape',fitToPage:true,fitToWidth:1,fitToHeight:0};notes(result,args,source,report);return result;
}
export async function generateAlarmWorkbookFiles({bytes,args,source,parsed}) {
  const input=parsed??importSheet(bytes,{...(args.sheet?{sheet:args.sheet}:{}),headerRow:1,missingFormula:'error'});
  const report=aggregateAlarmReport(input,args),provenance={...source,sheet:input.selectedSheet??args.sheet??null};
  const layout=args.layout??'template';
  check(['template','standard'].includes(layout),'INVALID_REPORT','请选择有效的报表格式。');
  const template=layout==='template'?await generateTemplateReports({args,report,fields:ALARM_FIELDS}):null;
  const summary=template?.summary??Buffer.from(await summaryBook(args,provenance,report).xlsx.writeBuffer());
  const details=template?.details??Buffer.from(await detailsBook(args,provenance,report).xlsx.writeBuffer());
  check(summary.length<=32*1024*1024 && details.length<=32*1024*1024,'REPORT_LIMIT','生成文件超过 32 MB，请缩小筛选范围');
  const issues=report.groups.flatMap(group=>group.issues.map(issue=>({station:group.station,issue:issue.issue,count:issue.count,seconds:issue.seconds,minutes:issue.minutes})));
  return {summary,details,metadata:{layout,...(template?{templateCoverage:template.templateCoverage,templateVersion:template.templateVersion}:{}),source:provenance,counts:report.counts,coverage:report.coverage,warnings:template?.warnings??report.warnings,preview:{stations:report.groups.slice(0,20).map(({station,count,seconds,minutes})=>({station,count,seconds,minutes})),issues:issues.slice(0,20),truncated:report.groups.length>20||issues.length>20}}};
}
