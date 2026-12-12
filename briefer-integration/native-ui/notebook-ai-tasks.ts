import { useEffect, useMemo } from 'react'
import * as Y from 'yjs'
import {
  AITasks,
  closePythonEditWithAIPrompt,
  closeSQLEditWithAIPrompt,
  getBlocks,
  getDataframes,
  getPythonBlockEditWithAIPrompt,
  getPythonBlockResult,
  getPythonSource,
  getSQLAttributes,
  getSQLBlockEditWithAIPrompt,
  getSQLSource,
  updatePythonAISuggestions,
  updateSQLAISuggestions,
} from '@briefer/editor'
import { runtime } from './runtime'

const DIALECT_MAP: Record<string, string> = {
  psql: 'postgresql',
  redshift: 'redshift',
  trino: 'trino',
  bigquery: 'bigquery',
  athena: 'awsathena',
  oracle: 'oracle',
  mysql: 'mysql',
  sqlserver: 'mssql',
  snowflake: 'snowflake',
  databrickssql: 'databricks',
}

function resolveSqlTarget(block: any, blocks: Y.Map<any>) {
  const attrs = getSQLAttributes(block, blocks)
  if (attrs.isFileDataSource) {
    return { dialect: 'DuckDB', dataSourceName: '本地文件 (DuckDB)' }
  }
  const dsId = attrs.dataSourceId
  const sources = runtime.context?.dataSources ?? []
  const match = sources.find(
    (entry: any) => entry?.config?.data?.id === dsId || entry?.id === dsId
  )
  const rawType = match?.config?.type ?? match?.type ?? ''
  return {
    dialect: DIALECT_MAP[rawType] ?? (rawType || 'SQL'),
    dataSourceName: match?.config?.data?.name ?? match?.name ?? '',
  }
}

function extractSqlError(block: any) {
  const result = block.getAttribute('result')
  if (!result) return null
  if (result.type === 'syntax-error') return { message: result.message }
  if (result.type === 'python-error') {
    return { ename: result.ename, evalue: result.evalue, traceback: result.traceback }
  }
  if (typeof result.message === 'string' && result.message.trim()) {
    return { message: result.message }
  }
  return null
}

function buildEditPayload(yDoc: Y.Doc, documentId: string, blockId: string, tag: string) {
  const blocks = getBlocks(yDoc)
  const block: any = blocks.get(blockId)
  if (!block) throw new Error('找不到目标单元格，可能已被删除')

  if (tag === 'edit-sql' || tag === 'fix-sql') {
    const source = getSQLSource(block).toString()
    const { dialect, dataSourceName } = resolveSqlTarget(block, blocks)
    if (tag === 'edit-sql') {
      const instructions = getSQLBlockEditWithAIPrompt(block).toString().trim()
      if (!instructions) throw new Error('请输入要修改的需求说明')
      return { block, kind: 'edit-sql', documentId, blockId, source, instructions, dialect, dataSourceName }
    }
    const error = extractSqlError(block)
    if (!error) throw new Error('当前 SQL 单元格没有可修复的错误信息')
    return { block, kind: 'fix-sql', documentId, blockId, source, error, dialect, dataSourceName }
  }

  const source = getPythonSource(block).toString()
  const dataframes = Array.from(getDataframes(yDoc).values()).map((df: any) => ({
    name: df.name,
    columns: Array.isArray(df.columns) ? df.columns : [],
  }))

  if (tag === 'edit-python') {
    const instructions = getPythonBlockEditWithAIPrompt(block).toString().trim()
    if (!instructions) throw new Error('请输入要修改的需求说明')
    return { block, kind: 'edit-python', documentId, blockId, source, instructions, dataframes }
  }

  const pyError: any = getPythonBlockResult(block).find((r: any) => r?.type === 'error')
  if (!pyError) throw new Error('当前 Python 单元格没有可修复的错误信息')
  return {
    block,
    kind: 'fix-python',
    documentId,
    blockId,
    source,
    dataframes,
    error: {
      ename: pyError.ename,
      evalue: pyError.evalue,
      traceback: Array.isArray(pyError.traceback) ? pyError.traceback.slice(0, 6) : [],
    },
  }
}

export function useNotebookAITasks(yDoc: Y.Doc, documentId: string): AITasks {
  const localDoc = useMemo(() => new Y.Doc(), [yDoc])
  const aiTasks = useMemo(() => AITasks.fromYjs(localDoc), [localDoc])

  useEffect(() => {
    let disposed = false
    let pumping = false
    let activeAbort: AbortController | null = null
    let lastHandledKey = ''
    let lastHandledAt = 0

    const applySuggestion = (block: any, kind: string, text: string) => {
      if (kind.endsWith('-sql')) updateSQLAISuggestions(block, text)
      else updatePythonAISuggestions(block, text)
    }

    const executeTask = async (task: any) => {
      const tag = task.getMetadata()._tag
      const blockId = task.getBlockId()
      if (tag === 'noop') {
        task.setCompleted('success')
        return
      }

      // EditWithAIForm's Enter handler and form onSubmit can enqueue twice in one event turn.
      const dedupeKey = `${blockId}:${tag}`
      const now = Date.now()
      if (dedupeKey === lastHandledKey && now - lastHandledAt < 400) {
        task.setCompleted('success')
        return
      }
      lastHandledKey = dedupeKey
      lastHandledAt = now

      const controller = new AbortController()
      activeAbort = controller
      let aborted = task.getStatus()._tag === 'aborting'
      if (aborted) controller.abort()

      const stopObserving = task.observeStatus((status: any) => {
        if (status._tag === 'aborting') {
          aborted = true
          controller.abort()
        }
      })
      const pingTimer = setInterval(() => {
        task.ping()
      }, 2000)

      let lastFlushAt = 0
      let pendingTimer: any = null
      let pendingSuggestion = ''

      try {
        const { block, ...payload } = buildEditPayload(yDoc, documentId, blockId, tag)

        const flushSuggestion = (text: string) => {
          if (aborted || disposed) return
          applySuggestion(block, tag, text)
          lastFlushAt = Date.now()
        }

        const scheduleSuggestion = (text: string) => {
          pendingSuggestion = text
          const elapsed = Date.now() - lastFlushAt
          if (elapsed >= 45) {
            if (pendingTimer) {
              clearTimeout(pendingTimer)
              pendingTimer = null
            }
            flushSuggestion(text)
          } else if (!pendingTimer) {
            pendingTimer = setTimeout(() => {
              pendingTimer = null
              flushSuggestion(pendingSuggestion)
            }, 45 - elapsed)
          }
        }

        const response = await fetch('/api/briefer/v1/ai/edit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify(payload),
        })

        if (!response.ok) {
          const errBody = await response.json().catch(() => null)
          throw new Error(errBody?.error?.message || `AI 请求失败 (HTTP ${response.status})`)
        }
        if (!response.body) throw new Error('AI 响应流不可用')

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let finalSuggestion = ''

        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let nl: number
            while ((nl = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, nl).trim()
              buffer = buffer.slice(nl + 1)
              if (!line) continue
              const event = JSON.parse(line)
              if (event.type === 'suggestion' && typeof event.text === 'string') {
                finalSuggestion = event.text
                scheduleSuggestion(event.text)
              } else if (event.type === 'done' && typeof event.text === 'string') {
                finalSuggestion = event.text
              } else if (event.type === 'error') {
                throw new Error(event.message || 'AI 生成失败')
              }
            }
          }
          buffer += decoder.decode()
          for (const line of buffer.split('\n')) {
            const trimmed = line.trim()
            if (!trimmed) continue
            const event = JSON.parse(trimmed)
            if (event.type === 'suggestion' && typeof event.text === 'string') finalSuggestion = event.text
            else if (event.type === 'done' && typeof event.text === 'string') finalSuggestion = event.text
            else if (event.type === 'error') throw new Error(event.message || 'AI 生成失败')
          }
        } finally {
          await reader.cancel().catch(() => {})
        }

        if (pendingTimer) {
          clearTimeout(pendingTimer)
          pendingTimer = null
        }

        if (aborted || controller.signal.aborted || disposed) {
          task.setCompleted('aborted')
          return
        }

        if (finalSuggestion) flushSuggestion(finalSuggestion)
        lastHandledAt = Date.now()
        if (tag === 'edit-sql') closeSQLEditWithAIPrompt(block, true)
        else if (tag === 'edit-python') closePythonEditWithAIPrompt(block, true)
        task.setCompleted('success')
      } catch (error: any) {
        if (pendingTimer) {
          clearTimeout(pendingTimer)
          pendingTimer = null
        }
        if (aborted || controller.signal.aborted || error?.name === 'AbortError' || disposed) {
          task.setCompleted('aborted')
        } else {
          task.setCompleted('error')
          runtime.fail(error)
        }
      } finally {
        lastHandledAt = Date.now()
        clearInterval(pingTimer)
        stopObserving()
        if (activeAbort === controller) activeAbort = null
      }
    }

    const pump = async () => {
      if (pumping || disposed) return
      pumping = true
      try {
        for (;;) {
          if (disposed) break
          const next = aiTasks.next()
          if (!next) break
          await executeTask(next)
          // Drain completed entries so getBlockTasks() sees idle state immediately.
          const trailing = aiTasks.next()
          if (trailing) {
            await executeTask(trailing)
          }
        }
      } finally {
        pumping = false
      }
    }

    const unsubscribe = aiTasks.observe(() => {
      void pump()
    })

    return () => {
      disposed = true
      unsubscribe()
      activeAbort?.abort()
      localDoc.destroy()
    }
  }, [aiTasks, localDoc, yDoc, documentId])

  return aiTasks
}
