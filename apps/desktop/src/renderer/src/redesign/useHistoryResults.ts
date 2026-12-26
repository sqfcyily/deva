import { useLayoutEffect, useMemo, useState } from 'react'
import type { ChatSearchBatch, ChatSearchHit } from '../../../shared/chat-protocol'
import { matchesOf, searchPattern } from '../../../shared/chat-search'
import { useChatStream, type SessionMeta } from '../store/chat'
import { displaySearchTexts } from './history-search-display'
import type { SearchFilters } from './useHistorySearch'

export interface ResultPosition {
  top: number
  pages: number
  expanded: Set<string>
}

/** 只在查找条打开时订阅流。不同位置分别计数，输入框草稿不在 messages 中。 */
export function useCurrentHits(sessionId: string, query: string): ChatSearchHit[] {
  const { messages, streaming } = useChatStream()
  return useMemo(() => {
    const pattern = searchPattern(query)
    if (!pattern) return []
    const session = { id: sessionId, title: '' }
    return displaySearchTexts(messages, streaming).flatMap((item) => [...matchesOf(session, item, pattern, true)])
  }, [messages, streaming, query, sessionId])
}

const EMPTY: ChatSearchBatch = { requestId: '', status: 'done', hits: [], incomplete: 0 }

/** 改词、改范围或关闭时取消旧请求。重开从磁盘重新查，不复用可能已经过时的摘要。 */
export function useHistoryResults(
  query: string,
  sessions: SessionMeta[],
  filters: SearchFilters,
  includeArchived: boolean,
  position: ResultPosition
) {
  const [result, setResult] = useState(EMPTY)
  const sessionIds = useMemo(() => sessions
    .filter((s) => !s.parentId && !s.id.startsWith('task-') && (!s.archived || includeArchived))
    .filter((s) => !filters.personaIds.length || filters.personaIds.includes(s.personaId ?? ''))
    .filter((s) => !filters.focusRoots.length || filters.focusRoots.includes(s.focusRoot ?? ''))
    .map((s) => s.id), [sessions, filters, includeArchived])

  useLayoutEffect(() => {
    if (!query) {
      setResult(EMPTY)
      return
    }
    const requestId = crypto.randomUUID()
    setResult({ ...EMPTY, requestId, status: 'searching' })
    let active = true
    let stop: (() => void) | undefined
    let page = 1
    const timer = window.setTimeout(() => {
      stop = window.deva.chat.search({ requestId, query, sessionIds, includeArchived }, (batch) => {
        if (!active || batch.requestId !== requestId) return
        const resume = batch.status === 'more' && page < position.pages
        if (batch.status === 'more') page++
        setResult((previous) => ({
          ...batch, hits: previous.hits.concat(batch.hits), status: resume ? 'searching' : batch.status
        }))
        if (resume) window.deva.chat.moreSearch(requestId)
      })
    }, 250)
    return () => {
      active = false
      window.clearTimeout(timer)
      stop?.()
    }
  }, [query, includeArchived, sessionIds, position])

  const more = (): void => {
    if (result.status !== 'more') return
    position.pages++
    setResult({ ...result, status: 'searching' })
    window.deva.chat.moreSearch(result.requestId)
  }
  return { ...result, more }
}
