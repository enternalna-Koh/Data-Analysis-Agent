// An omitted source option is a code edit, not a request to change databases.
export function sqlMode(previous, args) {
  if (args.isFileDataSource === true) return { dataSourceId: null, isFileDataSource: true }
  if (args.dataSourceId) return { dataSourceId: args.dataSourceId, isFileDataSource: false }
  return { dataSourceId: previous?.dataSourceId ?? null,
    isFileDataSource: args.isFileDataSource ?? previous?.isFileDataSource ?? true }
}

export function usesPlatformSQL(attributes, tag) {
  return ['sql', 'sql-load-page'].includes(tag) && attributes.isFileDataSource !== true &&
    String(attributes.dataSourceId ?? '').startsWith('platform:')
}
