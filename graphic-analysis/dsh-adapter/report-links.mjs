import {check} from '../../analysis-contracts/index.mjs';

// Agent Markdown requires absolute URLs. Trust host configuration, never model
// arguments, request Host headers, or URLs supplied by source spreadsheets.
export function resolveReportOrigin({publicOrigin,host,port}={}) {
  if(publicOrigin!==undefined&&publicOrigin!=='') {
    let url;try{url=new URL(publicOrigin);}catch{}
    check(url&&['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash,
      'REPORT_ORIGIN_UNAVAILABLE','报表下载站点配置无效，请配置完整的网站来源地址。');
    return url.origin;
  }
  check(host==='127.0.0.1'&&Number.isInteger(port)&&port>=1&&port<=65535,'REPORT_ORIGIN_UNAVAILABLE','请为报表对话下载配置 DSH_PUBLIC_ORIGIN。');
  return `http://127.0.0.1:${port}`;
}

export function agentReportLinks(value,origin) {
  const trusted=resolveReportOrigin({publicOrigin:origin});
  const present=report=>({...report,files:Object.fromEntries(['summary','details'].map(kind=>{
    const file=report.files?.[kind],path=file?.downloadUrl;
    check(typeof path==='string'&&/^\/api\/analysis\/v1\/reports\/[a-zA-Z0-9_-]+\/(summary|details)\?projectId=[a-zA-Z0-9_%.-]+$/.test(path)&&path.split('?')[0].endsWith('/'+kind),
      'REPORT_DOWNLOAD_INVALID','报表下载地址无效，未返回未经验证的链接。');
    return [kind,{...file,downloadUrl:new URL(path,trusted).href}];
  }))});
  return Array.isArray(value?.reports)?{...value,reports:value.reports.map(present)}:present(value);
}
