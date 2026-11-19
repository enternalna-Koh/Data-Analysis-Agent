// Installed into Briefer apps/api/src/integration/. The only Briefer-specific server adapter.
import { Router } from 'express'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import * as Y from 'yjs'
import { prisma, getDocument, listDocuments, listDataSources } from '@briefer/database'
import { appendBlock, updateOrder, makePythonBlock, makeSQLBlock, makeRichTextBlock, makeVisualizationV2Block, isPythonBlock, isSQLBlock, isRichTextBlock, getPythonAttributes, getSQLAttributes, getRichTextAttributes, updateYText, ExecutionQueue, ExecutionQueueBatch } from '@briefer/editor'
import { getDocId, getYDocForUpdate } from '../yjs/v2/index.js'
import { DocumentPersistor } from '../yjs/v2/persistors.js'
import { upsertDocument } from '../document-tree.js'
import { executeCode } from '../python/index.js'
import { validate, capabilities, check, failure, TERMINAL, validatePresentation, validatePresentationVisibility, queryFixedOutput } from './local-contracts.mjs'
import { createNativeBridge, nativeContent, setNativeTitle, canonicalJSON } from './local-native.js'
import { createTrashBridge } from './local-trash.js'
import {setDirty} from '@briefer/editor'
import { registerLocalExecution, visibleRunStatus } from './local-execution.js'
import { OutputStore, outputSummary, frameCaptureCode, selectCaptureNames, captureOwnershipHint, outputOwnershipHint, hasVerifiedOutputOwnership } from './local-outputs.js'
import {resolvePythonOutputName,validPythonOutputName} from './python-output-contract.js'
import { platformSource, runPlatformQuery, dataframeInputCode, nativeColumns, nativeSQLResult } from './local-platform-sql.js'
import { codeFingerprint, beginExecution, outputIsCurrent, legacyExecution } from './local-lineage.js'
import { sqlMode, usesPlatformSQL } from './local-sql-mode.js'
import {applyPresentation,applyPresentationVisibility,presentationView,presentationEvidence,requirePresentationEvidence,requireServerOwnedLineage} from './local-presentation.js'
import {listRunSummaries} from './local-run-list.js'
import {upsertOrReadExact,readOrCreateDataWorkspace} from './local-project-initialization.js'
import {planNotePosition} from './local-note-position.js'

const bootId = randomUUID()
const active = new Map()
// Failed receipt writes remain recoverable without claiming a non-enqueued run
// owns the execution lock. A restart still resolves durable intents conservatively.
const pendingRunWrites = new Map()
const locks = new Map()
const hash = text => createHash('sha256').update(text).digest('hex')
const clone = value => JSON.parse(JSON.stringify(value))
const uuid = seed => { const h = hash(seed); return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}` }
const localUserId = uuid('dsh-gw-briefer-local-user-v1')
const now = () => new Date().toISOString()
const directory = () => process.env['BRIEFER_INTEGRATION_DIR'] || '/integration-data'
const outputs = () => new OutputStore(directory())
async function serial(key, fn) {
  const previous = locks.get(key) || Promise.resolve()
  const current = previous.catch(() => {}).then(fn)
  locks.set(key, current)
  try { return await current } finally { if (locks.get(key) === current) locks.delete(key) }
}
async function putRun(run) {
  try {
    await serial(`file:${run.runId}`, async () => {
      const path = join(directory(), run.workspaceId)
      await mkdir(path, { recursive: true })
      const tmp = join(path, `${run.runId}.${randomUUID()}.tmp`)
      await writeFile(tmp, JSON.stringify(run))
      await rename(tmp, join(path, `${run.runId}.json`))
    })
    if (pendingRunWrites.get(run.runId) === run) pendingRunWrites.delete(run.runId)
  } catch (error) { pendingRunWrites.set(run.runId, run); throw error }
}
async function readRun(workspaceId, runId) {
  const known = active.get(runId)?.run ?? pendingRunWrites.get(runId)
  if (known) {
    if (known.workspaceId !== workspaceId) return null
    if (pendingRunWrites.has(runId)) { try { await putRun(known) } catch { /* Return the known admission/execution fact even while storage is unavailable. */ } }
    return known
  }
  const run = await readFile(join(directory(), workspaceId, `${runId}.json`), 'utf8').then(JSON.parse).catch(e => { if (e.code === 'ENOENT') return null; throw e })
  if (run && !TERMINAL.has(run.status) && run.bootId !== bootId) {
    run.status = 'interrupted'; run.finishedAt = now(); run.error = 'Briefer 服务已重启；本次执行状态无法继续确认，请检查结果后重新执行。'
    try { await putRun(run) } catch { /* Preserve interrupted in memory; never replay the old queue. */ }
  }
  return run
}
function summary(run) {
  if (!run) return null
  const { frames, outputs, sources, bootId: _boot, fingerprint: _fp, ...rest } = run
  return { ...rest, status: visibleRunStatus(run.status, active.has(run.runId)), ...(pendingRunWrites.has(run.runId)?{receiptPersistencePending:true}:{}), sources: (sources || []).map(s => ({ blockId:s.blockId, language:s.language, sourceHash:hash(s.source) })), dataframes: (frames || []).map(({ rows, ...frame }) => frame), outputCount: outputs?.length || 0 }
}
async function runsFor(workspaceId, documentId, limit=20) {
  // Native editor admission can be accepted before its first receipt write.
  // Keep those execution facts visible even if disk persistence is unavailable.
  const volatile = () => [...active.values()].map(entry=>entry.run).concat([...pendingRunWrites.values()])
  const before = volatile()
  const saved = await listRunSummaries({directory:join(directory(),workspaceId),documentId,limit,readRun:runId=>readRun(workspaceId,runId),summarize:summary})
  const values = new Map(saved.map(run=>[run.runId,run]))
  for (const run of [...before,...volatile()]) {
    if (run.workspaceId===workspaceId&&(!documentId||run.documentId===documentId)) values.set(run.runId,summary(run))
  }
  const executing = run => active.has(run.runId)||['queued','running','capturing','aborting','cancelling','preparing'].includes(run.status)
  const recent = run => Math.max(...['createdAt','startedAt','finishedAt'].map(key=>Date.parse(run[key])||0))
  return [...values.values()].sort((a,b)=>Number(executing(b))-Number(executing(a))||recent(b)-recent(a)).slice(0,limit)
}
async function project(args) {
  check(/^p_[a-f0-9]{24}$/.test(args.projectId), 'INVALID_PROJECT', '项目 ID 无效')
  const workspaceId = uuid(`dsh-gw:${args.projectId}`)
  // The shared user and workspace membership must initialize together. The
  // exact-key conflict fallback also handles another API process winning first.
  return serial('project:initialize', async () => {
    if (args.dataWorkspaceId) {
      check(/^p_[a-f0-9]{24}$/.test(args.dataWorkspaceId), 'INVALID_PROJECT', 'Invalid data workspace')
      const scopePath = join(directory(), workspaceId, 'data-workspace.json')
      const scope = await readOrCreateDataWorkspace(scopePath, args.dataWorkspaceId)
      check(scope.dataWorkspaceId === args.dataWorkspaceId, 'PROJECT_SCOPE', 'Notebook data workspace mapping cannot change', {}, 403)
    }
    await upsertOrReadExact(prisma().user, { where: { id: localUserId }, create: { id: localUserId, email: 'local@dsh.invalid', name: '本地用户', confirmedAt: new Date() }, update: {} })
    await upsertOrReadExact(prisma().workspace, { where: { id: workspaceId }, create: { id: workspaceId, name: String(args.projectName || args.projectId).slice(0,200), ownerId: localUserId }, update: {} })
    await upsertOrReadExact(prisma().userWorkspace, { where: { userId_workspaceId: { userId: localUserId, workspaceId } }, create: { userId: localUserId, workspaceId, role: 'admin' }, update: {} })
    return workspaceId
  })
}
function blockSourceValue(block, doc) {
  const id = block.getAttribute('id'), title = block.getAttribute('title') || ''
  if (isPythonBlock(block)) {
    const source = getPythonAttributes(block).source.toString(), outputName = resolvePythonOutputName(block.getAttributes(), source)
    return { id, title, language: 'python', source, ...(outputName ? {outputName} : {}) }
  }
  if (isSQLBlock(block)) { const a = getSQLAttributes(block, doc.blocks); return { id, title, language: 'sql', source: a.source.toString(), dataSourceId: a.dataSourceId, isFileDataSource: a.isFileDataSource, dataframeName: a.dataframeName.value } }
  if (isRichTextBlock(block)) {
    const text=node=>node instanceof Y.XmlText?node.toDelta().map(p=>typeof p.insert==='string'?p.insert:'').join(''):node.toArray().map(text).join(node instanceof Y.XmlFragment?'\n':'')
    return { id, title, language: 'markdown', source: text(getRichTextAttributes(block).content) }
  }
  if (block.getAttribute('renderer') === 'gw') return { id, title, language: 'gw', source: '', type: block.getAttribute('type'), gw: block.getAttribute('gw') }
  return { id, title, language: 'unsupported', source: '', type: block.getAttribute('type') }
}
function blockValue(block,doc) {const source=blockSourceValue(block,doc);return {...source,...presentationView(block,{language:source.language})}}
function readDoc(doc, title) {
  const order = doc.layout.toArray().flatMap(group => group.getAttribute('tabs')?.toArray().map(tab => tab.getAttribute('id')) || [])
  const blocks = [...doc.blocks.values()].map(b => blockValue(b, doc)).sort((a,b) => order.indexOf(a.id)-order.indexOf(b.id))
  const content = { title, blocks }
  return { documentId: doc.documentId, ...content, revision: hash(canonicalJSON({ ...content, native:nativeContent(doc) })), saveStatus: 'saved', dataframes: [...doc.dataframes.values()] }
}
function appendAfter(doc, id, block, afterBlockId) {
  const index = afterBlockId ? doc.layout.toArray().findIndex(group => group.getAttribute('tabs')?.toArray().some(tab => tab.getAttribute('id') === afterBlockId)) : -1
  check(!afterBlockId || index >= 0, 'BLOCK_NOT_FOUND', '找不到插入位置对应的单元格', {}, 404)
  appendBlock(id, block, doc.blocks, doc.layout)
  if (index >= 0 && index + 1 < doc.layout.length - 1) updateOrder(doc.layout, doc.layout.get(doc.layout.length - 1).getAttribute('id'), index + 1)
}
async function withDoc(socketServer, workspaceId, documentId, fn, {allowDeleted=false}={}) {
  const document = await getDocument(documentId)
  check(document && document.workspaceId === workspaceId, 'DOCUMENT_NOT_FOUND', '当前项目中找不到笔记本', {}, 404)
  check(allowDeleted||!document.deletedAt,'NOTEBOOK_TRASHED','此 Notebook 已移入回收站，请先恢复后再打开。',{documentId:document.id,title:document.title,deletedAt:document.deletedAt},409)
  const id = getDocId(documentId, null), persistor = new DocumentPersistor(id, documentId)
  return getYDocForUpdate(id, socketServer, documentId, workspaceId, doc => fn(doc, document, persistor), persistor)
}
function version(doc, document, revision) { const current = readDoc(doc, document.title); check(current.revision === revision, 'VERSION_CONFLICT', '笔记本已更新，请重新读取后决定修改', { expectedRevision: revision, actualRevision: current.revision }, 409); return current }
function idle(documentId) { check(![...active.values()].some(r => r.run.documentId === documentId), 'EXECUTION_BUSY', '笔记本正在运行或保存结果，完成后再修改或运行', {}, 409) }
function cached(doc, method, args) {
  const fingerprint = hash(JSON.stringify({ method, args }))
  const previous = doc.ydoc.getMap('nida:operations').get(args.operationId)
  if (previous) { check(previous.fingerprint === fingerprint, 'OPERATION_ID_REUSED', 'operationId 已用于不同请求', {}, 409); return { duplicate: true, ...previous.value } }
  return null
}
function remember(doc, method, args, value) { doc.ydoc.getMap('nida:operations').set(args.operationId, { fingerprint: hash(JSON.stringify({ method, args })), value: clone(value) }); return value }

// Never replay a persisted queue after a process/kernel restart in the local integration.
// A notebook load is not consent to repeat SQL/Python side effects.
export function prepareLocalDocument(ydoc) {
  if (process.env['BRIEFER_LOCAL_ONLY'] !== 'true') return
  const queue = ydoc.getArray('executionQueue')
  if (queue.length) queue.delete(0, queue.length)
}

async function captureFrames(doc, selectedNames, item) {
  const names = (selectedNames ?? [...doc.dataframes.keys()]).filter(n => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !n.startsWith('_nida_'))
  const code = frameCaptureCode(names)
  let text = '', error = null
  const execution = await executeCode(doc.workspaceId, doc.id, code, outputs => { for (const output of outputs) { if (output.type === 'stdio' && output.name === 'stdout') text += output.text; if (output.type === 'error') error = output.evalue } }, { storeHistory: false })
  const unsubscribe = item?.observeStatus(status => { if (status._tag === 'aborting') void execution.abort() })
  const timer = setTimeout(() => { void execution.abort() }, 30000)
  try { await execution.promise } finally { clearTimeout(timer); unsubscribe?.() }
  check(!error, 'SNAPSHOT_FAILED', error || '结果快照失败')
  const start = text.indexOf('__NIDA_RESULT__')
  check(start >= 0, 'SNAPSHOT_FAILED', '没有收到结果快照')
  const frames = JSON.parse(text.slice(start + 15).trim())
  return { frames, omittedFrameCount: Math.max(0, names.length - 12) }
}
function executionStates(doc, sources) {
  return new Map(sources.filter(source => ['python', 'sql'].includes(source.language)).map(source => {
    const id = source.blockId ?? source.id, attributes = doc.blocks.get(id)?.getAttributes() ?? {}
    return [id, attributes.notebookExecution ?? legacyExecution(source, attributes, sources)]
  }))
}
async function validateBlockPresentation(doc,workspaceId,blockId,language,presentation,sources=readDoc(doc,'').blocks) {
  if(presentation===undefined)return
  validatePresentation(presentation,{language})
  const values=presentation.evidenceOutputIds?.length?await outputs().list(workspaceId,doc.documentId):[]
  requirePresentationEvidence(presentation,{documentId:doc.documentId,language,blockId,outputs:values,sources,states:executionStates(doc,sources)})
}
async function validateGwPresentationInput(doc,workspaceId,gw,presentation) {
  if(presentation?.role!=='result')return
  const values=await outputs().list(workspaceId,doc.documentId),sources=readDoc(doc,'').blocks,states=executionStates(doc,sources)
  const input=gw?.input
  const output=values.find(value=>value.producerBlockId===input?.producerBlockId&&value.name===input?.outputName&&(input.binding==='pinned'?value.outputId===input.pinnedOutputId:outputIsCurrent(value,sources,states)))
  check(output&&output.documentId===doc.documentId&&output.completeness==='complete'&&!output.truncated&&!output.duplicateColumns&&hasVerifiedOutputOwnership(output,sources)&&outputIsCurrent(output,sources,states),'PRESENTATION_EVIDENCE_INVALID','正式图表或指标卡需要同一 Notebook 中已验证、完整且未过期的输入。',{},409)
}
async function validateNativePresentations(doc,candidate,workspaceId) {
  requireServerOwnedLineage(doc.blocks,candidate.getMap('blocks'))
  const previous=new Map(readDoc(doc,'').blocks.map(block=>[block.id,block]))
  const next={ydoc:candidate,documentId:doc.documentId,blocks:candidate.getMap('blocks'),layout:candidate.getArray('layout'),dataframes:candidate.getMap('dataframes')}
  const sources=readDoc(next,'').blocks
  for(const block of sources){
    const old=previous.get(block.id)
    const raw=next.blocks.get(block.id),intent=raw.getAttribute('notebookPresentation'),collapsed=raw.getAttribute('notebookPresentationCollapsed')
    if(collapsed!==undefined)check(typeof collapsed==='boolean','INVALID_PRESENTATION','notebookPresentationCollapsed 必须为布尔值。')
    if(intent===undefined)continue
    // Upstream edits may make existing evidence stale without blocking a save.
    // Newly asserted intent or rewritten conclusions must pass current checks.
    const changed=canonicalJSON(doc.blocks.get(block.id)?.getAttribute('notebookPresentation'))!==canonicalJSON(intent)
    if(changed||(block.language==='markdown'&&intent?.role==='result'&&old?.source!==block.source))await validateBlockPresentation(next,workspaceId,block.id,block.language,intent,sources)
    if(block.language==='gw'&&(changed||canonicalJSON(old?.gw?.input)!==canonicalJSON(block.gw?.input)))await validateGwPresentationInput(next,workspaceId,block.gw,intent)
  }
}
async function readPresentationEvidence(doc,workspaceId,snapshot) {
  if(!snapshot.blocks.some(block=>block.presentation))return snapshot
  const values=await outputs().list(workspaceId,doc.documentId),states=executionStates(doc,snapshot.blocks)
  return {...snapshot,blocks:snapshot.blocks.map(block=>block.presentation?{...block,presentationEvidence:presentationEvidence(block.presentation,{documentId:doc.documentId,language:block.language,blockId:block.id,outputs:values,sources:snapshot.blocks,states})}:block)}
}
function invalidateCharts(doc, sources) {
  const states = executionStates(doc, sources)
  for (const block of doc.blocks.values()) {
    if (block.getAttribute('renderer') === 'gw' && block.getAttribute('gw')?.input?.binding === 'upstream' &&
      block.getAttribute('output') && (!outputIsCurrent(block.getAttribute('output'), sources, states) || !hasVerifiedOutputOwnership(block.getAttribute('output'), sources))) block.setAttribute('notebookStale', true)
  }
}
function markStale(doc, before, after) {
  for (const block of doc.blocks.values()) if (block.getAttribute('renderer') === 'gw' && block.getAttribute('output') && block.getAttribute('gw')?.input?.binding !== 'pinned') {
    const id = block.getAttribute('id')
    if (codeFingerprint(before, id) !== codeFingerprint(after, id)) block.setAttribute('notebookStale', true)
  }
}
async function dataWorkspace(workspaceId, fallback) {
  const value = await readFile(join(directory(), workspaceId, 'data-workspace.json'), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  return value?.dataWorkspaceId ?? fallback
}
async function executeHidden(doc, source, item) {
  let error
  const execution = await executeCode(doc.workspaceId, doc.id, source, values => { error ??= values.find(value => value.type === 'error')?.evalue }, { storeHistory: false })
  const stop = item.observeStatus(status => { if (status._tag === 'aborting') void execution.abort() })
  try { await execution.promise; check(!error, 'DATAFRAME_IMPORT_FAILED', error ?? 'DataFrame import failed') } finally { stop() }
}
function track(doc, persistor, batch, run) {
  doc.updating++ // Keep the live document while executing and capturing results.
  const items = [...batch], statuses = items.map(i => i.getStatus()), disposers = []
  const priorFrameNames = new Map()
  let finishing = false
  const entry = { run, batch }
  active.set(run.runId, entry)
  const finish = async status => {
    if (finishing) return
    finishing = true
    try {
      run.outputs = [...doc.blocks.values()].filter(b => items.some(i => i.getBlockId() === b.getAttribute('id'))).map(b => ({ blockId: b.getAttribute('id'), result: clone(b.getAttribute('result') ?? null) }))
      // Each code item has already captured its output before the next item runs.
      run.status = status; run.finishedAt = now()
      await persistor.persist(doc)
    } catch (error) { run.status = 'failed'; run.error = error.message; run.finishedAt = now() }
    finally {
      clearTimeout(timeout); unregister(); for (const dispose of disposers) dispose()
      try { await putRun(run) }
      catch { /* pendingRunWrites retains the terminal receipt after active is released. */ }
      finally { active.delete(run.runId); doc.updating-- }
    }
  }
  const unregister = registerLocalExecution(run.documentId, batch, {
    async start(context) {
      if (!['python', 'sql'].includes(context.tag)) return
      const blockId = context.item.getBlockId(), states = executionStates(doc, run.sources)
      if (context.tag === 'python') {
        const outputName = run.sources.find(source => source.blockId === blockId)?.outputName
        check(!outputName || validPythonOutputName(outputName), 'INVALID_OUTPUT_NAME', '表格输出变量名无效，请在单元格中重新设置。')
        // Recover legacy generated imports before execution. Existing snapshots
        // retain their original ownership evidence; only a new run confirms it.
        if (outputName && context.block.getAttribute('notebookOutputName') === undefined) context.block.setAttribute('notebookOutputName', outputName)
      }
      priorFrameNames.set(blockId, new Set(doc.dataframes.keys()))
      context.block.setAttribute('notebookExecution', { ...beginExecution(run.sources, blockId, states, randomUUID(), run.runId), startedAt: now() })
      invalidateCharts(doc, run.sources)
      await persistor.persist(doc)
    },
    async execute(context) {
      if (!usesPlatformSQL(context.block.getAttributes(), context.tag)) return false
      const source = platformSource(context.block.getAttribute('dataSourceId'), await dataWorkspace(run.workspaceId, run.projectId))
      if (!source || !['sql', 'sql-load-page'].includes(context.tag)) return false
      const attrs = getSQLAttributes(context.block, doc.blocks)
      if (context.tag === 'sql-load-page') {
        const reference = context.block.getAttribute('notebookOutputs')?.[0]
        const value = reference && await outputs().read(run.workspaceId, run.documentId, reference.outputId)
        check(value, 'OUTPUT_NOT_FOUND', '请先运行 SQL 以创建固定结果')
        context.block.setAttribute('result', nativeSQLResult(value, attrs.page ?? 0)); context.item.setCompleted('success'); return true
      }
      context.block.setAttribute('startQueryTime', now())
      const sql = context.metadata?.selectedCode ?? attrs.source.toString()
      const result = await runPlatformQuery({ source, sql, item: context.item })
      await executeHidden(doc, dataframeInputCode(attrs.dataframeName.value, result), context.item)
      context.block.setAttribute('result', nativeSQLResult(result)); context.block.setAttribute('lastQuery', sql); context.block.setAttribute('lastQueryTime', now())
      doc.dataframes.set(attrs.dataframeName.value, { id: context.item.getBlockId(), blockId: context.item.getBlockId(), name: attrs.dataframeName.value, columns: nativeColumns(result.columns), updatedAt: now() })
      context.item.setCompleted('success'); return true
    },
    async capture(context) {
      const blockId = context.item.getBlockId()
      const explicitName = isSQLBlock(context.block) ? getSQLAttributes(context.block, doc.blocks).dataframeName.value : run.sources.find(source => source.blockId === blockId)?.outputName
      const selected = selectCaptureNames(doc.dataframes, blockId, priorFrameNames.get(blockId), explicitName)
      const captured = selected.length ? await captureFrames(doc, selected, context.item) : {frames:[],omittedFrameCount:0}
      check(!explicitName || captured.frames.some(frame => frame.name === explicitName), 'OUTPUT_NOT_FOUND', `本单元格声明的输出 ${explicitName} 不是可用的 pandas DataFrame，请检查变量名后重新运行。`)
      const saved = []
      for (const frame of captured.frames) {
        const ownership = captureOwnershipHint(run.sources.find(source => source.blockId === blockId), frame.name)
        const value = await outputs().put({ workspaceId: run.workspaceId, documentId: run.documentId, runId: run.runId, executionId: context.block.getAttribute('notebookExecution')?.executionId, sourceRevision: run.sourceRevision, producerBlockId: blockId, sourceFingerprint: codeFingerprint(run.sources, blockId), outputOwnershipHint: ownership }, frame)
        saved.push(outputSummary(value)); run.outputRefs ??= []; run.outputRefs.push(outputSummary(value))
        run.frames = [...run.frames.filter(previous => previous.name !== frame.name), { ...frame, outputId: value.outputId, producerBlockId: blockId, outputOwnershipHint: ownership }]
      }
      run.omittedFrameCount = Math.max(run.omittedFrameCount ?? 0, captured.omittedFrameCount)
      context.block.setAttribute('notebookOutputs', saved)
      for (const block of doc.blocks.values()) {
        const input = block.getAttribute('gw')?.input, result = block.getAttribute('output')
        if (block.getAttribute('renderer') === 'gw' && input?.binding === 'upstream' && result && saved.some(value => value.name === input.outputName && value.producerBlockId === input.producerBlockId && value.outputId !== result.outputId)) block.setAttribute('notebookStale', true)
      }
      await putRun(run); await persistor.persist(doc)
    },
    async visualize(context) {
      const attrs = context.block.getAttribute('gw'), input = attrs?.input
      check(attrs?.schemaVersion === 1 && input?.outputName, 'GW_INPUT_REQUIRED', '请选择上方代码块的数据结果')
      const order = run.sources.map(source => source.blockId)
      const position = order.indexOf(context.item.getBlockId())
      const upstream = new Set(order.slice(0, position))
      let value
      if (input.binding === 'pinned') value = await outputs().read(run.workspaceId, run.documentId, input.pinnedOutputId)
      else {
        const all = await outputs().list(run.workspaceId, run.documentId)
        const candidates = all.filter(result => result.name === input.outputName && upstream.has(result.producerBlockId) && (!input.producerBlockId || result.producerBlockId === input.producerBlockId))
        const states = executionStates(doc, run.sources)
        value = candidates.find(result => hasVerifiedOutputOwnership(result, run.sources) && outputIsCurrent(result, run.sources, states))
      }
      check(value && upstream.has(value.producerBlockId) && value.name === input.outputName && (!input.producerBlockId || value.producerBlockId === input.producerBlockId), 'GW_OUTPUT_NOT_READY', '上游结果不存在、已过期或归属未验证；请为 Python 声明 outputName 后运行，或使用 SQL 结果')
      check(value.completeness === 'complete', 'INCOMPLETE_RESULT', '上游结果截断或字段重复，请先缩小结果再制图')
      context.block.setAttribute('output', { kind: 'gw', ...outputSummary(value), executedAt: now() })
      context.block.setAttribute('error', null)
      context.block.setAttribute('notebookStale', false)
      await persistor.persist(doc)
    },
    async settled(context, completion) {
      if (!['python', 'sql'].includes(context.tag)) return
      const execution = context.block.getAttribute('notebookExecution')
      if (execution) context.block.setAttribute('notebookExecution', { ...execution, status: completion === 'success' ? 'succeeded' : completion === 'aborted' ? 'cancelled' : 'failed', finishedAt: now() })
      invalidateCharts(doc, run.sources)
      await persistor.persist(doc)
    },
    async fail(context, error) {
      run.error = error.message
      // Keep the safe machine-readable failure alongside the legacy display text.
      // Do not expose connector payloads, connection details, or arbitrary errors.
      if (typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)) run.errorCode = error.code
      if (context.tag === 'sql') context.block.setAttribute('result', { type: 'syntax-error', message: error.message })
      const execution = context.block.getAttribute('notebookExecution')
      if (execution && ['python', 'sql'].includes(context.tag)) {
        context.block.setAttribute('notebookExecution', { ...execution, ...(run.errorCode ? { errorCode: run.errorCode } : {}), status: context.item.getStatus()._tag === 'aborting' ? 'cancelled' : 'failed', finishedAt: now() })
        invalidateCharts(doc, run.sources)
      }
      await putRun(run)
    }
  })
  const update = () => {
    if (finishing) return
    if (statuses.every(s => s._tag === 'completed')) {
      const status = statuses.some(s => s.status === 'error') ? 'failed' : statuses.some(s => s.status === 'aborted') ? 'cancelled' : 'succeeded'
      // Leave the native executor callback before querying its kernel.
      queueMicrotask(() => { void finish(status) })
    } else {
      const next = statuses.some(s => s._tag === 'aborting') ? 'cancelling' : statuses.some(s => s._tag === 'running') ? 'running' : 'queued'
      if (run.status !== next) { run.status = next; if (next === 'running') run.startedAt ||= now(); void putRun(run).catch(() => { /* Keep active progress and the recoverable receipt; do not crash the API on a background write failure. */ }) }
    }
  }
  items.forEach((item, index) => disposers.push(item.observeStatus(status => { statuses[index] = status; update() })))
  const timeout = setTimeout(() => { run.error = '执行超过 10 分钟，已请求取消'; batch.abort() }, 600000)
  update()
}

async function invoke(socketServer, method, args) {
  validate(method, args)
  if(method.startsWith('native.')) return nativeBridge.invoke(socketServer,method,args)
  if(['trash','restore','trash.list','trash.state'].includes(method))return trashBridge.invoke(socketServer,method,args)
  if (method === 'capabilities') return capabilities()
  const workspaceId = await project(args)
  if (method === 'documents') return (await listDocuments(workspaceId)).filter(d => !d.deletedAt).map(d => ({ documentId: d.id, title: d.title, updatedAt: d.updatedAt }))
  if (method === 'sources') return [{ id: 'local-dataframes', type: 'duckdb', name: '当前笔记本数据帧 / 文件 SQL', isFileDataSource: true }, ...(await listDataSources(workspaceId)).map(s => ({ id: s.data.id, name: s.data.name, type: s.type }))]
  if (method === 'create') {
    const documentId = uuid(`${workspaceId}:document:${args.operationId}`)
    return serial(documentId, async () => {
      const old = await getDocument(documentId)
      if (old) { check(old.title === args.title && old.workspaceId === workspaceId, 'OPERATION_ID_REUSED', '创建操作 ID 已使用', {}, 409); return withDoc(socketServer, workspaceId, documentId, d => ({ ...readDoc(d, old.title), duplicate: true })) }
      await prisma().$transaction(tx => upsertDocument(documentId, args.title, workspaceId, null, -1, 2, tx))
      return withDoc(socketServer, workspaceId, documentId, async (doc, document, persistor) => { setNativeTitle(doc,document.title);await persistor.persist(doc); return readDoc(doc, document.title) })
    })
  }
  if (method === 'state' && !args.documentId) return { runs: args.runId ? [await readRun(workspaceId,args.runId)].filter(Boolean).map(summary) : await runsFor(workspaceId,undefined,30) }
  return serial(args.documentId, () => withDoc(socketServer, workspaceId, args.documentId, async (doc, document, persistor) => {
    if (method === 'read') return { ...await readPresentationEvidence(doc,workspaceId,readDoc(doc, document.title)), runs: await runsFor(workspaceId, args.documentId) }
    if (method === 'gw.binding') {
      let source = doc.ydoc, saved = null
      if (args.published) {
        saved = await prisma().yjsAppDocument.findFirst({ where: { documentId: args.documentId }, orderBy: { createdAt: 'desc' } })
        check(saved, 'NO_SAVED_VERSION', '请先保存一个版本', {}, 409)
        source = new Y.Doc(); Y.applyUpdate(source, saved.state)
      }
      try {
        const block = source.getMap('blocks').get(args.blockId)
        check(block?.getAttribute('renderer') === 'gw', 'BLOCK_NOT_FOUND', '当前版本中找不到 GW 单元格', {}, 404)
        const gw = block.getAttribute('gw'), output = block.getAttribute('output') ?? null
        const sources = saved ? null : readDoc(doc, document.title).blocks
        const stale = gw?.input?.binding !== 'pinned' && (!!block.getAttribute('notebookStale') || !!output && !!sources && (!outputIsCurrent(output, sources, executionStates(doc, sources)) || !hasVerifiedOutputOwnership(output, sources)))
        return { gw, output: output ? { ...output, stale } : null, stale, revision: saved ? hash(saved.state) : readDoc(doc, document.title).revision }
      } finally { if (saved) source.destroy() }
    }
    if (method === 'outputs.list') {
      let values = await outputs().list(workspaceId, args.documentId, args.runId)
      const sources = readDoc(doc, document.title).blocks
      const states = executionStates(doc, sources)
      values = values.map(value => ({ ...value, outputOwnershipHint: outputOwnershipHint(value, sources), stale: !outputIsCurrent(value, sources, states) }))
      if (args.blockId) {
        const order = readDoc(doc, document.title).blocks.map(block => block.id)
        check(order.includes(args.blockId), 'BLOCK_NOT_FOUND', 'Block not found', {}, 404)
        const upstream = new Set(order.slice(0, order.indexOf(args.blockId)))
        values = values.filter(value => upstream.has(value.producerBlockId))
      }
      return { outputs: values }
    }
    if (method === 'outputs.query') {
      const output = await outputs().read(workspaceId, args.documentId, args.outputId)
      check(output && output.workspaceId === workspaceId, 'OUTPUT_NOT_FOUND', '此笔记本中找不到固定结果', {}, 404)
      const current = readDoc(doc, document.title)
      if (args.expectedRevision !== undefined) check(current.revision === args.expectedRevision, 'VERSION_CONFLICT', '笔记本已变化，请重新读取后查看结果。', {}, 409)
      const result = queryFixedOutput(output,args)
      return { ...result, currentRevision:current.revision, outputOwnershipHint:outputOwnershipHint(output,current.blocks), stale:!outputIsCurrent(output,current.blocks,executionStates(doc,current.blocks)) }
    }
    if (method === 'outputs.read') {
      const output = await outputs().read(workspaceId, args.documentId, args.outputId)
      check(output, 'OUTPUT_NOT_FOUND', '此笔记本中找不到固定结果', {}, 404)
      const offset = args.offset ?? 0, limit = Math.min(args.limit ?? 100, 500)
      return { ...outputSummary(output), outputOwnershipHint: outputOwnershipHint(output, readDoc(doc, document.title).blocks), rows: output.rows.slice(offset, offset + limit), offset, limit, hasMore: offset + limit < output.rows.length }
    }
    if (method === 'outputs.register') {
      const prior = cached(doc, method, args); if (prior) { await persistor.persist(doc); return prior }
      idle(args.documentId); version(doc, document, args.expectedRevision)
      let block = doc.blocks.get(args.blockId)
      check(block?.getAttribute('renderer') === 'gw' && block.getAttribute('gw'), 'OUTPUT_SCOPE', 'GW 的来源结果已变化，请重新计算', {}, 409)
      // Never stamp rows computed earlier with a config read after asynchronous I/O.
      const sourceFingerprint = hash(canonicalJSON(block.getAttribute('gw')))
      const source = await outputs().read(workspaceId, args.documentId, args.sourceOutputId)
      check(typeof args.outputName === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(args.outputName), 'INVALID_OUTPUT_NAME', '请输入有效的数据帧名称')
      check(Array.isArray(args.rows) && args.rows.length <= 20000 && Array.isArray(args.columns) && args.columns.length <= 2000 && Buffer.byteLength(JSON.stringify(args.rows)) <= 8 * 1024 * 1024, 'INVALID_OUTPUT', '结果超出快照范围')
      const names = args.columns.map(column => String(column.key ?? column.name))
      check(names.length > 0 && names.every(name => name && name.length <= 1024) && new Set(names).size === names.length && args.rows.every(row => row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every(name => names.includes(name))), 'INVALID_OUTPUT', '结果字段不一致或重复')
      idle(args.documentId); version(doc, document, args.expectedRevision)
      block = doc.blocks.get(args.blockId)
      check(block?.getAttribute('renderer') === 'gw' && source?.outputId === args.sourceOutputId && block.getAttribute('output')?.outputId === source.outputId, 'OUTPUT_SCOPE', 'GW 的来源结果已变化，请重新计算', {}, 409)
      const value = await outputs().put({ workspaceId, documentId: args.documentId, runId: source.runId, sourceRevision: args.expectedRevision, producerBlockId: args.blockId, sourceOutputId: source.outputId, sourceFingerprint }, { name: args.outputName, columns: args.columns, rows: args.rows, rowCount: args.rows.length, truncated: false })
      const current = readDoc(doc, document.title)
      const result = { ...outputSummary(value), currentRevision: current.revision, documentChanged: current.revision !== args.expectedRevision, stale: !outputIsCurrent(value, current.blocks, executionStates(doc, current.blocks)) }
      remember(doc, method, args, result); await persistor.persist(doc); return result
    }
    if (method === 'gw.write') {
      const prior = cached(doc, method, args); if (prior) { await persistor.persist(doc); return prior }
      idle(args.documentId); version(doc, document, args.expectedRevision)
      check(args.gw?.schemaVersion === 1 && typeof args.gw.input?.outputName === 'string' && ['upstream', 'pinned'].includes(args.gw.input.binding) && args.gw.spec && Buffer.byteLength(JSON.stringify(args.gw)) <= 500000, 'INVALID_GW_BLOCK', 'GW 配置无效')
      const id = args.blockId ?? randomUUID(); let existing = doc.blocks.get(id)
      check(!args.blockId || existing?.getAttribute('renderer') === 'gw', 'BLOCK_TYPE_CONFLICT', '只能更新 GW 单元格')
      await validateBlockPresentation(doc,workspaceId,id,'gw',args.presentation??existing?.getAttribute('notebookPresentation'))
      await validateGwPresentationInput(doc,workspaceId,args.gw,args.presentation??existing?.getAttribute('notebookPresentation'))
      idle(args.documentId); version(doc, document, args.expectedRevision)
      existing = doc.blocks.get(id)
      doc.ydoc.transact(() => {
        const block = existing ?? makeVisualizationV2Block(id, { dataframeName: args.gw.input.outputName })
        if (!existing) appendAfter(doc, id, block, args.afterBlockId)
        block.setAttribute('renderer', 'gw'); block.setAttribute('gw', clone(args.gw))
        block.setAttribute('input', { ...block.getAttribute('input'), dataframeName: args.gw.input.outputName })
        if (args.title !== undefined) block.setAttribute('title', args.title)
        applyPresentation(block,args.presentation,{created:!existing,language:'gw'})
        setDirty(doc.ydoc)
      })
      const value = { ...readDoc(doc, document.title), blockId: id }; remember(doc, method, args, value); await persistor.persist(doc); return value
    }
    if (method === 'state') {
      const runs = args.runId ? [await readRun(workspaceId, args.runId)].filter(Boolean).map(summary) : await runsFor(workspaceId, args.documentId)
      check(!runs.some(r => r && r.documentId !== args.documentId), 'RUN_NOT_FOUND', '此笔记本中找不到执行任务', {}, 404)
      return { documentId: args.documentId, revision: readDoc(doc, document.title).revision, runs: runs.slice(0,20) }
    }
    if (['result', 'cancel'].includes(method)) {
      const run = active.get(args.runId)?.run ?? await readRun(workspaceId, args.runId)
      check(run && run.documentId === args.documentId && run.workspaceId === workspaceId, 'RUN_NOT_FOUND', '找不到执行任务', {}, 404)
      if (method === 'cancel') {
        if (!TERMINAL.has(run.status)) { const live = active.get(run.runId); check(live && run.status !== 'capturing', 'RUN_NOT_CANCELLABLE', '任务已结束执行，正在保存结果'); live.batch.abort(); run.status = 'cancelling'; await putRun(run) }
        return summary(run)
      }
      const visibleStatus = visibleRunStatus(run.status, active.has(run.runId))
      check(TERMINAL.has(visibleStatus), 'RESULT_NOT_READY', '执行尚未结束，请稍后查询状态', { status: visibleStatus }, 409)
      if (!args.dataframeName) return { ...summary(run), outputs: (run.outputs || []).map(o => ({ ...o, result: JSON.stringify(o.result).length > 30000 ? { truncated: true, preview: JSON.stringify(o.result).slice(0,30000) } : o.result })) }
      const frame = run.frames?.find(f => f.name === args.dataframeName)
      check(frame, 'FRAME_NOT_FOUND', '本次运行快照中没有指定数据帧', {}, 404)
      const offset = args.offset ?? 0, limit = Math.min(args.limit ?? 100, 500)
      return { runId: run.runId, documentId: run.documentId, sourceRevision: run.sourceRevision, ...frame, rows: frame.rows.slice(offset, offset+limit), offset, limit, snapshotRowCount: frame.rows.length, hasMore: offset+limit < frame.rows.length, nextOffset: offset+limit < frame.rows.length ? offset+limit : null }
    }
    if(method==='presentation.write'){
      const prior=cached(doc,method,args);if(prior){await persistor.persist(doc);return prior}
      idle(args.documentId);version(doc,document,args.expectedRevision)
      let block=doc.blocks.get(args.blockId)
      check(block,'BLOCK_NOT_FOUND','当前笔记本找不到此单元格。',{},404)
      if(args.afterBlockId!==undefined){
        check(isRichTextBlock(block),'NOTE_POSITION_MARKDOWN_ONLY','只能调整 Markdown 说明的顺序，不能移动计算块或图表。',{},409)
      }
      validatePresentationVisibility(args.visibility,{language:blockValue(block,doc).language,role:args.presentation.role})
      await validateBlockPresentation(doc,workspaceId,args.blockId,blockValue(block,doc).language,args.presentation)
      if(block.getAttribute('renderer')==='gw')await validateGwPresentationInput(doc,workspaceId,block.getAttribute('gw'),args.presentation)
      // The official Y document remains editable over WebSocket while validation awaits.
      // Recheck immediately before mutating, and resolve the current object and layout.
      idle(args.documentId);version(doc,document,args.expectedRevision)
      block=doc.blocks.get(args.blockId)
      check(block,'BLOCK_NOT_FOUND','当前笔记本找不到此单元格。',{},404)
      const notePosition=args.afterBlockId===undefined?null:planNotePosition(doc.layout.toArray().map(group=>({groupId:group.getAttribute('id'),blockIds:group.getAttribute('tabs')?.toArray().map(tab=>tab.getAttribute('id'))??[]})),args,check)
      doc.ydoc.transact(()=>{if(notePosition?.changed)updateOrder(doc.layout,notePosition.groupId,notePosition.targetIndex);applyPresentation(block,args.presentation);applyPresentationVisibility(block,args.visibility);setDirty(doc.ydoc)})
      const value={...await readPresentationEvidence(doc,workspaceId,readDoc(doc,document.title)),blockId:args.blockId,...(notePosition?{notePosition:{afterBlockId:args.afterBlockId,moved:notePosition.changed}}:{})}
      remember(doc,method,args,value);await persistor.persist(doc);return value
    }
    if (method === 'write' || method === 'rename') {
      const prior = cached(doc, method, args); if (prior) { await persistor.persist(doc); return prior }
      idle(args.documentId); const previous = version(doc, document, args.expectedRevision)
      if (method === 'rename') { setNativeTitle(doc,args.title);setDirty(doc.ydoc);await prisma().document.update({ where: { id: args.documentId }, data: { title: args.title } }); document.title = args.title }
      else {
        const id = args.blockId ?? randomUUID(); let existing = doc.blocks.get(id)
        check(!args.blockId || existing, 'BLOCK_NOT_FOUND', '代码块不存在', {}, 404)
        check(!existing || blockValue(existing, doc).language === args.language, 'BLOCK_TYPE_CONFLICT', '请保留已有块的语言类型', {}, 409)
        await validateBlockPresentation(doc,workspaceId,id,args.language,args.presentation??existing?.getAttribute('notebookPresentation'))
        if (args.dataSourceId && !platformSource(args.dataSourceId, await dataWorkspace(workspaceId, args.projectId))) check((await listDataSources(workspaceId)).some(s => s.data.id === args.dataSourceId), 'SOURCE_NOT_FOUND', '当前项目无此数据源')
        idle(args.documentId); version(doc, document, args.expectedRevision)
        existing = doc.blocks.get(id)
        doc.ydoc.transact(() => {
          setDirty(doc.ydoc)
          const block = existing ?? (args.language === 'python' ? makePythonBlock(id) : args.language === 'sql' ? makeSQLBlock(id, doc.blocks) : makeRichTextBlock(id))
          if (!existing) appendAfter(doc, id, block, args.afterBlockId)
          if (isPythonBlock(block)) {
            updateYText(getPythonAttributes(block).source, args.source)
            if (args.outputName !== undefined) block.setAttribute('notebookOutputName', args.outputName)
          }
          if (isSQLBlock(block)) {
            const attributes = getSQLAttributes(block, doc.blocks), mode = sqlMode(existing ? attributes : null, args)
            updateYText(attributes.source, args.source); block.setAttribute('isFileDataSource', mode.isFileDataSource); block.setAttribute('dataSourceId', mode.dataSourceId)
            if (args.outputName) block.setAttribute('dataframeName', { value: args.outputName, newValue: args.outputName, error: null })
          }
          if (isRichTextBlock(block)) { block.setAttribute('integrationMarkdown', args.source); const content = getRichTextAttributes(block).content; content.delete(0, content.length); const paragraph = new Y.XmlElement('paragraph'); const text = new Y.XmlText(); text.insert(0, args.source); paragraph.insert(0, [text]); content.insert(0, [paragraph]) }
          if (args.title !== undefined) block.setAttribute('title', args.title)
          applyPresentation(block,args.presentation,{created:!existing,language:args.language})
        })
        args = { ...args } // Do not mutate the request fingerprint.
        const value = { ...readDoc(doc, document.title), blockId: id }
        markStale(doc, previous.blocks, value.blocks)
        remember(doc, method, args, value); await persistor.persist(doc); return value
      }
      const value = readDoc(doc, document.title); remember(doc, method, args, value); await persistor.persist(doc); return value
    }
    if (method === 'run') {
      const runId = uuid(`${workspaceId}:run:${args.operationId}`), fingerprint = hash(JSON.stringify(args))
      const prior = await readRun(workspaceId, runId)
      if (prior) { check(prior.fingerprint === fingerprint, 'OPERATION_ID_REUSED', '运行操作 ID 已用于不同请求', {}, 409); return { ...summary(prior), duplicate: true } }
      const assertAdmission = () => {
        idle(args.documentId)
        check(!doc.ydoc.getArray('executionQueue').toArray().some(raw => ExecutionQueueBatch.fromYjs(raw).getCurrent()), 'EXECUTION_BUSY', '笔记本执行队列仍有任务，请等待当前任务结束。', {}, 409)
        const snapshot = version(doc, document, args.expectedRevision), block = args.blockId ? doc.blocks.get(args.blockId) : null
        if (args.blockId) check(block && (isPythonBlock(block) || isSQLBlock(block) || block.getAttribute('renderer') === 'gw'), 'BLOCK_NOT_RUNNABLE', '请选择 SQL、Python 或 GW 块')
        check(snapshot.blocks.some(b => ['python','sql','gw'].includes(b.language)), 'NO_RUNNABLE_BLOCKS', '笔记本没有可执行单元格')
        return {snapshot,block}
      }
      assertAdmission()
      const environment = await prisma().environment.findFirst({ where: { workspaceId } })
      const {snapshot} = assertAdmission()
      const run = { runId, projectId: args.projectId, workspaceId, documentId: args.documentId, blockId: args.blockId ?? null, operationId: args.operationId, fingerprint, bootId, sourceRevision: snapshot.revision, sources: snapshot.blocks.map(({ id, language, source, dataSourceId, dataframeName, isFileDataSource, outputName }) => ({ blockId:id, language, source, dataSourceId, dataframeName, isFileDataSource, ...(outputName ? { outputName } : {}) })), status: 'queued', admission:'preparing', executionAccepted:null, createdAt: now(), frames: [], outputs: [], outputRefs: [] }
      let batch, queueBefore, enqueueStarted = false
      try {
        await putRun(run) // Persist the intent before anything can execute.
        // WebSocket edits are not locked by getYDocForUpdate. No await is allowed
        // between these final live checks, enqueue and handler registration.
        const {block} = assertAdmission(), raw = doc.ydoc.getArray('executionQueue')
        queueBefore = new Set(raw.toArray())
        const queue = ExecutionQueue.fromYjs(doc.ydoc)
        if (args.blockId) {
          const metadata = isPythonBlock(block) ? { _tag:'python', isSuggestion:false } : isSQLBlock(block) ? { _tag:'sql', isSuggestion:false, selectedCode:null } : { _tag:'visualization-v2' }
          const enqueue = args.scope === 'onwards' ? queue.enqueueBlockOnwards.bind(queue) : queue.enqueueBlock.bind(queue)
          enqueueStarted = true
          enqueue(args.blockId, localUserId, environment?.startedAt?.toISOString() ?? null, metadata)
          batch = ExecutionQueueBatch.fromYjs(raw.get(raw.length-1))
        } else { enqueueStarted = true; batch = queue.enqueueRunAll(doc.layout, doc.blocks, { _tag:'user', userId:localUserId }) }
        run.admission = 'accepted'; run.executionAccepted = true
        track(doc, persistor, batch, run)
      } catch (error) {
        const added = queueBefore && doc.ydoc.getArray('executionQueue').toArray().filter(raw => !queueBefore.has(raw))
        if (run.executionAccepted || added?.length) {
          // An enqueue observer can throw after Yjs has committed. Never label
          // that operation unsubmitted or enqueue it again on retry.
          run.admission = 'accepted'; run.executionAccepted = true
          if (!active.has(runId)) {
            for (const raw of added ?? []) { try { ExecutionQueueBatch.fromYjs(raw).abort() } catch { /* An observer may also throw while requesting abort; the accepted receipt must still survive. */ } }
            run.status = 'interrupted'; run.finishedAt = now(); run.errorCode = 'RUN_ADMISSION_INTERRUPTED'
            run.error = '任务已进入队列，但初始化未完成；请检查此运行及取消状态，不要重发相同任务。'
          }
        } else if (enqueueStarted) {
          run.admission = 'uncertain'; run.executionAccepted = null; run.status = 'interrupted'; run.finishedAt = now()
          run.errorCode = 'RUN_ADMISSION_UNCONFIRMED'; run.error = '提交期间发生异常，无法确认是否已受理；请检查此运行及笔记本状态，不要自动重新提交。'
        } else {
          run.admission = 'rejected'; run.executionAccepted = false; run.status = 'failed'; run.finishedAt = now()
          run.errorCode = /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code??'') ? error.code : 'RUN_SUBMISSION_FAILED'
          run.error = ['VERSION_CONFLICT','EXECUTION_BUSY','BLOCK_NOT_RUNNABLE','NO_RUNNABLE_BLOCKS'].includes(run.errorCode) ? error.message : '执行提交失败，任务未进入队列。'
        }
        try { await putRun(run) } catch { /* pendingRunWrites preserves this fact for state and exact retries. */ }
        if (run.executionAccepted === false) { error.details={...(error.details??{}),runId,status:run.status,executionAccepted:false}; throw error }
        return summary(run)
      }
      try { await persistor.persist(doc); await putRun(run) }
      catch {
        run.submissionWarning = {code:'RUN_ACCEPTED_PERSISTENCE_PENDING',message:'任务已进入执行队列，持久化暂未完成；读取此 runId 跟踪结果，不要重复提交。'}
        try { await putRun(run) } catch { /* The active run and pending receipt remain authoritative in this process. */ }
      }
      return summary(run)
    }
    check(false, 'UNKNOWN_METHOD', '此方法不属于 Briefer 执行接口', {}, 404)
  }))
}

const nativeBridge = createNativeBridge({project,withDoc,serial,version,readDoc,cached,remember,localUserId,track,putRun,bootId,idle,markStale,validateNativePresentations,readPresentationEvidence})
const trashBridge = createTrashBridge({project,withDoc,serial,version,readDoc,cached,remember,idle})
export function localAnalysisRouter(socketServer) {
  const router = Router()
  router.use((req,res,next) => {
    const key = process.env['BRIEFER_INTEGRATION_KEY'], received = req.headers.authorization?.replace(/^Bearer /, '')
    if (!key || req.headers.origin || !received || Buffer.byteLength(received) !== Buffer.byteLength(key) || !timingSafeEqual(Buffer.from(received), Buffer.from(key))) { res.status(401).json({ ok:false,error:{code:'UNAUTHORIZED',message:'Service authentication required'} }); return }
    res.setHeader('Cache-Control','no-store')
    next()
  })
  router.use('/native',nativeBridge.resources(socketServer))
  router.post('/', async (req, res) => {
    try { res.json({ ok:true, value:await invoke(socketServer, req.body.method, req.body.args || {}) }) }
    catch (error) { res.status(error.status || 500).json(failure(error)) }
  })
  return router
}
