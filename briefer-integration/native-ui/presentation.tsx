import React,{useState} from 'react'
import {runtime} from './runtime'
import {useOutputCatalog} from './outputs'
import {blockPresentation,isTechnicalPresentation,presentationCollapsed,presentationNotice,savedPresentationNotice} from './presentation-model.mjs'

export function PresentationEvidence({attrs,documentId,enabled=true,requireEvidence=false}:any){
  const presentation=blockPresentation(attrs)
  const live=enabled&&runtime.route.endsWith('/edit')
  const catalog=useOutputCatalog(documentId,live&&!!presentation?.evidenceOutputIds?.length)
  const notice=!enabled?null:live?presentationNotice(presentation,catalog,{requireEvidence}):savedPresentationNotice(attrs.notebookPresentationEvidence)
  return notice?<div role="status" className={`notebook-presentation-notice notebook-presentation-notice--${notice.kind}`} data-notebook-evidence-state={notice.kind}>{notice.text}</div>:null
}

export function PresentationDetails({attrs,block,editable,kind='markdown',disabled=false,children}:any){
  const presentation=blockPresentation(attrs)
  const [localCollapsed,setLocalCollapsed]=useState<boolean|null>(null)
  if(disabled||!isTechnicalPresentation(presentation))return <>{children}</>
  const collapsed=editable||localCollapsed===null?presentationCollapsed(attrs,kind):localCollapsed
  const title=attrs.title||(presentation.role==='verification'?'数据检查':'数据准备')
  const toggle=()=>{
    if(!editable){setLocalCollapsed(!collapsed);return}
    const change=()=>{
      if(kind==='code'){
        block.setAttribute('isCodeHidden',!collapsed)
        block.setAttribute('isResultHidden',!collapsed)
      }else block.setAttribute('notebookPresentationCollapsed',!collapsed)
    }
    if(block.doc)block.doc.transact(change,'notebook-presentation');else change()
  }
  // A native toggle can also come from browser restoration or controlled open
  // changes. Persist only summary activation; native keyboard activation also
  // produces click. Prevent its default toggle so React owns the open state.
  return <details className="notebook-presentation-details" data-notebook-presentation={presentation.role} data-presentation-collapsed={collapsed} open={!collapsed}>
    <summary className="notebook-presentation-toggle" data-readonly-safe="true" aria-label={`${collapsed?'展开':'收起'}${title}`} title={presentation.purpose} onClick={event=>{event.preventDefault();toggle()}}>
      <span aria-hidden="true">{collapsed?'▸':'▾'}</span><span>{title}</span><span className="notebook-presentation-toggle-hint">{collapsed?'查看详情':'收起详情'}</span>
    </summary>
    {!collapsed&&<div className="notebook-presentation-body">{children}</div>}
  </details>
}
