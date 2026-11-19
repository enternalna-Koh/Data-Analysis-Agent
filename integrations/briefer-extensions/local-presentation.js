import {outputIsCurrent} from './local-lineage.js'
import {hasVerifiedOutputOwnership} from './local-outputs.js'

const clone=value=>JSON.parse(JSON.stringify(value))
export function requireServerOwnedLineage(previousBlocks,nextBlocks) {
  const canonical=value=>JSON.stringify((function normalize(value){return Array.isArray(value)?value.map(normalize):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,normalize(value[key])])):value})(value))
  for(const [id,block] of nextBlocks){
    const previous=previousBlocks.get(id)
    for(const key of ['notebookExecution','notebookOutputs','notebookStale','notebookPresentationEvidence'])if(canonical(block.getAttribute(key))!==canonical(previous?.getAttribute(key)))throw Object.assign(new Error('不能通过编辑器修改服务端执行状态或固定输出记录。'),{code:'PROTECTED_STATE',status:400,details:{blockId:id,attribute:key}})
  }
}
export function stampPresentationEvidence(savedBlocks,readBlocks){
  for(const value of readBlocks)if(value.presentationEvidence&&savedBlocks.has(value.id))savedBlocks.get(value.id).setAttribute('notebookPresentationEvidence',clone(value.presentationEvidence))
}
export function applyPresentation(block,presentation,{created=false,language}={}) {
  if(presentation===undefined)return
  block.setAttribute('notebookPresentation',clone(presentation))
  // Defaults are applied exactly once. Existing user visibility choices survive
  // metadata edits, reruns, and promotion of a preparation cell to a result.
  if(created&&['python','sql'].includes(language)){
    block.setAttribute('isCodeHidden',true)
    block.setAttribute('isResultHidden',['preparation','verification'].includes(presentation.role))
  }
}
export function applyPresentationVisibility(block,visibility){
  for(const [key,attribute] of [['codeHidden','isCodeHidden'],['resultHidden','isResultHidden'],['collapsed','notebookPresentationCollapsed']])if(visibility?.[key]!==undefined)block.setAttribute(attribute,visibility[key])
}
export function presentationView(block,{language}={}) {
  const presentation=block.getAttribute('notebookPresentation')
  if(!presentation)return {}
  const collapsed=block.getAttribute('notebookPresentationCollapsed')
  const technical=['preparation','verification'].includes(presentation.role),codeHidden=!!block.getAttribute('isCodeHidden'),resultHidden=!!block.getAttribute('isResultHidden')
  return {presentation:clone(presentation),visibility:{codeHidden,resultHidden,collapsed:technical?['python','sql'].includes(language)?codeHidden&&resultHidden:typeof collapsed==='boolean'?collapsed:true:false}}
}
export function presentationEvidence(presentation,{documentId,language,blockId,outputs=[],sources=[],states=new Map()}={}) {
  if(!presentation)return undefined
  const ids=presentation.evidenceOutputIds??[]
  const checks=ids.map(outputId=>{
    const output=outputs.find(value=>value.outputId===outputId)
    const status=!output?'missing':output.documentId!==documentId?'wrong-document':output.completeness!=='complete'||output.truncated||output.duplicateColumns?'incomplete':!hasVerifiedOutputOwnership(output,sources)?'unverified':!outputIsCurrent(output,sources,states)?'stale':'current'
    return {outputId,status}
  })
  if(!checks.length&&presentation.role==='result'){
    if(language==='markdown')return {status:'missing',outputs:[]}
    // Code output is verified after execution; metadata alone is never success.
    if(['python','sql'].includes(language)){
      const own=outputs.filter(value=>value.producerBlockId===blockId)
      const current=own.find(value=>value.documentId===documentId&&value.completeness==='complete'&&!value.truncated&&!value.duplicateColumns&&hasVerifiedOutputOwnership(value,sources)&&outputIsCurrent(value,sources,states))
      return {status:current?'current':'pending',outputs:current?[{outputId:current.outputId,status:'current'}]:[]}
    }
    return {status:'input-binding',outputs:[]}
  }
  return {status:checks.length?checks.every(value=>value.status==='current')?'current':'invalid':'not-required',outputs:checks}
}
export function requirePresentationEvidence(presentation,context) {
  const evidence=presentationEvidence(presentation,context)
  if(presentation?.evidenceOutputIds?.length&&evidence?.status!=='current')throw Object.assign(new Error('展示依据不存在、不完整、归属未验证或已过期；请读取并验证当前 Notebook 的固定输出。'),{code:'PRESENTATION_EVIDENCE_INVALID',status:409,details:{evidence}})
  if(presentation?.role==='result'&&context.language==='markdown'&&!presentation.evidenceOutputIds?.length)throw Object.assign(new Error('Markdown 正式结论必须引用已验证的固定输出。'),{code:'PRESENTATION_EVIDENCE_REQUIRED',status:400,details:{}})
  return evidence
}
