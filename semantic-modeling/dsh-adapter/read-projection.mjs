import {Buffer} from 'node:buffer';
/** UTF-8 bytes, including JSON escaping, stay below the native tool text spill boundary. */
export const WORKFLOW_DISPLAY_LIMIT=36000;
export const WORKFLOW_DETAIL_LIMIT=12000;
export const workflowDetailSections=['candidate','analysisReport','validation','review','sql','yaml','catalog','snapshot','evidence','analysisEvidence'];
const json=value=>JSON.stringify(value);
const length=value=>Buffer.byteLength(json(value)??'','utf8');
export const workflowDetailText=(run,section)=>run[section]===undefined?'':typeof run[section]==='string'?run[section]:json(run[section]);
export const validDetailOffset=(run,section,offset)=>{
  const text=workflowDetailText(run,section);
  return offset<=text.length&&!(offset>0&&/[\uD800-\uDBFF]/.test(text[offset-1]??'')&&/[\uDC00-\uDFFF]/.test(text[offset]??''));
};
export const detailReference=(run,section)=>({tool:'semantic_read_workflow',arguments:{runId:run.id,detailSection:section,detailRevision:run.revision,detailOffset:0,detailLimit:WORKFLOW_DETAIL_LIMIT}});

/** The service remains authoritative; section reads use the same scoped status request. */
export function workflowDetailPage(run,args){
  const section=args.detailSection,value=run[section],text=workflowDetailText(run,section);
  const offset=args.detailOffset??0,limit=args.detailLimit??WORKFLOW_DETAIL_LIMIT;
  const page=end=>({id:run.id,revision:run.revision,status:run.status,section,present:value!==undefined,format:typeof value==='string'?'text':'json',
    content:text.slice(offset,end),offset,limit,returnedChars:end-offset,totalChars:text.length,hasMore:end<text.length,nextOffset:end<text.length?end:null,
    offsetUnit:'utf16-code-units',maxDisplayBytes:WORKFLOW_DISPLAY_LIMIT,
    note:'原值按字符分页，未摘要或改写；页大小同时受UTF-8字节预算约束。只用 nextOffset 与同一 detailRevision 续读后拼接；revision 变化时从首段重读，不能混合版本。'});
  let end=Math.min(text.length,offset+limit);
  if(length(page(end))>WORKFLOW_DISPLAY_LIMIT){
    let low=offset,high=end;
    while(low<high){const middle=Math.ceil((low+high)/2);if(length(page(middle))<=WORKFLOW_DISPLAY_LIMIT)low=middle;else high=middle-1;}
    end=low;
  }
  if(!validDetailOffset(run,section,end))end--;
  // Even a one-unit requested page must advance over one whole Unicode character.
  if(end===offset&&offset<text.length)end=Math.min(text.length,offset+2);
  return page(end);
}

/** Metadata-only references retain failure and completeness information, never claim to contain rows. */
export function evidenceReferences(entries){
  return entries.map(entry=>{
    if(!entry||typeof entry!=='object')return entry;
    const {sql,rows,columns,...reference}=entry;
    return {...reference,contentOmitted:['sql','rows','columns'].filter(key=>Object.hasOwn(entry,key))};
  });
}

/** Avoid repeating referenced analysis evidence and alternate representations in every receipt. */
export function projectWorkflowReceipt(run,{includeDetails=false}={}){
  if(includeDetails&&length(run)<=WORKFLOW_DISPLAY_LIMIT)return run;
  const result={...run},omitted=[],sections={},requiredSections=[];
  const defer=key=>{if(!Object.hasOwn(result,key))return;delete result[key];omitted.push(key);sections[key]=detailReference(run,key);};
  if(!includeDetails){for(const key of ['catalog','snapshot','sql','yaml'])defer(key);}
  if(Array.isArray(result.analysisEvidence)&&result.analysisEvidence.length){
    result.analysisEvidence=evidenceReferences(result.analysisEvidence);omitted.push('analysisEvidence[].sql/rows/columns');
  }
  if(Array.isArray(result.evidence)&&!includeDetails){
    let dropped=false;
    result.evidence=result.evidence.map(entry=>{if(!Object.hasOwn(entry,'sql'))return entry;const {sql,...rest}=entry;dropped=true;return rest;});
    if(dropped)omitted.push('evidence[].sql');
  }
  const describe=()=>({mode:'compact',includeDetailsRequested:includeDetails,omitted,sections,requiredSections,
    evidence:{count:run.evidence?.length??0,analysisCount:run.analysisEvidence?.length??0,tool:'semantic_read_workflow',arguments:{runId:run.id},
      parameters:'指定本任务真实 evidenceId、offset、limit 读取缓存页与 SQL；contentOmitted 仅为引用，不含完整预览或数据。'},
    note:'候选、分析报告、验证与审核保持完整；若超出宿主显示上限，则明确列入 requiredSections，评审前须读取对应 section 全部页。遗漏内容仍在原任务；不要重跑 query/validate。includeDetails=true 在安全大小内兼容原始完整回执，超限仅去重/转为明确引用。'});
  const tooLarge=()=>length({...result,renderInfo:describe()})>WORKFLOW_DISPLAY_LIMIT;
  if(includeDetails&&tooLarge()){
    // YAML repeats the same candidate; generated SQL stays visible when it fits.
    defer('yaml');defer('catalog');defer('snapshot');
    if(result.sql?.candidate&&json(result.sql.candidate)===json(result.candidate)){
      const {candidate,...sql}=result.sql;result.sql={...sql,candidateRef:'candidate'};omitted.push('sql.candidate (same as candidate)');
    }
  }
  if(tooLarge()&&Array.isArray(result.evidence)){
    result.evidence=evidenceReferences(result.evidence);omitted.push('evidence[].sql/rows/columns');
  }
  if(tooLarge())defer('sql');
  if(tooLarge()){
    // Exceptional very large definitions are explicitly pageable, never silently cut mid-JSON.
    const keys=workflowDetailSections.filter(key=>Object.hasOwn(result,key)).sort((a,b)=>length(result[b])-length(result[a]));
    for(const key of keys){if(!tooLarge())break;defer(key);if(['candidate','analysisReport','validation','review'].includes(key))requiredSections.push(key);}
  }
  if(!omitted.length)return run;
  result.renderInfo=describe();
  return result;
}
