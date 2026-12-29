/**
 * 会话卡片网格：每张卡显示该会话在所选范围内的用量 + 组成环图。
 *
 * 组成环图：优先用会话最近一次的 `lastPromptParts`（system / tools / messages 三项）与
 * `messageMix`（五类消息），经 `contextview/vendor/categories.ts` 的 `billedParts` 拆成八类
 * （shape 用估算、总量锚到真实）。**注意**：这是「该会话最近一次请求」的构成，不是范围内
 * 全部请求的平均 —— 旧会话没有这两项时就不画环图，只显示「无构成数据」。
 *
 * 2026-12-20 加「按天」：每张卡上一个小按钮，展开该会话**按天**的消耗柱图（`SessionDayPanel`），
 * 数据就是主进程按 requestLog / turnStats 归到天的 `session.days`（含 requestLog 保留上限以内的全部天）。
 * 卡片本身由 <button> 改成 div[role=button]（里面要放「按天」按钮，button 不能嵌套）。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `client/components/overviewCard.tsx`，
 * 已修改：去掉成本 / 上下文窗口占比 / 最后用户消息；
 * 增加「成员 / 任务 / 已归档」标签与「按工作区分组」的标签；环图用本地 contextview 的 Donut。
 */

import { Fragment, useEffect, useState, type CSSProperties, type ReactElement } from 'react'
import { Donut } from '../contextview/Donut'
import { billedParts, CATS, catLabel } from '../contextview/vendor/categories'
import { cacheHitPercent, fmt, fmtShare } from '../contextview/vendor/format'
import type { TokenCat } from '../contextview/vendor/types'
import type { InsightDayBucket, InsightSession, InsightSubagentUsage } from '../../../shared/insight'
import { workspaceNameOf, type SessionRow } from './aggregate'

/** 子智能体消耗那一行的整段说明（悬停看每个子智能体的用量）。2026-12-20 加。 */
function subagentTip(sub: InsightSubagentUsage): string {
  const head =
    `该会话派出的子智能体（自己的模型请求，不在主对话的请求记录里）：` +
    `${sub.counted} 个 · ${sub.steps} 步 · 输入 ${fmt(sub.input)} / 输出 ${fmt(sub.output)} · ` +
    `缓存命中 ${cacheHitPercent(sub.cacheRead, sub.input) ?? '—'}%`
  const rows = sub.items
    .slice(0, 12)
    .map((it) => `· ${it.agent || '子智能体'}「${it.description || it.id}」${it.steps} 步 · 输入 ${fmt(it.input)} / 输出 ${fmt(it.output)}`)
  const more = sub.items.length > 12 ? [`… 还有 ${sub.items.length - 12} 个`] : []
  const legacy = sub.total > sub.counted ? [`另有 ${sub.total - sub.counted} 个是旧记录，没有用量数据`] : []
  return [head, ...rows, ...more, ...legacy].join('\n')
}

export interface SessionCardsProps {
  rows: readonly SessionRow[]
  onOpen: (id: string) => void
  /** 正在看的那条会话（高亮）。 */
  currentId: string | null
}

function dateLabel(ts: number, now: number): string {
  const d = new Date(ts)
  const diff = now - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const day = Math.floor(diff / 86_400_000)
  if (day < 7) return `${day} 天前`
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

export function SessionCards(props: SessionCardsProps): ReactElement {
  const now = Date.now()
  const [openDays, setOpenDays] = useState<string | null>(null)
  // 展开的那条会话不在列表里了（换了范围 / 搜索）→ 收起来，免得展开面板悬在别的列表上。
  useEffect(() => {
    if (openDays !== null && !props.rows.some((r) => r.session.id === openDays)) setOpenDays(null)
  }, [props.rows, openDays])
  return (
    <div className="ci-cards">
      {props.rows.map(({ session, bucket, contextSize }) => (
        <Fragment key={session.id}>
          <SessionCard
            session={session}
            tokens={bucket.tokens}
            turns={bucket.turns}
            requests={bucket.requests}
            contextSize={contextSize}
            now={now}
            current={props.currentId === session.id}
            daysOpen={openDays === session.id}
            onToggleDays={() => setOpenDays((v) => (v === session.id ? null : session.id))}
            onOpen={props.onOpen}
          />
          {openDays === session.id && (
            <SessionDayPanel session={session} onClose={() => setOpenDays(null)} />
          )}
        </Fragment>
      ))}
    </div>
  )
}

interface SessionCardProps {
  session: InsightSession
  tokens: number
  turns: number
  requests: number
  contextSize: number
  now: number
  current: boolean
  daysOpen: boolean
  onToggleDays: () => void
  onOpen: (id: string) => void
}

/**
 * 把该会话最近一次「三项 + 五类」拆成七类（与上下文透视面板同一套算法 billedParts）。
 *
 * `parts` 是本地估算的 system / tools / messages（三项之和 ≠ 真实输入量）；面板那边会按
 * 「真实总量 / 估算总量」等比缩放。这里同样缩到 `session.contextTokens`（lastInputTokens）
 * ——有真实读数就锚到它，没有就用估算值（此时标 `estimated`，卡片中心写 ≈）。
 */
interface Composition {
  segments: { key: string; label: string; value: number; color: string }[]
  total: number
  estimated: boolean
}

function compositionOf(session: InsightSession): Composition | null {
  const p = session.parts
  const mix = session.messageMix
  if (p === undefined || mix === undefined) return null
  const sum = p.system + p.tools + p.messages
  if (sum <= 0) return null
  const real = session.contextTokens
  const scale = real > 0 ? real / sum : 1
  const scaled = { system: p.system * scale, tools: p.tools * scale, messages: p.messages * scale }
  const folded: Record<TokenCat, number> = {
    system: 0,
    tools: 0,
    user: mix.user,
    inject: mix.inject,
    skill: mix.skill,
    assistant: mix.assistant,
    tool: mix.tool,
    reasoning: mix.reasoning ?? 0
  }
  const counts = billedParts(scaled, folded)
  const segments: { key: string; label: string; value: number; color: string }[] = []
  let total = 0
  for (const cat of CATS) {
    const v = counts[cat.key]
    if (!(v > 0)) continue
    total += v
    segments.push({ key: cat.key, label: catLabel(cat.key), value: v, color: cat.color })
  }
  if (segments.length === 0) return null
  return { segments, total, estimated: !(real > 0) }
}

function SessionCard(props: SessionCardProps): ReactElement {
  const { session, now } = props
  const comp = compositionOf(session)
  const workspace = session.focusRoot === null ? '' : workspaceNameOf(session.focusRoot)
  return (
    <div
      role="button"
      tabIndex={0}
      className={`ci-card ci-session${props.current ? ' is-current' : ''}`}
      onClick={() => props.onOpen(session.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          props.onOpen(session.id)
        }
      }}
      title={session.title || session.id}
    >
      <div className="ci-session__head">
        <span className="ci-session__title">{session.title || '未命名对话'}</span>
        {session.running && <span className="ci-tag ci-tag--run">运行中</span>}
        {session.archived && <span className="ci-tag">已归档</span>}
        {session.kind === 'member' && <span className="ci-tag">成员</span>}
        {session.kind === 'task' && <span className="ci-tag">任务</span>}
        <button
          type="button"
          className={`ci-session__byday${props.daysOpen ? ' is-on' : ''}`}
          aria-expanded={props.daysOpen}
          title="按天看这个会话的消耗"
          onClick={(e) => {
            e.stopPropagation()
            props.onToggleDays()
          }}
          onKeyDown={(e) => e.stopPropagation()}
        >
          按天
        </button>
        <span className="ci-session__time">{dateLabel(session.updatedAt, now)}</span>
      </div>
      {workspace !== '' && (
        <div className="ci-session__ws" title={session.focusRoot ?? ''}>
          {workspace}
        </div>
      )}
      <div className="ci-session__body">
        {comp === null ? (
          <span className="ci-session__nodata">无构成数据</span>
        ) : (
          <>
            <Donut
              size={56}
              segments={comp.segments}
              centerTop={`${comp.estimated ? '≈' : ''}${fmt(comp.total)}`}
              centerSub={undefined}
            />
            <div className="ci-session__stats">
              <div className="ci-session__stat">
                <span className="ci-session__k">Token</span>
                <span className="ci-session__v">{fmt(props.tokens)}</span>
              </div>
              <div className="ci-session__stat">
                <span className="ci-session__k">请求</span>
                <span className="ci-session__v">{props.requests}</span>
              </div>
              <div className="ci-session__stat">
                <span className="ci-session__k">轮次</span>
                <span className="ci-session__v">{props.turns}</span>
              </div>
              <div className="ci-session__stat">
                <span className="ci-session__k">上下文</span>
                <span className="ci-session__v">{props.contextSize > 0 ? fmt(props.contextSize) : '—'}</span>
              </div>
            </div>
          </>
        )}
      </div>
      {comp !== null && (
        <div className="ci-session__share" aria-hidden="true">
          {comp.segments.slice(0, 3).map((s) => (
            <span key={s.key} className="ci-session__shareitem">
              <i style={{ background: s.color }} />
              {s.label} {fmtShare(s.value, comp.total)}
            </span>
          ))}
        </div>
      )}
      {session.subagents !== undefined && session.subagents.counted > 0 && (
        <div className="ci-session__sub" title={subagentTip(session.subagents)}>
          <span className="ci-session__subk">子智能体消耗</span>
          <span className="ci-session__subv">
            {session.subagents.counted} 个 · {fmt(session.subagents.input + session.subagents.output)} token
            {cacheHitPercent(session.subagents.cacheRead, session.subagents.input) !== null
              ? ` · 缓存命中 ${cacheHitPercent(session.subagents.cacheRead, session.subagents.input)}%`
              : ''}
          </span>
        </div>
      )}
    </div>
  )
}

/** 该会话有记录的日子（从早到晚）：有请求 / 有轮次 / 有工具执行 / 有 token 的才留。 */
function daysOf(session: InsightSession): { key: string; bucket: InsightDayBucket; tokens: number }[] {
  return Object.entries(session.days)
    .filter(([, b]) => (b.tokens ?? 0) > 0 || (b.requests ?? 0) > 0 || (b.turns ?? 0) > 0)
    .map(([key, b]) => ({ key, bucket: b, tokens: b.tokens ?? 0 }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/**
 * 某个会话「按天」的消耗柱图（2026-12-20）：每天一根柱，柱高 = 该天计费 token（相对该会话最高那天）。
 * 数据来自 `session.days`（主进程按 requestLog / turnStats / toolSpans 归日）。
 */
function SessionDayPanel({ session, onClose }: { session: InsightSession; onClose: () => void }): ReactElement {
  const list = daysOf(session)
  let max = 0
  let peak = ''
  let total = 0
  for (const d of list) {
    total += d.tokens
    if (d.tokens > max) {
      max = d.tokens
      peak = d.key
    }
  }
  const n = list.length
  const dense = n > 14
  const gridCols: CSSProperties = {
    gridTemplateColumns: `repeat(${Math.max(1, n)}, minmax(16px, 1fr))`,
    ...(dense ? { minWidth: n * 24 } : {})
  }
  return (
    <div className="ci-daydetail">
      <div className="ci-daydetail__head">
        <span className="ci-daydetail__title">按天消耗 · {session.title || session.id}</span>
        <span className="ci-daydetail__meta">
          {n === 0
            ? '这个会话还没有按天记录'
            : `${n} 天有记录 · 共 ${fmt(total)} · 最高 ${peak}（${fmt(max)}）`}
        </span>
        <button type="button" className="ci-daydetail__close" aria-label="收起" title="收起" onClick={onClose}>
          ×
        </button>
      </div>
      {n > 0 && (
        <div className="ci-daydetail__plot" role="group" aria-label="该会话按天消耗">
          <div className="ci-daily__axis" aria-hidden="true">
            {[100, 50, 0].map((p) => (
              <span key={p} className="ci-daily__tick" style={{ bottom: `${p}%` }}>
                {p === 0 ? '0' : fmt(Math.round((max * p) / 100))}
              </span>
            ))}
          </div>
          <div className="ci-daily__scroll">
            <div className="ci-daily__cols" style={gridCols}>
              {[0, 25, 50, 75, 100].map((p) => (
                <span
                  key={p}
                  className={`ci-daily__grid${p === 0 ? ' ci-daily__grid--base' : ''}`}
                  style={{ bottom: `${p}%` }}
                  aria-hidden="true"
                />
              ))}
              {list.map((d) => {
                const pct = max <= 0 || d.tokens <= 0 ? 0 : Math.max(2, Math.round((d.tokens / max) * 100))
                const b = d.bucket
                const tip = [
                  d.key,
                  `计费 Token ${fmt(d.tokens)}`,
                  `请求 ${b.requests ?? 0} 次`,
                  `输入 ${fmt(b.input ?? 0)} · 输出 ${fmt(b.output ?? 0)}`,
                  `缓存命中 ${fmt(b.cacheRead ?? 0)}`,
                  `轮次 ${b.turns ?? 0} · 工具 ${b.toolCalls ?? 0} 次`
                ].join('\n')
                return (
                  <div key={d.key} className="ci-daily__col" title={tip}>
                    <div className="ci-daily__bar-wrap">
                      <span
                        className={`ci-daily__bar${d.tokens > 0 ? '' : ' is-zero'}`}
                        style={{ height: `${pct}%` }}
                        aria-label={tip}
                        role="img"
                      >
                        {d.tokens > 0 && pct === 100 && <span className="ci-daily__val">{fmt(d.tokens)}</span>}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
            <div className="ci-daily__xlabels" style={gridCols} aria-hidden="true">
              {list.map((d) => (
                <span key={d.key} className="ci-daily__xlabel">
                  {dense ? String(Number(d.key.slice(8, 10))) : d.key.slice(5)}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
