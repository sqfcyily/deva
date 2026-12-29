/**
 * 上下文事件：上下文窗口何时、为何变化（「上下文事件」卡）。
 *
 * 照 dsh-context 的 `client/components/events.tsx` + `styles/events.css` 版式重写（2026-12-15）：
 *   · 标题行右侧筛选 chips：`全部 N` · `注入 N` · `压缩 N` · `清空 N`（DSH 的「剪枝」「切换模型」我们不做）；
 *   · 每行：类型图标（注入 `+` / 压缩 `⚙` / 清空 `⌫`）· 类型标签（小色块：注入绿、压缩红、清空紫）·
 *     文字（如「后台通知 · …」）· 右侧 `第N轮` + `±token` · 时间 `HH:MM:SS`；
 *   · 行间细条纹底色 + hover 高亮。
 *
 * 派生自 bowenliang123/dsh-context（Apache-2.0），已修改：
 *   · 数据源换成 Deva 的 `messages` + `contextUsage.compactLog`（见 session-activity.ts 的 collectEvents）；
 *     DSH 读的是宿主的事件流，那里每条事件都带 turn / step / tokens / time；
 *   · **只有压缩有真实时间**（compactLog 的 at）。清空与注入在 Deva 里没有任何时间戳，
 *     时间列显示 —，脚注如实说明；
 *   · 注入的 token 用 `estimateTextTokens` 估（界面上标 ≈），压缩的 token 是 `before − after` 的净减量；
 *   · 「剪枝」Deva 不做（没有 prune），「切换模型」没有历史记录 —— 这两类都不列，脚注写明。
 */

import { useMemo, useState, type ReactElement } from 'react'
import type { ContextUsage } from '../../../preload'
import { collectEvents, type ContextEventRow, type EventKind } from './session-activity'
import { fmt } from './vendor/format'
import { NoteFold } from './NoteFold'
import type { ChatMessage } from '../store/chat'

interface Props {
  usage: ContextUsage | null
  messages: ChatMessage[]
  /** 注入类合计（collectEvents 一条注入都拼不出来时的后备计数，取 summary.injects）。 */
  injectFallback: number
}

/** 筛选键（DSH 的 EVENT_FILTERS，去掉我们没有的 prune / model）。 */
type Filter = 'all' | EventKind

const FILTERS: Filter[] = ['all', 'inject', 'compaction', 'clear']

const FILTER_LABEL: Record<Filter, string> = {
  all: '全部',
  inject: '注入',
  compaction: '压缩',
  clear: '清空'
}

const KIND_LABEL: Record<EventKind, string> = { inject: '注入', compaction: '压缩', clear: '清空' }

const KIND_ICON: Record<EventKind, string> = { inject: '+', compaction: '⚙', clear: '⌫' }

/** 默认列多少条事件（超出靠「显示全部」展开）。长会话注入消息几十上百条，全渲染会拖慢打开面板。 */
const EVT_DEFAULT = 80

/** 毫秒时间戳 → 「19:44:34」；没有时间给「—」。 */
function clock(at: number | undefined): string {
  if (at === undefined) return '—'
  return new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function ContextEvents({ usage, messages, injectFallback }: Props): ReactElement {
  const [filter, setFilter] = useState<Filter>('all')

  const events = useMemo(() => collectEvents(messages, usage), [messages, usage])

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: events.length, inject: 0, compaction: 0, clear: 0 }
    for (const e of events) c[e.kind]++
    // 一条注入都拼不出来（消息里没有注入块）时，注入仍按 summary 的计数显示，
    // 免得「明明有几十条后台通知，卡片却写注入 0」。
    if (c.inject === 0 && injectFallback > 0) c.inject = injectFallback
    return c
  }, [events, injectFallback])

  const failedCompactions = useMemo(
    () => events.filter((e) => e.kind === 'compaction' && e.error !== undefined).length,
    [events]
  )

  // 「显示全部」（2026-12-16）：默认只列前 EVT_DEFAULT 条；切筛选时收回去（换了类型再保持展开态会看花眼）。
  const [allEvents, setAllEvents] = useState(false)

  const keptRows = useMemo(() => {
    const kept = filter === 'all' ? events : events.filter((e) => e.kind === filter)
    // 最近的在上：events 本身是发生顺序，整体反转即可（压缩与注入在时间轴上本就交替出现）。
    return kept.slice().reverse()
  }, [events, filter])
  const shown = allEvents ? keptRows : keptRows.slice(0, EVT_DEFAULT)

  const row = (e: ContextEventRow): ReactElement => {
    const net = e.tokens
    return (
      <div key={e.key} className={`cv-evt-row cv-evt-row--${e.kind}${e.error !== undefined ? ' is-error' : ''}`}>
        <span className={`cv-evt-icon cv-evt-icon--${e.kind}`} aria-hidden="true">
          {KIND_ICON[e.kind]}
        </span>
        <span className={`cv-evt-kind cv-evt-kind--${e.kind}`}>{KIND_LABEL[e.kind]}</span>
        <span className="cv-evt-label" title={e.error !== undefined ? e.error : undefined}>
          <b className="cv-evt-detail">{e.detail}</b>
          {` · ${e.text}`}
        </span>
        {e.turn > 0 ? (
          <span className="cv-evt-turn" title="按用户位消息计（含后台通知这类注入消息），与顶部「轮次」口径不同">
            {`第 ${e.turn} 轮`}
          </span>
        ) : null}
        {net !== undefined && net > 0 ? (
          <span className={`cv-evt-tokens${e.kind === 'inject' ? ' cv-evt-tokens--up' : ' cv-evt-tokens--down'}`}>
            {(e.kind === 'inject' ? '+' : '−') + (e.tokensEstimated === true ? '≈' : '') + fmt(net)}
          </span>
        ) : null}
        <span className="cv-evt-time">{clock(e.at)}</span>
      </div>
    )
  }

  return (
    <div className="cv-card cv-evt">
      <div className="cv-card-title cv-evt-head">
        <span className="cv-card-title-text cv-evt-title">上下文事件</span>
        <span className="cv-card-sub cv-evt-order" title="列表按时间倒序：最新的事件在最上面；默认只列最近 8 条">最新在上</span>
        {failedCompactions > 0 ? (
          <span className="cv-card-sub cv-evt-sub">{`${failedCompactions} 次压缩失败`}</span>
        ) : null}
        <div className="cv-evt-chips" role="group" aria-label="筛选上下文事件">
          {FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              className={`cv-evt-chip cv-evt-chip--${f}${filter === f ? ' is-on' : ''}`}
              aria-pressed={filter === f}
              onClick={() => {
                setFilter(f)
                setAllEvents(false)
              }}
            >
              {FILTER_LABEL[f]} {fmt(counts[f])}
            </button>
          ))}
        </div>
      </div>

      {events.length === 0 ? (
        <div className="cv-evt-empty">
          本对话里还没有上下文事件。Deva 只在压缩、清空与注入时留下痕迹；「剪枝」它不做，「切换模型」也不记录历史。
        </div>
      ) : shown.length === 0 ? (
        <div className="cv-evt-empty">{`没有「${FILTER_LABEL[filter]}」类事件。`}</div>
      ) : (
        <>
          <div className="cv-evt-list">{shown.map(row)}</div>
          {keptRows.length > EVT_DEFAULT ? (
            <div className="cv-evt-more">
              {allEvents ? (
                <>
                  {`已显示全部 ${fmt(keptRows.length)} 条`}
                  <button type="button" className="cv-tm-morebtn" onClick={() => setAllEvents(false)}>
                    收起
                  </button>
                </>
              ) : (
                <>
                  {`还有 ${keptRows.length - EVT_DEFAULT} 条未显示（当前只列最近 ${EVT_DEFAULT} 条）`}
                  <button type="button" className="cv-tm-morebtn" onClick={() => setAllEvents(true)}>
                    {`显示全部 ${fmt(keptRows.length)} 条`}
                  </button>
                </>
              )}
            </div>
          ) : null}
        </>
      )}

      <NoteFold label="说明" title="事件口径说明（时间、token 估算、缺的两类）">
      <div className="cv-evt-note">
        只有压缩带真实时间（compactLog 里的时间戳）。清空与注入在 Deva 里没有时间记录，时间列显示 —；注入的
        token 按文本估算（≈，CJK 一字一 token、其余 3.5 字符一 token），压缩的 token 是压缩前后的净减量。
        DSH 的「剪枝」Deva 不做，「切换模型」没有历史记录，故这两类不列。
      </div>
      </NoteFold>
    </div>
  )
}
