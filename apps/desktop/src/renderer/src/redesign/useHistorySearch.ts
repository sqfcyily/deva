import { useEffect, useRef, useState } from 'react'
import type { ChatSearchHit } from '../../../shared/chat-protocol'
import { useToast } from '../components/ToastProvider'
import { useI18n } from '../i18n/i18n'
import { IS_MAC, useStableCallback } from './shell-common'

export type SearchScope = 'all' | 'current'
export type SearchFilters = { personaIds: string[]; focusRoots: string[] }
export type SearchTarget = { hit: ChatSearchHit; query: string; nonce: number }

interface SearchOptions {
  currentSessionId: string
  canFind: boolean
  blocked: boolean
  openThread: (id: string) => void
  railFilters: () => SearchFilters
}

export function useHistorySearch({ currentSessionId, canFind, blocked, openThread, railFilters }: SearchOptions) {
  const { t } = useI18n()
  const toast = useToast()
  const [scope, setScope] = useState<SearchScope | null>(null)
  const [seed, setSeed] = useState<{ query: string; filters: SearchFilters }>()
  const [target, setTarget] = useState<SearchTarget | null>(null)
  const serial = useRef(0)
  const lastRail = useRef('')

  const openFromRail = (filters: SearchFilters, query: string): void => {
    lastRail.current = JSON.stringify(filters)
    setSeed({ query, filters })
    setScope('all')
  }

  const onKey = useStableCallback((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || blocked) return
    if (event.key === 'Escape' && scope) {
      setScope(null)
      return
    }
    if (event.altKey || event.shiftKey || !(IS_MAC ? event.metaKey : event.ctrlKey)) return
    if (event.code !== 'KeyK' && event.code !== 'KeyF') return
    const el = event.target instanceof HTMLElement ? event.target : null
    if (document.querySelector('[role="dialog"]:not(.cf-history-search), [role="alertdialog"], .cf-rewind, .cf-selbar')) return
    if (el?.closest('.xterm, .monaco-editor, .cm-editor')) return
    // 普通编辑器保留快捷键。聊天输入框默认聚焦，不能因此让查找失效。
    if (el?.closest('input, textarea, [contenteditable="true"]') && !el.closest('.cf-composer, .cf-history-search')) return
    if (event.code === 'KeyF' && !canFind) return
    event.preventDefault()
    if (event.code === 'KeyK') {
      // 侧栏条件未变化时沿用在搜索面板里单独调整过的范围。
      const filters = railFilters()
      if (lastRail.current !== JSON.stringify(filters)) openFromRail(filters, '')
      else setScope('all')
    } else setScope('current')
  })
  useEffect(() => {
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onKey])

  useEffect(() => {
    if (target && target.hit.sessionId !== currentSessionId) setTarget(null)
    if (blocked || (scope === 'current' && !canFind)) setScope(null)
  }, [currentSessionId, target, scope, blocked, canFind])

  const onResolved = useStableCallback((nonce: number, found: boolean): void => {
    if (target?.nonce !== nonce) return
    setTarget(null)
    if (!found) toast.show({ variant: 'warning', message: t('cf.historySearchStale') })
  })
  const onSelect = (hit: ChatSearchHit, query: string): void => {
    setTarget(hit.role === 'title' ? null : { hit, query, nonce: ++serial.current })
    if (hit.sessionId !== currentSessionId || !canFind) openThread(hit.sessionId)
  }
  return {
    openFromRail, target, onResolved,
    panel: { scope, setScope, seed, currentSessionId, canFind, onSelect }
  }
}
