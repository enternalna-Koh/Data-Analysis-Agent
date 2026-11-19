// Presentation affects reading only; it never changes code, data or execution.
const roles=new Set(['preparation','verification','result','caveat']);
export function blockPresentation(attrs={}) {
  const value=attrs.notebookPresentation;
  return value&&roles.has(value.role)&&typeof value.purpose==='string'?value:null;
}
export function isTechnicalPresentation(value){return ['preparation','verification'].includes(value?.role);}
export function presentationCollapsed(attrs={},kind='markdown') {
  if(!isTechnicalPresentation(blockPresentation(attrs)))return false;
  // Code cells already have persisted native controls. Respect either one being
  // manually opened rather than imposing the original Agent default again.
  if(kind==='code')return attrs.isCodeHidden===true&&attrs.isResultHidden===true;
  return typeof attrs.notebookPresentationCollapsed==='boolean'?attrs.notebookPresentationCollapsed:true;
}
export function presentationNotice(presentation,catalog,{requireEvidence=false}={}) {
  const ids=presentation?.evidenceOutputIds;
  if(!Array.isArray(ids)||!ids.length)return requireEvidence&&presentation?.role==='result'?{kind:'unknown',text:'此结论尚未关联已验证的结果，请核对分析依据。'}:null;
  if(catalog.error)return {kind:'unknown',text:'暂时无法核对分析依据，请稍后重试。'};
  if(catalog.checking||!catalog.loaded)return {kind:'checking',text:'正在核对分析依据…'};
  const outputs=ids.map(id=>(catalog.outputs??[]).find(output=>output.outputId===id));
  if(outputs.some(output=>!output))return {kind:'unknown',text:'分析依据不可用，请重新检查此结果。'};
  if(outputs.some(output=>output.stale===true))return {kind:'stale',text:'分析依据已变化，此处仍是上次结果，请更新分析。'};
  if(outputs.some(output=>output.stale!==false||output.completeness!=='complete'||output.truncated||output.duplicateColumns||!['explicit-python','sql-result'].includes(output.outputOwnershipHint)))return {kind:'unknown',text:'分析依据尚未验证完整性或来源，请检查后再使用。'};
  return null;
}
export function chartPresentationMode(presentation,display,editable,preview=false) {
  if(!editable)return 'view';
  if(presentation?.role==='result')return display?.mode==='edit'?'edit':'view';
  return preview?'view':'edit';
}
export function savedPresentationNotice(evidence) {
  // A saved version describes its own verification at publication time. Never
  // compare it with outputs from the live editor, which may have changed later.
  if(!evidence||['current','input-binding','not-required'].includes(evidence.status))return null;
  if(evidence.status==='invalid'&&evidence.outputs?.some(output=>output.status==='stale'))return {kind:'stale',text:'保存此版本时，分析依据已过期；此处结果需重新核对。'};
  if(['invalid','missing','pending'].includes(evidence.status))return {kind:'unknown',text:'保存此版本时，分析依据尚未通过验证；请核对后再使用。'};
  return {kind:'unknown',text:'此保存版本的分析依据状态无法确认，请核对后再使用。'};
}
