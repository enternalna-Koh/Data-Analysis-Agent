/** Shared UI visibility policy; generated results remain available to analysis adapters. */
export const isDirectoryDataset = dataset => dataset.source?.kind !== 'model-result' && !dataset.source?.documentId;

/** Build a tree from registered metadata only; missing metadata is not a fake database/schema. */
export function databaseDirectory(datasets, workspaceId, search = '') {
  const databases = new Map(), term = search.trim().toLowerCase();
  for (const dataset of datasets) {
    if (!isDirectoryDataset(dataset) || ![workspaceId, 'default'].includes(dataset.workspaceId)) continue;
    const searchable = [dataset.name, dataset.databaseName, dataset.physicalSchema, dataset.physicalTable, ...(dataset.columns ?? []).map(c => c.name)].join(' ').toLowerCase();
    if (term && !searchable.includes(term)) continue;
    const databaseName=dataset.displayDatabaseName??dataset.databaseName,schemaName=dataset.displaySchemaName??dataset.physicalSchema;
    const databaseId = JSON.stringify([databaseName ?? null]);
    if (!databases.has(databaseId)) databases.set(databaseId, {id:databaseId, name:databaseName || '共享数据', schemas:new Map()});
    const database = databases.get(databaseId), schemaId = JSON.stringify([databaseName ?? null, schemaName ?? null]);
    if (!database.schemas.has(schemaId)) database.schemas.set(schemaId, {id:schemaId, name:schemaName || '未记录 Schema', datasets:[]});
    database.schemas.get(schemaId).datasets.push(dataset);
  }
  const byName = (a,b) => a.name.localeCompare(b.name, 'zh-CN', {numeric:true}) || a.id.localeCompare(b.id);
  return [...databases.values()].sort(byName).map(database => ({...database,
    schemas:[...database.schemas.values()].sort(byName).map(schema => ({...schema, datasets:schema.datasets.sort(byName)}))
  }));
}
