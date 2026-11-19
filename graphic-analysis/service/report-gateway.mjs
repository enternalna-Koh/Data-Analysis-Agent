import { API_PREFIX,check } from '../../analysis-contracts/index.mjs';
import { validateAlarmReport } from '../../analysis-contracts/alarm-reports.mjs';

// Shared by the authenticated HTTP transport and native Agent tools.
export function createReportGateway({reports,analysis,shared}) {
  const scoped=async projectId=>{ check(typeof projectId==='string'&&projectId.length>0,'INVALID_PROJECT','缺少当前项目。'); await analysis.read(projectId); };
  const present=(projectId,value)=>({...value,files:Object.fromEntries(['summary','details'].map(kind=>[kind,{
    ...value.files[kind],downloadUrl:`${API_PREFIX}/reports/${encodeURIComponent(value.reportId)}/${kind}?projectId=${encodeURIComponent(projectId)}`,
  }]))});
  return {
    async call(method,args={},options={}) {
      const {projectId,...input}=args;
      await scoped(projectId);
      if(method==='report.generate') {
        validateAlarmReport(input);
        return present(projectId,await reports.call(method,args,options));
      }
      check(Object.keys(input).length===0,'INVALID_REPORT','此操作只接受当前项目参数。');
      if(method==='report.list') return {reports:(await reports.list(projectId)).map(value=>present(projectId,value))};
      if(method==='report.sources') return {files:(await shared.listFiles(projectId)).filter(file=>/\.(xlsx|xls)$/i.test(file.name??file.filename??'')).map(file=>({
        fileId:file.id??file.fileId,filename:file.name??file.filename,version:file.version,sizeBytes:Number(file.sizeBytes),
      }))};
      check(false,'UNKNOWN_METHOD','未知报表操作。',{},404);
    },
    async get(projectId,reportId,kind) { await scoped(projectId); return reports.get(projectId,reportId,kind); },
  };
}

/** Host authentication is performed before this handler. No kernel paths are exposed. */
export async function handleReportHttp(reports,req,res,url) {
  if(!url.pathname.startsWith(`${API_PREFIX}/reports/`))return false;
  const parts=url.pathname.slice(`${API_PREFIX}/reports/`.length).split('/');
  check(req.method==='GET'&&parts.length===2&&['summary','details'].includes(parts[1]),'NOT_FOUND','报表下载地址不存在。',{},404);
  const file=await reports.get(url.searchParams.get('projectId'),decodeURIComponent(parts[0]),parts[1]);
  res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Length':file.bytes.length,
    'Content-Disposition':`attachment; filename="report.xlsx"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(file.bytes);return true;
}
