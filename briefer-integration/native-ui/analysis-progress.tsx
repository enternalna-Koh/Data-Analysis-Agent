import React from 'react'
import {analysisProgressState} from './analysis-progress-state.mjs'

const seconds=(ms:number)=>`${(Math.max(0,ms)/1000).toFixed(1)} 秒`
/** Uses the host's persisted handoff and verification, never chat success text. */
export default function AnalysisProgress({workflow,documentId,revision,dirty=false}:any){
  const [now,setNow]=React.useState(Date.now)
  const progress=workflow?analysisProgressState(workflow,revision,dirty):null
  React.useEffect(()=>{if(!progress?.requestActive||workflow.documentId!==documentId)return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer)},[workflow?.currentRequest?.turnKey,progress?.requestActive,documentId])
  if(!workflow||!documentId||workflow.documentId!==documentId)return null
  const {receipt,historical,state,status,requestState,requestStatus,requestActive}=progress!
  const request=workflow.currentRequest
  const requestEnd=requestActive?Math.max(now,Date.now()):requestState==='ended'?request.endedAt:null
  const requestStart=request?.acceptedAt??request?.processingStartedAt??request?.turnStartedAt
  const requestElapsed=Number.isSafeInteger(requestStart)&&requestEnd!==null?requestEnd-requestStart:null
  if(workflow.requestOnly)return <aside aria-label="分析工作流状态" data-analysis-request-status={requestState} style={{display:'flex',alignItems:'center',gap:16,padding:'8px 14px',background:'#f8fafc',borderBottom:'1px solid #e2e8f0',fontSize:12,color:'#475569'}}>
    <span role="status">{requestStatus??'本次问题状态暂不可用'}{requestElapsed!==null?` · 本次问题用时 ${seconds(requestElapsed)}`:''}</span>
  </aside>
  const trusted=workflow.analysisTiming?.source==='native-user-inbox-event'&&Number.isSafeInteger(workflow.analysisTiming.acceptedAt)
  const start=workflow.analysisTiming?.processingStartedAt??workflow.performance?.startedAt??Date.parse(workflow.startedAt)
  const end=receipt?Date.parse(workflow.completedAt):requestEnd
  const processing=receipt&&workflow.completedElapsedMs!=null?workflow.completedElapsedMs:end===null?null:end-start
  const elapsed=end===null?null:trusted?end-workflow.analysisTiming.acceptedAt:processing
  return <aside aria-label="分析工作流状态" data-analysis-workflow-status={state} data-analysis-request-status={request?requestState:undefined} style={{display:'flex',alignItems:'center',gap:16,padding:'8px 14px',background:'#f8fafc',borderBottom:'1px solid #e2e8f0',fontSize:12,color:'#475569'}}>
    {requestStatus&&<span role="status">{requestStatus}{requestElapsed!==null?` · 本次问题用时 ${seconds(requestElapsed)}`:''}</span>}
    <span role="status">{requestStatus?'已有结果：':''}{status}</span>
    <details style={{marginLeft:'auto'}}><summary style={{cursor:'pointer'}}>{historical?'上次核验':request&&receipt?'已有结果核验':''}{trusted?'总耗时':'处理耗时'} {elapsed===null?'暂不可用':seconds(elapsed)}</summary>
      <div style={{padding:'8px 0',lineHeight:1.8}}>
        {trusted&&processing!==null&&<div>工具处理阶段：{seconds(processing)}</div>}
        <div>来源及模型查找：{seconds(workflow.timings?.prepareMs??0)}</div>
        {workflow.analysisRound>1&&workflow.modelCount>0?<div>复用已有模型</div>:workflow.timings?.semanticMs!=null?<div>首次建模与审核：{seconds(workflow.timings.semanticMs)}</div>:workflow.modelCount>0?<div>复用已有模型</div>:null}
        {workflow.performance&&<div>已记录工具调用（单次服务运行）：{workflow.performance.callCount} 次</div>}
        {historical&&<div>此耗时属于上次已核验版本，当前内容尚未重新核验。</div>}
        {!receipt&&workflow.lastVerifiedDelivery?.checkedAt&&<div>上次核验耗时：{seconds(workflow.lastVerifiedDelivery.performance?.elapsedMs??workflow.lastVerifiedDelivery.elapsedMs??0)}</div>}
        {workflow.verification?.asOf&&<div>状态读取时间：{new Date(workflow.verification.asOf).toLocaleTimeString()}</div>}
        {requestStatus&&<div>本次问题的处理进度与已有结果的核验状态分别记录；答复结束不代表产生了新的核验结果。</div>}
        <div>{trusted?'总耗时从系统接收本轮问题到结果核验，包含理解、调度与等待；恢复会话沿用原起点。':'缺少本轮可信接收时间，当前仅显示处理阶段耗时。'}</div>
      </div>
    </details>
  </aside>
}
