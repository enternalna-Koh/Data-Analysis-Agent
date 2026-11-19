/** Bounded model projection. GUI/API consumers continue to receive the full state. */
export function modelState(state, datasetId) {
  const active=state.views.filter(v=>v.online&&!v.stale);
  const selected=datasetId??(active.length===1?active[0].datasetId:undefined);
  return {
    project:state.project,
    views:state.views,
    selectedDatasetId:selected??null,
    detail:'选中数据集保留完整图表；其他数据集提供目录。传 datasetId 可读取指定数据集完整图表。',
    datasets:state.datasets.map(d=>d.id===selected?d:{id:d.id,name:d.name,revision:d.revision,datasetVersion:d.datasetVersion,rowCount:d.rowCount,chartCount:d.charts?.length}),
    commits:state.commits.slice(-3),
  };
}
