/**
 * 上下文浏览器 —— 七类可折叠，展开到单条；带 DSH 的工具条（当前 ▾ / 比前步 / 比前轮 / 全量 / 增量）。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `client/components/browser.tsx`
 * 的**结构与交互**，不搬代码（理由见 vendor/browser.ts 的头注释）。
 *
 * **本次照 DSH 版式重做的部分（2026-12-15）**
 *   · 标题行：`上下文浏览器` + 右侧 `DNA 模式` 开关；
 *   · 工具条：`当前 ▾`（选某一步）+ `比前步` / `比前轮`（增量基线）+ 右侧 `全量` / `增量`；
 *   · 信息行：左「当前 · 下一次请求 / 第 N 轮 · 第 M 步」，右「合计 ≈X」（估算与实测分开标）；
 *   · 七行：淡类色底 + 圆角 + 可点开；行内 色块 / 类名 / `N 项` / `≈token` / 占比；
 *   · 增量态在行内补 `+N` / `-N` 徽标（颜色是类色不是涨跌色，与 DSH 的 tdelta 一致用的是类色偏淡，
 *     这里改用 Deva 的 success / danger 语义色以便一眼看出增减）。
 *
 * **保留上游这几条设计**：
 *   · 折叠行 = 色块 + 类名 + 条目数 + ≈token + 占比，一行看完不点开也知道构成；
 *   · 行底按类色做一层淡渐变（`--cv-cat-hue`），七行在视觉上分得开但不抢内容；
 *   · 空的类不隐藏、降透明度并写明原因；
 *   · **默认全折叠**：点开某类才遍历消息（性能约束，见 vendor/browser.ts ①）。
 *
 * **做不了、如实说明的两处**（详见本组件末尾的 `cv-br-note`）：
 *   ① 「估算合计 + 实际」**两行给不出**：Deva 只有 `used` 一个数（有 provider 读数时就是实测值，
 *      没有时才是字符估算），没有「另一份独立估算」可比；所以只给一个数并标明它是估算还是实测。
 *   ② 降级到某历史步时，那一年的七类构成是**按当前比例摊的推算值**（`requestLog` 只记总量，
 *      不记逐请求分项），行上标 `≈`、信息行写明「推算」。
 */

import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactElement } from 'react'
import { useChatState, useChatStream } from '../store/chat'
import { CATS, catLabel, reasoningSplit } from './vendor/categories'
import {
  allItemsByCategory,
  categoriesOf,
  contextRangeOf,
  type BrowserCategory,
  type BrowserItem,
  type ContextRange
} from './vendor/browser'
import { fmt, fmtAgo, fmtClock } from './vendor/format'
import { barsOf, type TimelineBar } from './vendor/timeline'
import { foldMessages } from './vendor/tokens'
import type { RequestLogItem } from '../../../shared/chat-protocol'
import type { TokenCat } from './vendor/types'

interface Props {
  /** 七类 token（billedParts 的结果）。 */
  counts: Record<TokenCat, number>
  /** 工具定义分项（键=工具名，值=字符数）。缺省 = 旧会话没这项。 */
  toolChars?: Record<string, number>
  /** 工具 spec 原文（键=工具名，值=JSON 文本）。缺省 = 旧会话没这项，展开只显示字符数。 */
  toolText?: Record<string, string>
  /** 系统提示词原文。缺省 = 旧会话没这项，这一类展开不了。 */
  systemText?: string
  /** 七类之和（算占比用）。 */
  total: number
  /** 与堆叠条 / 环图联动的悬停键。 */
  hoverKey?: string | null
  onHoverKey?: (key: string | null) => void
}

/** 默认只列前 8 条（用户要求保持这个默认，改的只是「能点开后续」）。 */
const COLLAPSED_ROWS = 8
/** 点一次「显示更多」再多列多少条：长会话的 tool 类能有上千条，一次全塞进 DOM 会明显卡顿，
 *  故按 200 条一页递进（点几次就展开到几次的倍数，直到列完）。 */
const PAGE_ROWS = 200

type DeltaBase = 'step' | 'turn'

/** 从 requestLog 推出「第几轮 / 第几步」的标签（与 vendor/timeline 的轮次判定同一条规则）。 */
interface StepOption {
  /** 第几次请求（1 起）；0 = 当前（下一次请求）。 */
  seq: number
  turn: number
  step: number
  /** 这一步请求的接收时刻（requestLog[i].at）。 */
  at: number
}

function stepOptionsOf(log: readonly RequestLogItem[]): StepOption[] {
  const out: StepOption[] = []
  let turn = 1
  for (let i = 0; i < log.length; i++) {
    if (i > 0 && log[i].step <= 1) turn += 1
    out.push({ seq: i + 1, turn, step: log[i].step, at: log[i].at })
  }
  return out
}

/** 该请求在请求序列里是不是「压缩 / 子智能体」这类不属主流程的请求（标签上标一下）。 */
function kindTagOf(entry: RequestLogItem | undefined): string {
  if (entry?.kind === 'compact') return '压缩'
  if (entry?.kind === 'subagent') return '子智能体'
  return ''
}

interface MoreBarProps {
  /** 这一类 / DNA 列表的总条数。 */
  total: number
  /** 当前已列到第几条。 */
  shown: number
  /** 点一次「再显示」加多少条。 */
  page: number
  /** 是否显示「收起」（只在已经超过默认的 8 条时才给）。 */
  canCollapse: boolean
  onMore: () => void
  onCollapse: () => void
}

/**
 * 「显示更多 / 收起」按钮条。
 *
 * 提成独立组件有两个好处：① 七行的某一类与 DNA 列表共用同一套文案与分页算术（避免两处
 * 各写一份、以后改一处忘另一处）；② 它不依赖任何 hook，能单独 renderToString 验证文案
 * 在各种条数下都对（不必等真机点）。
 *
 * 分页策略：**默认 8 条，点一次再加 `page`（200）条**。长会话的 tool 类能有上千条，
 * 一次全塞进 DOM 会让面板明显卡顿，故按页递进；剩余 ≤ 一页时按钮改写成「显示全部 N 条」。
 */
export function MoreBar(props: MoreBarProps): ReactElement {
  const remain = props.total - props.shown
  return (
    <div className="cv-br-morebar">
      {remain > 0 ? (
        <span className="cv-br-more">{`还有 ${remain} 条未显示（当前已列 ${props.shown} / ${props.total} 条）`}</span>
      ) : (
        <span className="cv-br-more">{`已列全部 ${props.total} 条`}</span>
      )}
      {remain > 0 ? (
        <button type="button" className="cv-br-morebtn" onClick={props.onMore}>
          {remain > props.page ? `再显示 ${props.page} 条（还有 ${remain - props.page} 条）` : `显示全部 ${props.total} 条`}
        </button>
      ) : null}
      {props.canCollapse ? (
        <button type="button" className="cv-br-morebtn" onClick={props.onCollapse}>
          收起
        </button>
      ) : null}
    </div>
  )
}

export function ContextBrowser(props: Props): ReactElement {
  const { messages } = useChatStream()
  const { contextUsage, currentSessionId } = useChatState()
  const [open, setOpen] = useState<TokenCat | null>(null)
  const [openItem, setOpenItem] = useState<string | null>(null)
  const [dna, setDna] = useState(false)
  /** null = 当前（下一次请求）。 */
  const [seq, setSeq] = useState<number | null>(null)
  const [deltaBase, setDeltaBase] = useState<DeltaBase>('step')
  const [delta, setDelta] = useState(false)
  /**
   * 各类当前列到第几条（键 = TokenCat）。缺省 = 只列前 COLLAPSED_ROWS 条。
   * 分页递进：点一次「显示更多」把该类的上限加 PAGE_ROWS，而不是一次全塞进 DOM。
   */
  const [shownRows, setShownRows] = useState<Partial<Record<TokenCat, number>>>({})
  /** DNA（扁平）模式当前列到第几条（同样是分页递进）。 */
  const [dnaRows, setDnaRows] = useState<number>(COLLAPSED_ROWS)
  /**
   * 范围（2026-12-17 新增，用户要求「历史也想看、当前上下文也想看」）：
   *   context —— 只看当前上下文（最后一条压缩/清空边界之后，模型这一步真看到的那些）
   *   all     —— 全历史（含已被压缩掉、不再发给模型的老消息；它们打「历史」标、不并入合计）
   */
  const [scope, setScope] = useState<'context' | 'all'>('context')
  /** 当前上下文的边界（按块粒度；见 vendor/browser.ts 的 contextRangeOf）。 */
  const range = useMemo((): ContextRange => contextRangeOf(messages), [messages])
  const hasHistory = range.fromMsg > 0
  /**
   * 「推理」条目（2026-12-17 新增）：来自主进程 chat:context-reasoning，不走渲染层 messages。
   * undefined = 还没取（没展开过）；[] = 取过了确实没有。
   */
  const [reasoningItems, setReasoningItems] = useState<BrowserItem[] | undefined>(undefined)
  /** 点开某条推理时按需取的全文（键 = 条目 key）。 */
  const [reasoningDetail, setReasoningDetail] = useState<Record<string, string>>({})

  const needReasoning = open === 'reasoning' || dna
  useEffect(() => {
    if (!needReasoning || reasoningItems !== undefined || !currentSessionId) return
    let alive = true
    void window.deva.chat
      .contextReasoning(currentSessionId)
      .then((r) => {
        if (!alive) return
        const items = 'items' in r ? r.items : []
        setReasoningItems(
          items.map((it, i) => ({
            key: `reasoning:${i}`,
            label: it.label,
            tokens: it.tokens,
            meta: `${it.chars} 字符`,
            detail: '' // 全文点开时再取（5 MB 一次传过来太重）
          }))
        )
      })
      .catch(() => {
        if (alive) setReasoningItems([])
      })
    return () => {
      alive = false
    }
  }, [needReasoning, reasoningItems, currentSessionId])

  // 点开某条推理 → 取它的全文（一次一条，截到 20000 字符）。
  const loadReasoningDetail = (key: string): void => {
    if (reasoningDetail[key] !== undefined || reasoningItems === undefined) return
    const idx = Number(key.split(':')[1])
    if (!Number.isFinite(idx)) return
    void window.deva.chat
      .contextReasoning(currentSessionId, idx)
      .then((r) => {
        if ('text' in r) setReasoningDetail((prev) => ({ ...prev, [key]: r.text }))
      })
      .catch(() => undefined)
  }

  const log = contextUsage?.requestLog ?? []
  const steps = useMemo(() => stepOptionsOf(log), [log])
  /** 这一类当前列到第几条：默认 COLLAPSED_ROWS，点一次「再显示」加 PAGE_ROWS。 */
  const shownOf = (key: TokenCat): number => shownRows[key] ?? COLLAPSED_ROWS

  // 只有降级到某一步 / 开增量 / 开 DNA 时，才需要逐步的七类构成（要折一次消息比例）。
  // 默认路径（当前 + 全量）直接用 props.counts，与我搬之前的成本一致 —— 一点不加。
  const needBars = seq !== null || delta || dna

  const bars = useMemo((): TimelineBar[] => {
    if (!needBars || log.length === 0 || contextUsage === undefined || contextUsage === null) return []
    const mix = contextUsage.messageMix
    const folded = mix
      ? {
          system: 0,
          tools: 0,
          user: mix.user,
          inject: mix.inject,
          skill: mix.skill,
          assistant: mix.assistant,
          tool: mix.tool,
          // 推理只算真的回传进上下文的那部分（2026-12-18，随「轮次内保留思考」开关变）
          reasoning: reasoningSplit(mix).billed
        }
      : (foldMessages(messages) as Record<TokenCat, number>)
    return barsOf(log, contextUsage.parts, folded)
  }, [needBars, log, contextUsage, messages])

  // 选中的那一步（null = 当前）。越界或数据变了 → 回到当前，避免停在一个不存在的步上。
  const selected: TimelineBar | null = seq === null ? null : (bars.find((b) => b.seq === seq) ?? null)
  const selIndex = selected === null ? -1 : bars.indexOf(selected)

  // 「当前」也能增量（DSH 的 baseRequestOf 就是这么做的）：把它当成「序列末尾的下一条」，
  // 比前步的基线 = 最后一条请求；比前轮的基线 = 上一轮的最后一条。
  // 2026-12-16：原来这三颗按钮在「当前」下全禁用 —— 与 DSH 原版不符（用户说「还没之前好」）。
  const lastBar: TimelineBar | null = bars.length > 0 ? bars[bars.length - 1] : null
  const anchorTurn: number = selected === null ? (lastBar !== null ? lastBar.turn : 0) : selected.turn
  const anchorIndex = selected === null ? bars.length : selIndex

  /** 增量基线柱：比前步 = 上一条；比前轮 = 前一轮的最后一条。 */
  const base: TimelineBar | null = ((): TimelineBar | null => {
    if (!delta || bars.length === 0) return null
    const i = anchorIndex - 1
    if (i < 0) return null
    if (deltaBase === 'step') return bars[i] ?? null
    for (let k = i; k >= 0; k--) {
      if (bars[k].turn !== anchorTurn) return bars[k]
    }
    return null
  })()

  /**
   * 当前视图的「累计七类」与「相对基线的增减」。
   *
   * 与 DSH 一致：行上的 `≈token` **始终是累计值**，增量只以 `+N` / `-N` 徽标出现在行内
   * （把累计值换成差值会让「这一类现在占多少」看不见，反而更难读）。
   */
  const view = useMemo((): {
    cum: Record<TokenCat, number>
    cumTotal: number
    delta: Record<TokenCat, number> | null
    estimated: boolean
  } => {
    const cum = selected === null ? props.counts : selected.parts
    const cumTotal = selected === null ? props.total : selected.total
    const estimated = selected === null ? contextUsage?.estimated === true : selected.estimated
    if (!delta || base === null) return { cum, cumTotal, delta: null, estimated }
    const d: Record<TokenCat, number> = {
      system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, reasoning: 0
    }
    for (const c of CATS) d[c.key] = (cum[c.key] ?? 0) - (base.parts[c.key] ?? 0)
    return { cum, cumTotal, delta: d, estimated: estimated || base.estimated === true }
  }, [selected, base, delta, props.counts, props.total, contextUsage])

  const toolCount = props.toolChars !== undefined ? Object.keys(props.toolChars).length : 0
  // 七行：展开态才遍历消息（性能约束）。增量态下条目数没有逐请求数据，仍显示当前条数并标注。
  /**
   * 推理里**不计入**上下文的那部分：主进程 messageMix.reasoningAside（2026-12-18 起有；
   * reasoning 那一格改成「真回传进 prompt 的量」）。旧快照（没有 reasoningAside）走 reasoningSplit
   * 的回退 —— 整笔当「不计入」。完全没 messageMix 时退回条目求和。
   */
  const reasoningAside = contextUsage?.messageMix !== undefined
    ? reasoningSplit(contextUsage.messageMix).aside
    : reasoningItems !== undefined
      ? reasoningItems.reduce((n, it) => n + it.tokens, 0)
      : undefined
  const cats = categoriesOf(
    props.counts,
    toolCount,
    open,
    messages,
    props.toolChars,
    props.toolText,
    props.systemText,
    reasoningItems,
    reasoningAside,
    { range, includeHistory: scope === 'all' }
  )

  const toggleCat = useCallback((key: TokenCat) => {
    setOpen((prev) => (prev === key ? null : key))
    setOpenItem(null)
    // 切到另一类时，把「列到第几条」也归零：否则关掉再打开会意外留着上一次的展开量。
    setShownRows((prev) => (prev[key] === undefined ? prev : { ...prev, [key]: undefined }))
  }, [])

  // DNA（扁平）模式：一次遍历消息、按类分桶，再按「读取顺序倒排」铺成一张表。
  // 不再硬截 200：算出全部条数（按读取顺序倒排），渲染时只铺前 dnaRows 条（分页递进）。
  const flat = useMemo((): { cat: TokenCat; item: BrowserItem }[] | null => {
    if (!dna) return null
    const byCat = allItemsByCategory(
      messages,
      props.toolChars,
      props.counts,
      props.toolText,
      props.systemText,
      reasoningItems,
      { range, includeHistory: scope === 'all' }
    )
    const chronological: { cat: TokenCat; item: BrowserItem; i: number; j: number }[] = []
    // 推理不进 DNA：DNA 是「模型这一次读到的每一项」，thinking 不在输入里（见 categories.ts MESSAGE_CATS）。
    // 而且它的 key 是 reasoning:N（N 是序号、不是消息下标），按 i 排序会把它们全顶到最上面。
    for (const cat of CATS.filter((c) => c.key !== 'reasoning')) {
      for (const item of byCat[cat.key]) {
        const parts = item.key.split(':')
        const i = Number(parts[1])
        const j = Number(parts[2])
        // tools / system 的 key 不是 `${cat}:${i}:${j}` 形式（i 会是 NaN），排到最末尾（它们是「最早读到」的）。
        chronological.push({ cat: cat.key, item, i: Number.isNaN(i) ? -1 : i, j: Number.isNaN(j) ? -1 : j })
      }
    }
    // 倒排：先按消息下标降序（最新消息在最上），同一条消息内按块序号降序。
    chronological.sort((a, b) => b.i - a.i || b.j - a.j)
    return chronological.map(({ cat, item }) => ({ cat, item }))
  }, [dna, messages, props.toolChars, props.counts, props.toolText, props.systemText, reasoningItems, range, scope])

  const positionLabel = selected === null
    ? '当前 · 下一次请求'
    : `第 ${selected.turn} 轮 · 第 ${selected.step} 步${kindTagOf(log[selIndex]) !== '' ? `（${kindTagOf(log[selIndex])}）` : ''}`

  // 「合计」口径：能拿到 provider 真实读数时是实测，否则是字符估算（两张表都给不出，见文件头 ①）。
  const figure = selected === null
    ? {
        label: contextUsage?.estimated === true ? '估算合计' : '实际输入',
        value: props.total,
        estimated: contextUsage?.estimated === true
      }
    : { label: selected.estimated ? '推算输入' : '实际输入', value: selected.total, estimated: selected.estimated }

  const hasDelta = delta && base !== null
  const rows: BrowserCategory[] = cats

  return (
    <div className="cv-card cv-br">
      <div className="cv-card-title cv-br-head">
        <span className="cv-card-title-text cv-br-title">上下文浏览器</span>
        {/* 范围切换（2026-12-17 加）：全历史 / 当前上下文。用户原话：「历史也想看、当前上下文也想看」。
            没有压缩/清空边界（整份都在上下文里）时这一组没有意义，不显示。 */}
        {hasHistory ? (
        <div className="cv-br-seg cv-br-scope" role="group" title="当前上下文＝压缩/清空边界之后、模型这一步真看到的消息；全历史＝含已被压缩掉的老消息（不进合计）">
          <button
            type="button"
            className={'cv-br-btn' + (scope === 'context' ? ' cv-br-btn-on' : '')}
            aria-pressed={scope === 'context'}
            title="只看当前上下文（最后一条压缩/清空边界之后，模型这一步真看到的部分）"
            onClick={() => setScope('context')}
          >
            当前上下文
          </button>
          <button
            type="button"
            className={'cv-br-btn' + (scope === 'all' ? ' cv-br-btn-on' : '')}
            aria-pressed={scope === 'all'}
            title="全历史：含已被压缩掉、不再发给模型的老消息（打「历史」标，不并入上面的 token 合计）"
            onClick={() => setScope('all')}
          >
            全历史
          </button>
        </div>
        ) : null}
        <div className="cv-br-dna-ctl" role="group">
          <button
            type="button"
            className={'cv-br-btn' + (dna ? ' cv-br-btn-on' : '')}
            aria-pressed={dna}
            title="逐条列出模型这次读到的每一项（消息按从新到旧、再到工具定义与系统提示词）。条目多时只列前 200 条。"
            onClick={() => {
              setDna((v) => !v)
              setSeq(null)
              // 换模式 → 分页归位（DNA 与七行是两套列表，留上一次的展开量没有意义）。
              setShownRows({})
              setDnaRows(COLLAPSED_ROWS)
            }}
          >
            DNA 模式
          </button>
        </div>
      </div>

      {/* 工具条：选步 + 增量基线 + 全量/增量（照 DSH 的三个分组，右侧靠边） */}
      <div className="cv-br-ctl">
        {steps.length > 0 ? (
          <span
            className="cv-br-span"
            title={`requestLog 只保留最近 ${steps.length} 条请求（每步一条），更早的没有逐请求明细；选步最多回溯到这里`}
          >
            {`可回溯 ${fmtClock(steps[0].at)}（${fmtAgo(steps[0].at)}）`}
          </span>
        ) : null}
        <select
          className="cv-br-pick"
          aria-label="选择要查看的请求"
          value={seq === null ? 'live' : String(seq)}
          disabled={steps.length === 0}
          onChange={(e) => {
            setSeq(e.target.value === 'live' ? null : Number(e.target.value))
            setOpenItem(null)
            // 换到另一个请求 = 换成另一份条目，展开量归零（否则会意外留着上一步的「已列 N 条」）。
            setShownRows({})
          }}
        >
          <option value="live">当前</option>
          {steps.map((s) => (
            <option key={s.seq} value={String(s.seq)}>
              {`第 ${s.turn} 轮 · 第 ${s.step} 步 · ${fmtClock(s.at)}`}
            </option>
          ))}
        </select>
        <div className="cv-br-seg" role="group" title="增量的比较基线：比前步＝与上一步比；比前轮＝与上一轮最后一步比">
          <button
            type="button"
            className={'cv-br-btn' + (deltaBase === 'step' ? ' cv-br-btn-on' : '')}
            aria-pressed={deltaBase === 'step'}
            disabled={steps.length === 0}
            onClick={() => setDeltaBase('step')}
          >
            比前步
          </button>
          <button
            type="button"
            className={'cv-br-btn' + (deltaBase === 'turn' ? ' cv-br-btn-on' : '')}
            aria-pressed={deltaBase === 'turn'}
            disabled={steps.length === 0}
            onClick={() => setDeltaBase('turn')}
          >
            比前轮
          </button>
        </div>
        <div className="cv-br-seg cv-br-mode" role="group" title="全量＝这一时刻的构成；增量＝与基线的差">
          <button
            type="button"
            className={'cv-br-btn' + (delta ? '' : ' cv-br-btn-on')}
            aria-pressed={!delta}
            onClick={() => setDelta(false)}
          >
            全量
          </button>
          <button
            type="button"
            className={'cv-br-btn' + (delta ? ' cv-br-btn-on' : '')}
            aria-pressed={delta}
            disabled={steps.length === 0}
            onClick={() => setDelta(true)}
          >
            增量
          </button>
        </div>
      </div>

      {/* 信息行：左位置、右合计（照 DSH 的 lc-br-meta，合计靠右） */}
      <div className="cv-br-meta">
        <b>{positionLabel}</b>
        {selected !== null && log[selIndex] !== undefined ? (
          <span className="cv-br-time" title="这一步请求的接收时刻">
            {`${fmtClock(log[selIndex].at)}（${fmtAgo(log[selIndex].at)}）`}
          </span>
        ) : null}
        <span className="cv-br-figure" title="Deva 只上报一个用量读数：有 provider 读数时就是实测值，没有时才是按字符推算的估算值，因此这里只给一个数，没有「估算合计 / 实际」两行可比。">
          <span className="cv-br-fig-label">{figure.label}</span>
          <span className="cv-br-fig-value">{`${figure.estimated ? '≈' : ''}${fmt(figure.value)}`}</span>
        </span>
      </div>

      {selected !== null && selected.estimated ? (
        <div className="cv-br-note">
          这一年的七类构成是按当前会话的比例摊出来的推算值（requestLog 只记总量，不记逐请求分项）。
        </div>
      ) : null}
      {delta && seq !== null && base === null ? (
        <div className="cv-br-note">这一步没有对应的前序（比前轮时是首轮、比前步时是首步），全部计为增量。</div>
      ) : null}
      {dna ? (
        <div className="cv-br-note">
          DNA 模式按读取顺序倒排列出每一项；七行折叠视图里的「N 项」条目数这里不显示，按行内 ≈token 计。
          默认只列前面一部分，点下面的按钮可以继续往下展开。
        </div>
      ) : null}

      {dna ? (
        <div className="cv-br-dna-wrap">
          <div className="cv-br-scroll">
            {flat === null || flat.length === 0 ? (
              <div className="cv-br-note">没有可列出的条目。</div>
            ) : (
              flat.slice(0, dnaRows).map(({ cat, item }) => (
                <div key={`${cat}:${item.key}`} className="cv-br-flatrow">
                  <i className="cv-br-chip" style={{ '--cv-chip-hue': CATS.find((c) => c.key === cat)?.color } as CSSProperties}>
                    {catLabel(cat)}
                  </i>
                  <span className="cv-br-flat-label" title={item.label}>
                    {item.label}
                  </span>
                  {item.err === true ? <span className="cv-br-err-dot" /> : null}
                  <span className="cv-br-tokens">{`≈${fmt(item.tokens)}`}</span>
                </div>
              ))
            )}
          </div>
          {/* 按钮条同样在滚动区外面（否则「再显示 200 条」得先滚到 200 行底部才点得到）。 */}
          {flat !== null && flat.length > COLLAPSED_ROWS ? (
            <MoreBar
              total={flat.length}
              shown={dnaRows}
              page={PAGE_ROWS}
              canCollapse={dnaRows > COLLAPSED_ROWS}
              onMore={() => setDnaRows((prev) => Math.min(flat.length, prev + PAGE_ROWS))}
              onCollapse={() => setDnaRows(COLLAPSED_ROWS)}
            />
          ) : null}
        </div>
      ) : (
        <div className={'cv-br-rows' + (open !== null ? ' cv-br-rows--open' : '')}>
        {rows.map((c) => {
          const hue = CATS.find((x) => x.key === c.key)?.color
          const isOpen = open === c.key
          // 行上始终显示**累计值**（这一步 / 当前那一时刻该类占多少）；增量只作徽标。
          const cumValue = view.cum[c.key] ?? 0
          const deltaValue = view.delta === null ? 0 : (view.delta[c.key] ?? 0)
          // 推理：不计入时（aside 有值）看 aside 与条数；计入时（和别的类一样）看 tokens。
          const empty =
            c.key === 'reasoning' && c.aside !== undefined
              ? (c.aside ?? 0) <= 0 && (c.count === null || c.count === 0)
              : cumValue <= 0 && (c.count === null || c.count === 0)
          const pct = view.cumTotal > 0 ? Math.round((cumValue / view.cumTotal) * 100) : 0
          const on = props.hoverKey === c.key
          return (
            <div
              key={c.key}
              className={
                'cv-br-cat' +
                (empty ? ' cv-br-cat-empty' : '') +
                (isOpen ? ' cv-br-cat-open' : '') +
                (on ? ' cv-br-cat-on' : '')
              }
              style={{ '--cv-cat-hue': hue } as CSSProperties}
            >
              <button
                type="button"
                className="cv-br-cat-row"
                aria-expanded={isOpen}
                disabled={!c.expandable}
                onMouseEnter={() => props.onHoverKey?.(c.key)}
                onMouseLeave={() => props.onHoverKey?.(null)}
                onClick={() => {
                  if (c.expandable) toggleCat(c.key)
                }}
              >
                <span className={'cv-br-chev' + (isOpen ? ' cv-br-chev-on' : '')} />
                <i style={{ background: hue }} />
                <span className="cv-br-cat-label">{catLabel(c.key)}</span>
                {/* 「N 项」只在知道条目数时显示；没展开过就没这个数，不编。 */}
                {c.count !== null ? <span className="cv-br-cat-count">{`${c.count} 项`}</span> : null}
                {/* 增量态：行内补一个 +N / -N 徽标（全量态不显示）。 */}
                {view.delta !== null && deltaValue !== 0 ? (
                  <span className={'cv-br-delta ' + (deltaValue > 0 ? 'cv-br-delta-up' : 'cv-br-delta-down')}>
                    {`${deltaValue > 0 ? '+' : '−'}${fmt(Math.abs(deltaValue))}`}
                  </span>
                ) : null}
                {c.key === 'reasoning' && c.aside !== undefined ? (
                  <span className="cv-br-cat-tokens cv-br-aside" title="这部分推理没有进上下文：只有「轮次内保留思考」开着、且是本轮次内的思考，才会随请求回传给模型（那时推理按普通一类计入占比）。">
                    {c.aside > 0 ? `不计入 ${`≈${fmt(c.aside)}`}` : ''}
                  </span>
                ) : (
                  <span className="cv-br-cat-tokens">{`≈${fmt(cumValue)}`}</span>
                )}
                {c.key !== 'reasoning' || c.aside === undefined ? (
                  <span className="cv-br-pct">{pct > 0 ? `${pct}%` : ''}</span>
                ) : null}
              </button>

              {/* 展开不了的原因，直接写在行下面（比藏起来诚实）。 */}
              {!c.expandable && c.note !== undefined && cumValue > 0 ? <div className="cv-br-note">{c.note}</div> : null}

              {isOpen && c.items !== null ? (
                <div className="cv-br-body">
                  {hasHistory ? (
                    <div className="cv-br-scope-note">
                      {scope === 'context'
                        ? `当前上下文 · ${c.items.length} 项（模型这一步真看到的）—— 点「全历史」看已压缩掉的老消息`
                        : `全历史 · ${c.items.length} 项（含已压缩掉、不再发给模型的老消息；它们不并入上面的 ≈token 合计）`}
                    </div>
                  ) : null}
                  {/* 条目列表放进可滚动的内层（限高 + 内滚动）：默认 8 条不会溢出，
                      点开「再显示 200 条」后靠内滚动，而不是让整张卡片被撑到几千像素高。 */}
                  <div className="cv-br-body-scroll">
                    {c.items.length === 0 ? (
                      <div className="cv-br-note">
                        {c.key === 'reasoning' && reasoningItems === undefined ? '正在取「推理」原文…' : '这一类没有条目。'}
                      </div>
                    ) : null}
                    {c.items.slice(0, shownOf(c.key)).map((it) => {
                      const showDetail = openItem === it.key && it.detail !== undefined
                      return (
                        <div key={it.key} className={'cv-br-elem' + (showDetail ? ' cv-br-elem-on' : '')}>
                          <button
                            type="button"
                            className="cv-br-elem-row"
                            disabled={it.detail === undefined}
                            onClick={() => {
                              setOpenItem((prev) => (prev === it.key ? null : it.key))
                              if (it.key.startsWith('reasoning:')) loadReasoningDetail(it.key)
                            }}
                          >
                            <span className={'cv-br-chev' + (showDetail ? ' cv-br-chev-on' : '')} />
                            {it.err === true ? <span className="cv-br-err-dot" /> : null}
                            {it.inContext === false ? (
                              <span className="cv-br-tag cv-br-tag-hist" title="历史：已被压缩/清空掉，不再发给模型（不计入上面的 token 合计）">
                                历史
                              </span>
                            ) : null}
                            <span className="cv-br-elem-label" title={it.label}>
                              {it.label}
                            </span>
                            {it.meta !== undefined ? <span className="cv-br-tag">{it.meta}</span> : null}
                            <span className={'cv-br-tokens' + (it.inContext === false ? ' cv-br-tokens-hist' : '')}>
                              {`${it.inContext === false ? '≈' : ''}${fmt(it.tokens)}`}
                            </span>
                          </button>
                          {showDetail ? (
                            <pre className="cv-br-content">
                              {it.key.startsWith('reasoning:') ? (reasoningDetail[it.key] ?? '（加载中…）') : it.detail}
                            </pre>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                  {/* 「更多 / 收起」按钮条放在滚动区**外面**：固定在展开区底部，
                      点「再显示 200 条」时不用先滚到底。 */}
                  {c.items.length > COLLAPSED_ROWS ? (
                    <MoreBar
                      total={c.items.length}
                      shown={shownOf(c.key)}
                      page={PAGE_ROWS}
                      canCollapse={shownOf(c.key) > COLLAPSED_ROWS}
                      onMore={() =>
                        setShownRows((prev) => ({
                          ...prev,
                          [c.key]: Math.min(c.items === null ? 0 : c.items.length, shownOf(c.key) + PAGE_ROWS)
                        }))
                      }
                      onCollapse={() => {
                        setShownRows((prev) => ({ ...prev, [c.key]: undefined }))
                        setOpenItem(null)
                      }}
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })}
        </div>
      )}

      {!dna && hasDelta ? (
        <div className="cv-br-note">
          {`增量以${deltaBase === 'step' ? '上一步' : '上一轮最后一步'}为基线；占比按「变化量绝对值之和」为分母。`}
        </div>
      ) : null}
    </div>
  )
}
