/** The remote candidate runs on facts; the published model consumes its aggregate snapshot. */
export function snapshotPublicationDefinition(candidate,{runId,captureTime,documentationVersion}){
  if(documentationVersion===1){
    const dimensionDescriptions=Object.fromEntries(candidate.dimensions.filter(d=>d.description).map(d=>[d.name,d.description]));
    // Match the model repository's description normalization before hashing.
    return {name:candidate.name,description:candidate.description.trim(),
      ...(candidate.businessDefinitions?{businessDefinitions:candidate.businessDefinitions}:{}),
      dimensions:candidate.dimensions.map(d=>d.name),...(Object.keys(dimensionDescriptions).length?{dimensionDescriptions}:{}),
      measures:candidate.measures.map(m=>({name:m.name,aggregate:'sum',field:m.name,...(m.description===undefined?{}:{description:m.description}),...(m.unit===undefined?{}:{unit:m.unit})}))};
  }
  // Preserve the exact legacy publication contract for already validated runs.
  // New writes opt into v1 on the server; clients cannot change this flag.
  return {name:candidate.name,
    description:`${candidate.description}\n完整聚合快照；采集于 ${captureTime}；语义任务 ${runId}。指标按原始事实粒度计算后保存，订单/事件数须求和，不可统计快照行数。`.slice(0,2000),
    dimensions:candidate.dimensions.map(d=>d.name),
    measures:candidate.measures.map(m=>({name:m.name,aggregate:'sum',field:m.name}))};
}
