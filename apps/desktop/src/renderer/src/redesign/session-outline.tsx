/**
 * 对话搜索与会话纲要（渲染层）：列表搜索框的全文搜索、行菜单与 /outline 的「整理纲要」「查看纲要」。
 * 搜索与整理都在主进程（见 main/services/session-search.ts、session-outline.ts），这里只发请求、出提示。
 */
import { useCallback, useEffect, useState } from 'react'
import type { SessionOutline, SessionSearchHit } from '../../../preload'
import { useDialog } from '../components/DialogProvider'
import { useToast } from '../components/ToastProvider'
import { useI18n } from '../i18n/i18n'
import { clipName, fill } from './shell-common'
import './session-outline.css'

/** 停止输入多久后才搜（毫秒）：边打字边搜会把每个中间状态都扫一遍全部对话。 */
const SEARCH_DELAY = 150

/**
 * 搜索词对应的命中（会话 id → 命中）。query 为空或 enabled 为假时返回空表。
 * 结果只对当时的词有效：词变了先清空，免得旧结果按新词排序。
 */
export function useSessionSearch(query: string, enabled: boolean): Record<string, SessionSearchHit> {
  const [hits, setHits] = useState<{ query: string; results: Record<string, SessionSearchHit> }>({
    query: '',
    results: {}
  })
  useEffect(() => {
    if (!enabled || !query) return
    let alive = true
    const timer = window.setTimeout(() => {
      window.deva.chat
        .searchSessions(query)
        .then((r) => alive && setHits({ query, results: r.results }))
        .catch(() => alive && setHits({ query, results: {} }))
    }, SEARCH_DELAY)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query, enabled])
  return enabled && hits.query === query ? hits.results : NO_HITS
}

const NO_HITS: Record<string, SessionSearchHit> = {}

/** 对话行下方的命中片段：「纲要 / 内容 / 工具」标签 + 命中处原文。 */
export function SearchHitLine({ hit }: { hit: SessionSearchHit }): React.JSX.Element {
  const { t } = useI18n()
  const label =
    hit.source === 'tool' ? t('cf.matchTool') : hit.source === 'content' ? t('cf.matchContent') : t('cf.matchOutline')
  return (
    <div className="cf-thread__owner cf-thread__hit" title={hit.snippet}>
      <span className={`cf-thread__hittag${hit.source === 'outline' || hit.source === 'title' ? ' is-outline' : ''}`}>
        {label}
      </span>
      {hit.snippet}
    </div>
  )
}

function OutlineBody({ outline }: { outline: SessionOutline }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="cf-outline">
      {outline.headline && <div className="cf-outline__headline">{outline.headline}</div>}
      {outline.summary && <p className="cf-outline__summary">{outline.summary}</p>}
      {outline.highlights.length > 0 && (
        <ul className="cf-outline__list">
          {outline.highlights.map((h, i) => (
            <li key={i}>{h}</li>
          ))}
        </ul>
      )}
      {outline.keywords.length > 0 && (
        <div className="cf-outline__keywords">
          {outline.keywords.map((k, i) => (
            <span key={i} className="cf-outline__keyword">
              {k}
            </span>
          ))}
        </div>
      )}
      {outline.source === 'extractive' && <div className="cf-outline__note">{t('cf.outlineExtractive')}</div>}
    </div>
  )
}

/** 「整理纲要」「查看纲要」两个动作（行菜单与 /outline 共用）。rename：采用纲要标题时改对话名。 */
export function useOutlineActions(rename: (id: string, title: string) => void): {
  organize: (id: string, title: string) => Promise<boolean>
  view: (id: string, title: string) => void
} {
  const { t } = useI18n()
  const toast = useToast()
  const dialog = useDialog()

  const show = useCallback(
    async (id: string, title: string, outline: SessionOutline): Promise<void> => {
      const name = clipName(title || t('chat.untitled'))
      const canRename = !!outline.headline && outline.headline !== title
      const ok = await dialog.confirm({
        title: fill(t('cf.outlineTitle'), { name }),
        message: <OutlineBody outline={outline} />,
        confirmText: canRename ? t('cf.outlineUseTitle') : t('cf.outlineRedo'),
        cancelText: t('common.close')
      })
      if (!ok) return
      if (canRename) rename(id, outline.headline)
      else void organizeRef.current(id, title)
    },
    [dialog, rename, t]
  )

  const organize = useCallback(
    async (id: string, title: string): Promise<boolean> => {
      const name = clipName(title || t('chat.untitled'))
      toast.show({ message: fill(t('cf.outlineWorking'), { name }) })
      try {
        const r = await window.deva.chat.organizeSession({ sessionId: id, force: true })
        if (!r.ok) {
          toast.show({ variant: 'warning', message: t(r.code === 'busy' ? 'cf.outlineBusy' : 'cf.outlineMissing') })
          return false
        }
        const outline = r.outline
        toast.show({
          variant: 'success',
          message: fill(t('cf.outlineReady'), { name: clipName(outline.headline || name) }),
          action: { label: t('cf.viewOutline'), onClick: () => void show(id, title, outline) },
          duration: 6000
        })
        return true
      } catch (e) {
        toast.show({ variant: 'error', message: e instanceof Error ? e.message : String(e) })
        return false
      }
    },
    [show, t, toast]
  )
  // show 里的「重新整理」要调 organize，两者互相引用：经 ref 断开。
  const organizeRef = useLatest(organize)

  const view = useCallback(
    (id: string, title: string): void => {
      void (async () => {
        const outline = await window.deva.chat.getOutline(id).catch(() => null)
        if (outline) await show(id, title, outline)
        else
          toast.show({
            message: t('cf.outlineEmpty'),
            action: { label: t('cf.organizeOutline'), onClick: () => void organize(id, title) }
          })
      })()
    },
    [organize, show, t, toast]
  )

  return { organize, view }
}

function useLatest<T>(value: T): { current: T } {
  const [ref] = useState(() => ({ current: value }))
  ref.current = value
  return ref
}
