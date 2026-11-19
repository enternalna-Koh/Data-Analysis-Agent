import { Router } from 'express'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { getDocument, listDataSources, prisma } from '@briefer/database'
import {
  appendBlock, makePythonBlock, makeSQLBlock, isPythonBlock, isSQLBlock,
  getPythonAttributes, getSQLAttributes, updateYText, ExecutionQueue,
} from '@briefer/editor'
import type { IOServer } from '../../../../../websocket/index.js'
import { getParam } from '../../../../../utils/express.js'
import { getDocId, getYDocForUpdate, WSSharedDocV2 } from '../../../../../yjs/v2/index.js'
import { DocumentPersistor } from '../../../../../yjs/v2/persistors.js'

/** Draft notebook operations for authenticated editors, shared with the live Yjs editor. */
export default function analysisRouter(socketServer: IOServer) {
  const router = Router({ mergeParams: true })
  router.use(async (req, res, next) => {
    try {
      const doc = await getDocument(getParam(req, 'documentId'))
      if (!doc || doc.deletedAt || doc.version < 2) { res.sendStatus(404); return }
      next()
    } catch { res.sendStatus(503) }
  })
  const withDoc = <T>(workspaceId: string, documentId: string, callback: (doc: WSSharedDocV2) => T) => {
    const id = getDocId(documentId, null)
    return getYDocForUpdate(id, socketServer, documentId, workspaceId, callback, new DocumentPersistor(id, documentId))
  }
  router.get('/', async (req, res) => {
    try {
      const result = await withDoc(getParam(req, 'workspaceId'), getParam(req, 'documentId'), doc => {
        const queue = ExecutionQueue.fromYjs(doc.ydoc)
        return {
          documentId: getParam(req, 'documentId'),
          title: doc.getTitleFromDoc(),
          blocks: [...doc.blocks.entries()].map(([id, block]) => {
            const status = queue.getBlockExecutions(id).map(execution => execution.item.getStatus())
            if (isPythonBlock(block)) {
              const attrs = getPythonAttributes(block)
              return { id, language: 'python', title: attrs.title, source: attrs.source.toString(), status, result: attrs.result, lastQueryTime: attrs.lastQueryTime }
            }
            if (isSQLBlock(block)) {
              const attrs = getSQLAttributes(block, doc.blocks)
              return { id, language: 'sql', title: attrs.title, source: attrs.source.toString(), status, result: attrs.result, lastQueryTime: attrs.lastQueryTime, dataSourceId: attrs.dataSourceId, dataframeName: attrs.dataframeName.value }
            }
            return { id, type: block.getAttribute('type'), title: block.getAttribute('title') }
          }),
          dataframes: [...doc.dataframes.values()],
        }
      })
      res.json(result)
    } catch { res.sendStatus(503) }
  })
  const blockSchema = z.object({
    blockId: z.string().uuid().optional(), language: z.enum(['python', 'sql']), source: z.string().max(100000),
    title: z.string().max(200).optional(), dataSourceId: z.string().uuid().optional(), isFileDataSource: z.boolean().optional(),
  })
  router.post('/blocks', async (req, res) => {
    const input = blockSchema.safeParse(req.body)
    if (!input.success) { res.sendStatus(400); return }
    const workspaceId = getParam(req, 'workspaceId'), documentId = getParam(req, 'documentId')
    try {
      const data = input.data
      if (data.dataSourceId && !(await listDataSources(workspaceId)).some(source => source.data.id === data.dataSourceId)) { res.sendStatus(403); return }
      const result = await withDoc(workspaceId, documentId, doc => {
        const id = data.blockId ?? randomUUID()
        const existing = doc.blocks.get(id)
        if (data.blockId && !existing) return { status: 404 }
        if (existing && ((data.language === 'python' && !isPythonBlock(existing)) || (data.language === 'sql' && !isSQLBlock(existing)))) return { status: 409 }
        const queue = ExecutionQueue.fromYjs(doc.ydoc)
        if (queue.getBlockExecutions(id).some(execution => execution.item.getStatus()._tag !== 'completed')) return { status: 409 }
        doc.ydoc.transact(() => {
          const block = existing ?? (data.language === 'python' ? makePythonBlock(id) : makeSQLBlock(id, doc.blocks))
          if (!existing) appendBlock(id, block, doc.blocks, doc.layout)
          if (isPythonBlock(block)) updateYText(getPythonAttributes(block).source, data.source)
          if (isSQLBlock(block)) {
            updateYText(getSQLAttributes(block, doc.blocks).source, data.source)
            if (data.dataSourceId !== undefined) block.setAttribute('dataSourceId', data.dataSourceId)
            if (data.isFileDataSource !== undefined) block.setAttribute('isFileDataSource', data.isFileDataSource)
          }
          if (data.title !== undefined) block.setAttribute('title', data.title)
        })
        return { status: existing ? 200 : 201, blockId: id, documentId, language: data.language }
      })
      res.status(result.status).json(result)
    } catch { res.sendStatus(503) }
  })
  router.post('/run', async (req, res) => {
    const input = z.object({ blockId: z.string().uuid() }).safeParse(req.body)
    if (!input.success) { res.sendStatus(400); return }
    const workspaceId = getParam(req, 'workspaceId'), documentId = getParam(req, 'documentId')
    try {
      const environment = await prisma().environment.findFirst({ where: { workspaceId } })
      const sources = await listDataSources(workspaceId)
      const result = await withDoc(workspaceId, documentId, doc => {
        const block = doc.blocks.get(input.data.blockId)
        if (!block) return { status: 404 }
        const queue = ExecutionQueue.fromYjs(doc.ydoc)
        if (queue.getBlockExecutions(input.data.blockId).some(execution => execution.item.getStatus()._tag !== 'completed')) return { status: 409 }
        if (isPythonBlock(block)) queue.enqueueBlock(input.data.blockId, req.session.user.id, environment?.startedAt?.toISOString() ?? null, { _tag: 'python', isSuggestion: false })
        else if (isSQLBlock(block)) {
          const attrs = getSQLAttributes(block, doc.blocks)
          if (!attrs.isFileDataSource && !sources.some(source => source.data.id === attrs.dataSourceId)) return { status: 403 }
          queue.enqueueBlock(input.data.blockId, req.session.user.id, environment?.startedAt?.toISOString() ?? null, { _tag: 'sql', isSuggestion: false, selectedCode: null })
        } else return { status: 400 }
        return { status: 202, blockId: input.data.blockId, documentId, queued: true }
      })
      res.status(result.status).json(result)
    } catch { res.sendStatus(503) }
  })
  return router
}
