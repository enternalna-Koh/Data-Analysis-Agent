/** Translate VTable public header paths, not pixel indexes or formatted labels. */
export function pivotClickEvent(location,headerPaths,nodes,loading=false) {
  if(loading)return null;
  if(location==='body') {
    const rowNodeId=headerPaths.rowHeaderPaths?.at(-1)?.value,columnNodeId=headerPaths.colHeaderPaths?.at(-1)?.value;
    return nodes.row.has(rowNodeId)&&nodes.column.has(columnNodeId)?{type:'pivot-cell-click',rowNodeId,columnNodeId}:null;
  }
  if(!['rowHeader','columnHeader'].includes(location))return null;
  const axis=location==='rowHeader'?'row':'column';
  const path=axis==='row'?headerPaths.rowHeaderPaths:headerPaths.colHeaderPaths;
  const node=nodes[axis].get(path?.at(-1)?.value);
  return typeof node?.expanded==='boolean'?{type:'pivot-toggle',axis,nodeId:node.id}:null;
}
export function pivotBodyEvent(snapshot,rowIndex,columnIndex) {
  if(snapshot.loading||!Number.isSafeInteger(rowIndex)||!Number.isSafeInteger(columnIndex)||rowIndex<0||columnIndex<0)return null;
  const leaves=nodes=>nodes.flatMap(node=>node.children?.length?leaves(node.children):[node.id]);
  const rowNodeId=leaves(snapshot.rowHeaders)[rowIndex],columnNodeId=leaves(snapshot.columnHeaders)[columnIndex];
  return rowNodeId&&columnNodeId?{type:'pivot-cell-click',rowNodeId,columnNodeId}:null;
}
