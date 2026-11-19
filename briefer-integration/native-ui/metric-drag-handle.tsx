import React from 'react'
import {useDrag} from 'react-dnd'
import {ElementType} from '@briefer/types'
import {getLayout,getBlocks,getTabsFromBlockGroup,updateOrder} from '@briefer/editor'

// Join the notebook's existing block-group drag/drop flow, preserving its undo and order model.
export default function MetricDragHandle({block}:any){
  const groups=getLayout(block.doc).toArray(),blocks=getBlocks(block.doc)
  const group=groups.find((g:any)=>getTabsFromBlockGroup(g,blocks).some((tab:any)=>tab.blockId===block.getAttribute('id')))
  const groupId=group?.getAttribute('id')
  const [{dragging},drag]=useDrag(()=>({type:ElementType.BlockGroup,item:()=>({blockGroupId:groupId}),canDrag:!!groupId,collect:monitor=>({dragging:monitor.isDragging()})}),[groupId])
  const move=(event:React.KeyboardEvent)=>{
    if(!groupId||!['ArrowUp','ArrowDown'].includes(event.key))return
    event.preventDefault();event.stopPropagation()
    const layout=getLayout(block.doc),index=layout.toArray().findIndex((g:any)=>g.getAttribute('id')===groupId)
    if(event.key==='ArrowUp'&&index>0)block.doc.transact(()=>updateOrder(layout,groupId,index-1))
    if(event.key==='ArrowDown'&&index>=0&&index<layout.length-1)block.doc.transact(()=>updateOrder(layout,groupId,index+2))
  }
  return <span ref={node=>{drag(node)}} role="button" tabIndex={0} className="notebook-metric-drag" aria-label="拖动指标卡" title="拖到单元格之间调整位置；上下方向键移动" data-dragging={dragging} onKeyDown={move}>⠿</span>
}
