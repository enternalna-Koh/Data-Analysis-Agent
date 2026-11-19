import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const requireId = value => { if (!uuid.test(value ?? '')) throw Object.assign(new Error('Invalid output scope'), { code: 'INVALID_ID', status: 400 }); return value }
export const outputSummary = ({ rows, ...value }) => value
export function captureOwnershipHint(source, name) {
  if (source?.language === 'sql' && source.dataframeName === name) return 'sql-result'
  if (source?.language === 'python') return source.outputName === name ? 'explicit-python' : 'implicit-python'
  return 'unverified'
}
export function outputOwnershipHint(output, sources = []) {
  if (['explicit-python', 'sql-result', 'implicit-python', 'unverified'].includes(output?.outputOwnershipHint)) return output.outputOwnershipHint
  // Legacy snapshots remain readable, but a capture of kernel globals is not
  // evidence that the selected cell produced each DataFrame in that snapshot.
  return captureOwnershipHint(sources.find(source => (source.blockId ?? source.id) === output?.producerBlockId), output?.name)
}
export function hasVerifiedOutputOwnership(output, sources = []) {
  return ['explicit-python', 'sql-result'].includes(outputOwnershipHint(output, sources))
}
export function selectCaptureNames(dataframes, blockId, previousNames = new Set(), outputName) {
  // Kernel globals are shared between cells. Neither discovery order nor the
  // last cell to touch a variable establishes an output contract.
  return outputName ? [outputName] : []
}
export function frameCaptureCode(names) {
  return `def _nida_capture(names):
    import json
    import pandas as pd
    import numbers
    from decimal import Decimal
    result = []
    for name in names:
        df = globals().get(name)
        if not isinstance(df, pd.DataFrame):
            continue
        unique = len(set(str(c) for c in df.columns)) == len(df.columns)
        safe = df.head(20000).copy()
        column_types = {str(c): str(t) for c, t in df.dtypes.items()}
        if unique:
            for column in safe.columns:
                values = safe[column]
                if any(isinstance(v, Decimal) or (isinstance(v, numbers.Integral) and abs(int(v)) > 9007199254740991) for v in values):
                    safe[column] = values.map(lambda value: None if pd.isna(value) else str(value))
                    column_types[str(column)] = 'text'
        rows = json.loads(safe.to_json(orient='records', date_format='iso', double_precision=15)) if unique else []
        while len(json.dumps(rows, ensure_ascii=False).encode('utf-8')) > 8388608 and rows:
            rows = rows[:len(rows)//2]
        result.append({'name': name, 'rowCount': len(df), 'columns': [{'key': str(c), 'type': column_types[str(c)], 'sourceType': str(t)} for c,t in df.dtypes.items()], 'rows': rows, 'truncated': len(rows) < len(df), 'duplicateColumns': not unique})
    print('__NIDA_RESULT__' + json.dumps(result, ensure_ascii=False))
_nida_capture(${JSON.stringify(names.slice(0, 12))})
del _nida_capture
`
}
export function normalizeColumns(columns, rows = []) {
  return columns.map(column => {
    const key = String(column.key ?? column.name)
    const sourceType = String(column.sourceType ?? column.type ?? 'object')
    const declared = String(column.type ?? sourceType)
    const numeric = /^(u?int|float|decimal|double|number)/i.test(declared)
    const safeNumbers = rows.every(row => row[key] == null || (typeof row[key] === 'number' && Number.isFinite(row[key]) && (!Number.isInteger(row[key]) || Number.isSafeInteger(row[key]))))
    const type = numeric && safeNumbers ? 'number' : /^(datetime|date|timestamp)/i.test(declared) ? 'date' : /bool/i.test(declared) ? 'boolean' : 'text'
    return { key, name: key, fid: key, type, sourceType }
  })
}
export class OutputStore {
  constructor(directory) { this.directory = directory }
  path(workspaceId, documentId) { return join(this.directory, requireId(workspaceId), 'outputs', requireId(documentId)) }
  async put(scope, frame) {
    const rows = frame.rows ?? []
    const columns = normalizeColumns(frame.columns, rows)
    const duplicateColumns = new Set(columns.map(c => c.key)).size !== columns.length || !!frame.duplicateColumns
    const value = { ...scope, outputId: randomUUID(), name: frame.name, columns,
      schemaHash: createHash('sha256').update(JSON.stringify(columns)).digest('hex'),
      rowCount: frame.rowCount, snapshotRowCount: rows.length, truncated: !!frame.truncated,
      duplicateColumns, completeness: frame.truncated ? 'truncated' : duplicateColumns ? 'invalid' : 'complete',
      executedAt: new Date().toISOString(), rows }
    const directory = this.path(scope.workspaceId, scope.documentId)
    await mkdir(directory, { recursive: true })
    const target = join(directory, `${value.outputId}.json`), temporary = `${target}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(value)); await rename(temporary, target)
    const metadata = join(directory, `${value.outputId}.meta.json`), metadataTemp = `${metadata}.${randomUUID()}.tmp`
    await writeFile(metadataTemp, JSON.stringify(outputSummary(value))); await rename(metadataTemp, metadata)
    return value
  }
  async read(workspaceId, documentId, outputId) {
    const path = join(this.path(workspaceId, documentId), `${requireId(outputId)}.json`)
    return JSON.parse(await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return 'null'; throw error }))
  }
  async list(workspaceId, documentId, runId) {
    const directory = this.path(workspaceId, documentId)
    const names = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    const values = await Promise.all(names.filter(name => uuid.test(name.slice(0, -5)) && name.endsWith('.json')).map(async name => {
      const id = name.slice(0, -5)
      return readFile(join(directory, `${id}.meta.json`), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return this.read(workspaceId, documentId, id); throw error })
    }))
    return values.filter(value => value && (!runId || value.runId === runId)).sort((a, b) => b.executedAt.localeCompare(a.executedAt)).map(outputSummary)
  }
}
