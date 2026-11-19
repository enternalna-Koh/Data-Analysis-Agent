/** Group only registered datasets; internal catalog/system tables are not user data. */
export function catalogSchemas(datasets) {
  const groups = new Map();
  for (const dataset of datasets) {
    if (!dataset.physicalSchema) continue;
    const id = JSON.stringify([dataset.workspaceId,dataset.databaseName,dataset.physicalSchema]);
    if (!groups.has(id)) groups.set(id,{id:`schema:${id}`,kind:'schema',name:dataset.physicalSchema,databaseName:dataset.databaseName,workspaceId:dataset.workspaceId,datasets:[]});
    groups.get(id).datasets.push(dataset);
  }
  return [...groups.values()].sort((a,b)=>a.name.localeCompare(b.name));
}
