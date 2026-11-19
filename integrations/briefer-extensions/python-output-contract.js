// Shared by the data import generator, native editor and execution bridge.
// Infer only our exact, unmodified import templates. Arbitrary Python requires
// an explicit output setting; assignments/display calls are not ownership proof.
const keywords = new Set('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(' '))
export const validPythonOutputName = name => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,159}$/.test(name) && !keywords.has(name)

export function sharedDatasetInputCode({datasetId,version=1,dataframeName='data',preview=true}) {
  if (!/^ds_[A-Za-z0-9_-]{1,160}$/.test(datasetId) || !Number.isSafeInteger(version) || version < 1 || !validPythonOutputName(dataframeName)) throw new Error('Invalid shared dataset input reference')
  return `# Shared dataset ${datasetId} v${version}
import json, os, urllib.request
import pandas as pd
# The runtime injects DATA_PLATFORM_API_URL; rows stay outside the notebook source.
_API = os.environ['DATA_PLATFORM_API_URL'].rstrip('/')
_DATASET = ${JSON.stringify(datasetId)}
_VERSION = ${version}
def _load_shared_dataset():
    schema = json.load(urllib.request.urlopen(f'{_API}/api/data/v1/datasets/{_DATASET}/schema?version={_VERSION}'))['value']
    columns = [c['name'] for c in schema['columns']]
    rows, offset, page_size = [], 0, 1000
    while True:
        request = urllib.request.Request(f'{_API}/api/data/v1/query', data=json.dumps({'datasetId': _DATASET, 'version': _VERSION, 'columns': columns, 'limit': page_size, 'offset': offset}).encode(), headers={'content-type': 'application/json'}, method='POST')
        page = json.load(urllib.request.urlopen(request))['value']
        rows.extend(page['rows'])
        if not page['hasMore']: break
        offset += page['limit']
    return pd.DataFrame(rows, columns=columns)
${dataframeName} = _load_shared_dataset()
print(f'Loaded {len(${dataframeName})} rows from shared dataset {_DATASET} v{_VERSION}')${preview ? `\ndisplay(${dataframeName}.head(100))` : ''}`
}

export function inferSharedDatasetOutput(source) {
  if (typeof source !== 'string') return undefined
  const text = source.replaceAll('\r\n','\n').trim()
  const header = text.match(/^# Shared dataset (ds_[A-Za-z0-9_-]{1,160}) v([1-9][0-9]*)\n/)
  const assignment = text.match(/^([A-Za-z_][A-Za-z0-9_]{0,159}) = _load_shared_dataset\(\)$/m)
  if (!header || !assignment || !validPythonOutputName(assignment[1]) || !Number.isSafeInteger(Number(header[2]))) return undefined
  const input = {datasetId:header[1],version:Number(header[2]),dataframeName:assignment[1]}
  return [true,false].some(preview => text === sharedDatasetInputCode({...input,preview})) ? input.dataframeName : undefined
}

export function resolvePythonOutputName(attributes, source) {
  // Empty string is an explicit opt-out, including for generated input cells.
  if (typeof attributes.notebookOutputName === 'string') return attributes.notebookOutputName || undefined
  return inferSharedDatasetOutput(source)
}
