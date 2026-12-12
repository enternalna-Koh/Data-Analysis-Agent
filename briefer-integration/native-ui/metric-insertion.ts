import {getLayout,getBlocks,getTabsFromBlockGroup,addBlockGroup,BlockType} from '@briefer/editor'
import {defaultGwConfig} from './gw-contract.mjs'
import {defaultMetric} from './metric-model.mjs'

export const metricInsertionEvent='notebook:add-metric'
export type MetricInsertion={documentId:string,afterBlockId:string|null}

function blockGroups(yDoc:any):string[][]{
  const blocks=getBlocks(yDoc)
  return getLayout(yDoc).toArray().map(group=>getTabsFromBlockGroup(group,blocks).map(tab=>tab.blockId))
}

// Insert a real, undoable notebook cell immediately. Configuration happens in the cell.
export function requestMetricInsertion(documentId:string,yDoc:any,index:number){
  return yDoc.transact(()=>{
    const blocks=getBlocks(yDoc)
    const id=addBlockGroup(getLayout(yDoc),blocks,{type:BlockType.VisualizationV2,dataframeName:null},index)
    const block=blocks.get(id)!
    block.setAttribute('renderer','gw')
    block.setAttribute('gw',defaultGwConfig({}, {kind:'metric',height:320,metric:{...defaultMetric}}))
    return id
  })
}

export function resolveTopBarInsertionIndex(layout:any,blocks:any,cursorBlockId:string|null|undefined){
  const groups=layout?.toArray?.()??[]
  if(!cursorBlockId)return groups.length
  const index=groups.findIndex((group:any)=>getTabsFromBlockGroup(group,blocks).some((tab:any)=>tab.blockId===cursorBlockId))
  return index>=0?index+1:groups.length
}

export function outputsBeforeBlock(outputs:any[],yDoc:any,blockId:string){
  const groups=blockGroups(yDoc),index=groups.findIndex(group=>group.includes(blockId))
  if(index<0)return []
  const upstream=new Set(groups.slice(0,index).flat())
  return outputs.filter(output=>upstream.has(output.producerBlockId))
}

export function outputsBeforeInsertion(outputs:any[],yDoc:any,afterBlockId:string|null){
  if(afterBlockId===null)return {outputs:[],error:''}
  const groups=blockGroups(yDoc),index=groups.findIndex(group=>group.includes(afterBlockId))
  if(index<0)return {outputs:[],error:'插入位置已删除，请关闭后重新选择插入位置。'}
  const upstream=new Set(groups.slice(0,index+1).flat())
  return {outputs:outputs.filter(output=>upstream.has(output.producerBlockId)),error:''}
}
