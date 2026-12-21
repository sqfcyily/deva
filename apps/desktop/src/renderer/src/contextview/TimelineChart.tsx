/**
 * 上下文时间线 —— 逐请求堆叠柱 + 右侧指标曲线（耗时 / 速度 / 缓存命中）。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `client/components/timelineChart.tsx`（32 KB）。
 *
 * **本次照 DSH 版式重做的部分（2026-12-15）**
 *   · 标题行：`上下文时间线` + `自适应` / `总览` 开关 + `耗时 ▾` 指标下拉；
 *   · 紧随其后一排：`步骤 | 轮次`（黑底当前态）+ `全量 | 增量`，与 DSH 一样排在标题栏右侧；
 *   · 右侧 Y 轴：指标四分位刻度（`0 / 25% / 50% / 75% / 100%`），与 DSH 的 `lc-axis-r` 一致；
 *   · 曲线：SVG polyline + 单点圆（见 `vendor/timeline.ts` 的 `metricSegments`）；
 *   · 柱下补一行轮次徽标（`T1 / T2 …`），与 DSH 的 `lc-turns` 一致；轮次粒度下柱上标 `×N 步`。
 *
 * **做不了的两项（如实说，不硬做）**
 *   · **DNA 模式**（DSH 时间线的「DNA 模式」把每一步的上下文拆成按读取顺序的色带）：
 *     它依赖 `Assembled` 全量节点（逐条消息/逐个工具定义都知道当时装了什么）。Deva 的
 *     `requestLog` 只有总量、`lastPromptParts` 只有最近一份 ⇒ 历史步的七类只能按当前比例摊
 *     （本项目的推算值）。画成 DNA 色带等于把估算当实测，比不画更糟，故不做。
 *   · 「耗时最长的一轮 / 最长的一步」这类里程碑竖标：同一原因（需要逐请求真实分项），未做。
 *     本图保留「轮次分隔底纹 + 压缩触发参考线」。
 *
 * **保留的上游最值得抄的两条**：
 *   ① Delta 用 churn（Σ|各类差值|）当柱高、net 当读数 —— 一次压缩里「移走 10 万、加回 3 万」
 *      不会被净差值掩盖成「只涨了 3 万」；
 *   ② 柱宽 14px + 间距 2px、图高 112px 这组数字是按「一屏能放下、又不糊成一团」调出来的。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { CATS, catLabel, reasoningSplit } from './vendor/categories'
import {
  aggregateByTurn,
  barsOf,
  deltaOf,
  maximaOf,
  metricMaxOf,
  metricSegments,
  metricValueOf,
  METRIC_LABEL,
  type RequestLogLike,
  type TimelineBar,
  type TimelineMetric
} from './vendor/timeline'
import { BAR_GAP, BAR_W, initialBarWindow, nextBarWindow, windowPads, windowRangeFor } from './vendor/timeline-window'
import { fmt, fmtAgo, fmtClock } from './vendor/format'
import { foldMessages } from './vendor/tokens'
import { useVisibleBarRange } from './useVisibleBars'

const CHART_H = 112
const AXIS_W = 44
/** 轮次徽标最多画多少格；超过就不画（200 步 = 200 个标签，会挤成一团）。 */
const TURN_LABEL_MAX = 60

interface Props {
  /** 会话的 requestLog（最旧在前）。 */
  log: RequestLogLike[]
  /** 会话当前的 parts（三项已缩放）。 */
  real: { system: number; tools: number; messages: number } | undefined
  /**
   * 消息五类分项（主进程算好）。**必传**，不再在渲染层遍历 messages。
   *
   * 原来这里收整个 `messages` 数组并调 `foldMessages`，`useMemo` 依赖它 —— 而 messages 在流式时
   * **每帧都变** ⇒ 每帧重算一遍全部消息（实测 4~10 ms/帧）。现在依赖换成稳定的五类分项对象。
   */
  mix: { user: number; inject: number; skill: number; assistant: number; tool: number; reasoning?: number } | undefined
  /** 旧会话没有 mix 时的兜底消息（只在 mix 缺失时使用）。 */
  messages?: Parameters<typeof foldMessages>[0]
  /** 当前压缩触发线（画一条参考线）。 */
  compactAt?: number
  /**
   * 压缩记录（2026-12-17 新增）：给「跨过压缩」的那根柱标一个断崖标记与一句解释，
   * 否则「净变化 −366.3k」看起来像算错了（用户截图问的正是这个）。
   */
  compactions?: readonly { at: number; before?: number | null; after?: number | null }[]
  /**
   * 「这一步是会话的第几轮」（2026-12-20 补）：`思考随步骤的增添` 的轮次用的是**全史**轮号
   * （含压缩前历史，如 329 轮），而本图的 `barsOf` 只能从 requestLog 里数「最近这 1000 条里的第几轮」
   * （从 1 开始，如 1..35）—— 两张图并排时轮号对不上（用户截图问的）。这里是「请求时刻 at → 全局轮次」
   * 的映射（由调用方从 `chat:context-reasoning-steps` 的 steps 里取 at→turn），有就整张图统一成全局轮号。
   */
  turnOfAt?: ReadonlyMap<number, number>
}

type Granularity = 'step' | 'turn'

const METRICS: readonly TimelineMetric[] = ['duration', 'tps', 'cache', 'none']
const METRIC_TIP: Record<TimelineMetric, string> = {
  duration: '每根柱的耗时（步骤 = 该步；轮次 = 该轮各步之和）',
  tps: '每根柱的解码速度（token/秒；短跨度时是整步平均）',
  cache: '每根柱的缓存命中率（缓存读取 ÷ 输入总量）',
  none: '不画右侧曲线'
}

/** 耗时的显示（毫秒 → ms / s / 分）。 */
function fmtDuration(ms: number): string {
  if (!(ms > 0)) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${Math.round(ms / 100) / 10}s`
  return `${Math.round(ms / 6000) / 10}分`
}

function metricLabelOf(metric: TimelineMetric, value: number): string {
  if (metric === 'duration') return fmtDuration(value)
  if (metric === 'cache') return `${Math.round(value)}%`
  return fmt(value)
}

export function TimelineChart(props: Props): ReactElement {
  const [granularity, setGranularity] = useState<Granularity>('step')
  const [delta, setDelta] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const [win, setWin] = useState({ from: 0, to: 0 })
  // 「自适应」默认开（2026-12-20）：柱高按**当前视口内**最高的那根顶满，滚动时随之变化。
  // 原来是默认关（用全量最大值），1000 条记录里只要有一根特别高（例：压缩前 599.5k），
  // 其它柱就全被压短（用户截图：柱顶只到 599.5k 格子的 60%）。
  const [adaptive, setAdaptive] = useState(true)
  const [overview, setOverview] = useState(false)
  const [metric, setMetric] = useState<TimelineMetric>('duration')
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const raw = useMemo(() => {
    // 优先用主进程算好的五类分项（O(1)）；只有旧会话没有 mix 时才退回遍历 messages。
    const folded = props.mix
      ? {
          system: 0,
          tools: 0,
          user: props.mix.user,
          inject: props.mix.inject,
          skill: props.mix.skill,
          assistant: props.mix.assistant,
          tool: props.mix.tool,
          // 推理只算真的回传进上下文的那部分（2026-12-18：计不计入跟着「轮次内保留思考」开关走）
          reasoning: reasoningSplit(props.mix).billed
        }
      : foldMessages(props.messages ?? [])
    return barsOf(props.log, props.real, folded, props.compactions)
  }, [props.log, props.real, props.mix, props.messages, props.compactions])

  // 轮次号统一成「全史轮次」（2026-12-20）：`barsOf` 数的 turn 是「requestLog 里的第几轮」（从 1 起），
  // 而思考图用的是全史轮次（含压缩前历史，如 329 轮）→ 两张图并排时轮号对不上（1..35 vs 1..329）。
  // 调用方给了 at→全史轮次（来自 chat:context-reasoning-steps 的尾部对齐）就换号。
  // 对齐是会「只对得上一段」的（实测本会话 1000 条里 994 条对上，最早 5 条那组没对上）：没对上的
  // 那条沿用「前一条的轮次」；开头的未对齐段用「后面第一个映射到的轮次 − 1」（不让它和下一轮并成一轮）。
  const rawT = useMemo(() => {
    const map = props.turnOfAt
    if (map === undefined || map.size === 0 || raw.length === 0) return raw
    // nextTurn[i] = 从 i 往后第一个「有映射」的轮次
    const nextTurn: (number | null)[] = new Array(raw.length).fill(null)
    let nxt: number | null = null
    for (let i = raw.length - 1; i >= 0; i--) {
      const t = map.get(raw[i].at)
      if (t !== undefined) nxt = t
      nextTurn[i] = nxt
    }
    if (nextTurn[0] === null) return raw
    let last: number | null = null
    return raw.map((b, i) => {
      const t = map.get(b.at)
      let turn: number
      if (t !== undefined) turn = t
      else if (last !== null) turn = last
      else turn = (nextTurn[i] ?? 1) - 1
      last = turn
      return turn === b.turn ? b : { ...b, turn }
    })
  }, [raw, props.turnOfAt])

  // ⚠ 顺序是「先按轮聚合 → 再对合并后的各轮求差」（2026-12-17 修）。
  // 原来是「先逐步求差 → 再按轮合并」：合并时 `{...b}` 留下的是该轮最后一步的差值，
  // 于是轮次粒度的「净变化」变成「末步 − 前一步」（实测第 3 轮 75 步只显示 +178），
  // 而不是「这一轮相对上一轮净增多少」。DSH 的 delta 也是作用在 displayRequests（已聚合）上的。
  const agg = useMemo(
    () => (granularity === 'turn' ? (aggregateByTurn(rawT) as (TimelineBar & { stepCount?: number })[]) : null),
    [rawT, granularity]
  )
  type BarEx = TimelineBar & { stepCount?: number }
  const bars = useMemo((): BarEx[] => {
    if (agg !== null) return delta ? (deltaOf(agg) as BarEx[]) : agg
    return delta ? deltaOf(rawT) : rawT
  }, [agg, rawT, delta])
  const n = bars.length

  /** 压缩说明：「含压缩 476.7k → 181.4k」（取该柱时刻之前最近的一次压缩）。 */
  const compactTextOf = (at: number): string => {
    const list = props.compactions ?? []
    let pick: { at: number; before?: number | null; after?: number | null } | null = null
    for (const c of list) if (c.at <= at && (pick === null || c.at > pick.at)) pick = c
    if (pick === null) return '含压缩'
    const b = pick.before
    const a = pick.after
    if (typeof b === 'number' && typeof a === 'number') return `含压缩 ${fmt(b)} → ${fmt(a)}`
    return '含压缩'
  }

  // 时间范围（2026-12-17 新增）：这些柱是什么时候的 —— requestLog 只留最近 REQUEST_LOG_LIMIT 条，
  // 面板上必须让用户看得出「统计的是哪段时间、最早那条多久之前」。
  const firstAt = raw.length > 0 ? raw[0].at : 0
  const lastAt = raw.length > 0 ? raw[raw.length - 1].at : 0
  const nowMs = Date.now()

  // 窗口化：滚动时只重算可见区、带 8 根滞回。「总览」模式必须把所有柱子同时铺开
  // （窗口化会把两侧的柱切掉），故直接给全量窗口。
  const recompute = useCallback(
    (el: HTMLDivElement): void => {
      if (overview) {
        setWin((prev) => (prev.from === 0 && prev.to === n - 1 ? prev : { from: 0, to: Math.max(0, n - 1) }))
        return
      }
      const desired = windowRangeFor(el.scrollLeft, el.clientWidth, n)
      setWin((prev) => nextBarWindow(prev, desired, n))
    },
    [n, overview]
  )

  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const onScroll = (): void => recompute(el)
    const ro = new ResizeObserver(onScroll)
    el.addEventListener('scroll', onScroll, { passive: true })
    ro.observe(el)
    // 首帧停在「最新的那几根柱」上（DSH 的 initialBarWindow 就是这个语义）；之后再按滚动位置算。
    setWin(overview ? { from: 0, to: Math.max(0, n - 1) } : initialBarWindow(n))
    // ★ 还要把滚动条也拨到最右（2026-12-20 补）：上面只是把**渲染窗口**设成了最新的那几根，
    //   但容器的 scrollLeft 还停在 0 —— 一打开看到的是最老的开头，要自己滑到最右才看到新的。
    //   思考图一直有这句（el.scrollLeft = el.scrollWidth），本图漏了。「总览」不滚动（全部铺满）。
    if (!overview) el.scrollLeft = el.scrollWidth
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [n, overview, recompute])

  // 真正看得见的柱区间（2026-12-20）：不是渲染窗口 win —— win 带两侧 36 根 overscan、n ≤ 240 时还是全量，
  // 拿它的最大值当上限等于没「自适应」。这里用滚动位置算。hook 必须在下面的提前 return 之前调。
  const view = useVisibleBarRange(scrollRef, n)

  if (n === 0) {
    return (
      <div className="cv-card cv-tl">
        <div className="cv-card-title cv-tl-head">
          <span className="cv-card-title-text cv-tl-title">上下文时间线</span>
          <TimelineControls
            granularity={granularity}
            onGranularity={setGranularity}
            delta={delta}
            onDelta={setDelta}
            adaptive={adaptive}
            onAdaptive={setAdaptive}
            overview={overview}
            onOverview={setOverview}
            metric={metric}
            onMetric={setMetric}
            disabled
          />
        </div>
        <div className="cv-tl-empty">
          这个会话还没有逐请求用量记录。跑一轮对话后就会出现（每条记录 = 一次模型请求）。
        </div>
      </div>
    )
  }

  const visible = bars.slice(win.from, win.to + 1)
  const pads = windowPads(win.from, win.to, n)
  // 「总览」把全部柱铺进一屏（无横向滚动）→ 整屏即视口。
  const fitRange = overview ? { from: 0, to: n - 1 } : (view ?? win)

  // 柱高上限：总量取最大 total、增量取最大正增量。
  // **自适应**：上限换成「当前视口内的最大值」（DSH 的 adaptive：按可视范围重缩放，滚动时随之变化）。
  let max = maximaOf(bars, delta)
  if (adaptive) {
    let visMax = 0
    for (let i = fitRange.from; i <= fitRange.to; i++) {
      const b = bars[i]
      if (b === undefined) continue
      if (delta) {
        let up = 0
        for (const c of CATS) {
          const d = b.parts[c.key] ?? 0
          if (d > 0) up += d
        }
        if (up > visMax) visMax = up
      } else if (b.total > visMax) visMax = b.total
    }
    if (visMax > 0) max = visMax
  }

  // 右轴指标上限：默认全局最大（缓存命中率固定 100%）；自适应时同样换成视口内最大。
  let metricMax = metricMaxOf(bars, metric)
  if (adaptive && metric !== 'cache' && metric !== 'none') {
    let visMetricMax: number | null = null
    for (let i = fitRange.from; i <= fitRange.to; i++) {
      const b = bars[i]
      if (b === undefined) continue
      const v = metricValueOf(b, metric)
      if (v === null) continue
      if (visMetricMax === null || v > visMetricMax) visMetricMax = v
    }
    if (visMetricMax !== null) metricMax = visMetricMax
  }

  const pitch = BAR_W + BAR_GAP
  const fit = overview
  // 曲线坐标：以「视口内第 0 根柱的左边」为原点，横坐标 = (i − win.from) × 柱距 + 半个柱宽。
  const viewW = Math.max(1, visible.length * pitch)
  const curve = metricSegments(bars, metric, pitch, BAR_W, CHART_H, metricMax, win.from, win.to)
  const curvePoints = (pts: string): string =>
    pts
      .split(' ')
      .map((p) => {
        const [x, y] = p.split(',')
        return `${Number(x) - win.from * pitch},${y}`
      })
      .join(' ')
  /** 总览模式把「像素 x」换算成「柱序号」（metricSegments 给出的 x 是 i×pitch + 柱宽/2）。 */
  const indexOfX = (x: number): number => Math.floor(x / pitch)

  const ticks = [max, Math.round(max * 0.75), Math.round(max * 0.5), Math.round(max * 0.25), 0]
  const metricTicks =
    metricMax === null || metric === 'none' ? [] : [metricMax, Math.round((metricMax * 3) / 4), Math.round(metricMax / 2), Math.round(metricMax / 4), 0]

  const hoverBar = hover !== null ? bars[hover] : undefined
  // 只有「步骤」粒度下 hover 索引与 raw 才是同一根（轮次粒度下 bars 是合并后的，raw 是步，对不上）。
  // 轮次粒度下不显示 tps / 首字 / 本步这些**单步**字段（它们只代表末步，正是这次报错的来源）。
  const hoverStep: TimelineBar | undefined =
    granularity === 'step' && hover !== null ? raw[Math.min(raw.length - 1, hover)] : undefined

  // 轮次徽标：每轮一格、宽度 = 该轮的柱数 × 柱距（与 DSH 的 lc-turns 一致）。
  const turnGroups = useMemo((): { turn: number; count: number; from: number; to: number }[] => {
    const out: { turn: number; count: number; from: number; to: number }[] = []
    for (let i = 0; i < bars.length; i++) {
      const t = bars[i].turn
      const last = out.length > 0 ? out[out.length - 1] : null
      if (last !== null && last.turn === t) {
        last.count += 1
        last.to = i
      } else {
        out.push({ turn: t, count: 1, from: i, to: i })
      }
    }
    return out
  }, [bars])

  const rangeLabel = `${win.from + 1}–${win.to + 1} / ${n}`
  // 轮次粒度下的区间：换了「全史轮次」之后，位置号（1–35）和轮次号（266–302）不是一回事，
  // 写「第 266–302 轮」才不会跟思考图的「第 329 轮」对不上（2026-12-20）。
  const turnRangeLabel =
    bars.length > 0
      ? `第 ${bars[Math.min(win.from, bars.length - 1)].turn}–${bars[Math.min(win.to, bars.length - 1)].turn} 轮`
      : ''

  return (
    <div className="cv-card cv-tl">
      <div className="cv-card-title cv-tl-head">
        <span className="cv-card-title-text cv-tl-title">上下文时间线</span>
        <span className="cv-card-sub cv-tl-sub" title="当前视口内的柱序号 / 总柱数；后面是这批记录的时间范围">
          {granularity === 'turn' ? `${n} 轮 · ${turnRangeLabel}` : `${n} 次请求 · ${rangeLabel}`}
          {firstAt > 0
            ? ` · ${fmtClock(firstAt, nowMs)} → ${fmtClock(lastAt, nowMs)}（最早 ${fmtAgo(firstAt, nowMs)}）`
            : ''}
        </span>
        <TimelineControls
          granularity={granularity}
          onGranularity={(g) => {
            setGranularity(g)
            setHover(null)
          }}
          delta={delta}
          onDelta={(d) => {
            setDelta(d)
            setHover(null)
          }}
          adaptive={adaptive}
          onAdaptive={(on) => {
            setAdaptive(on)
            if (on) setOverview(false)
          }}
          overview={overview}
          onOverview={(on) => {
            setOverview(on)
            if (on) setAdaptive(false)
          }}
          metric={metric}
          onMetric={setMetric}
        />
      </div>

      <div className="cv-tl-body">
        {/* 左轴：提示词总量 */}
        <div className="cv-tl-axis" style={{ width: AXIS_W }}>
          {ticks.map((t, i) => (
            <span key={i} style={{ top: `${(i / (ticks.length - 1)) * 100}%` }}>
              {fmt(t)}
            </span>
          ))}
        </div>

        <div className="cv-tl-scroll" ref={scrollRef}>
          {/* 四条虚线网格 + 底部零轴 */}
          <div className="cv-tl-grid" style={{ height: CHART_H }}>
            {[0, 25, 50, 75, 100].map((p) => (
              <i key={p} style={{ top: `${p}%` }} />
            ))}
          </div>

          <div
            className={'cv-tl-track' + (fit ? ' cv-tl-track-fit' : '')}
            style={{ paddingLeft: pads.left, paddingRight: pads.right, height: CHART_H }}
          >
            {/* 指标曲线：贴着柱子内容区（左 = 左 pad），与柱中心对齐。
                总览模式下柱宽是弹性的（等分铺满），故曲线的 viewBox 用「柱数」为单位、
                preserveAspectRatio='none' 让它跟柱子一起横向缩放；vector-effect 保证描边不被拉粗。 */}
            {metric !== 'none' && (curve.runs.length > 0 || curve.dots.length > 0) ? (
              <svg
                className="cv-tl-curve"
                style={{ left: fit ? 0 : pads.left }}
                width={fit ? '100%' : viewW}
                height={CHART_H}
                viewBox={fit ? `0 0 ${Math.max(1, visible.length)} ${CHART_H}` : `0 0 ${viewW} ${CHART_H}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {curve.runs.map((pts, i) => (
                  <polyline
                    key={i}
                    points={
                      fit
                        ? pts
                            .split(' ')
                            .map((p) => {
                              const [x, y] = p.split(',')
                              // 总览：x 从「像素」换算成「柱序号」（柱中心 = i + 0.5）。
                              return `${indexOfX(Number(x)) + 0.5},${y}`
                            })
                            .join(' ')
                        : curvePoints(pts)
                    }
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                {curve.dots.map((p, i) => {
                  const [x, y] = p
                  return (
                    <circle
                      key={i}
                      cx={fit ? indexOfX(Number(x)) + 0.5 : x - win.from * pitch}
                      cy={y}
                      r={1.8}
                      vectorEffect="non-scaling-stroke"
                    />
                  )
                })}
              </svg>
            ) : null}

            {visible.map((b, vi) => {
              const idx = win.from + vi
              const on = hover === idx
              const prevTurn = idx > 0 ? bars[idx - 1].turn : b.turn
              const turnStart = prevTurn !== b.turn
              const stepCount = b.stepCount
              // 堆叠：从下往上按 CATS 顺序累加高度；Delta 模式只画正值（负值在下面的读数里体现）。
              let acc = 0
              return (
                <div
                  key={b.seq}
                  className={
                    'cv-tl-bar' +
                    (on ? ' cv-tl-bar-on' : '') +
                    (turnStart ? ' cv-tl-bar-turnstart' : '') +
                    (b.estimated ? ' cv-tl-bar-est' : '')
                  }
                  style={fit ? { flex: '1 1 0', minWidth: 0 } : { width: BAR_W, marginRight: BAR_GAP }}
                  onMouseEnter={() => setHover(idx)}
                  onMouseLeave={() => setHover(null)}
                >
                  {CATS.map((c) => {
                    const v = b.parts[c.key] ?? 0
                    if (delta && v <= 0) return null
                    const h = Math.max(0, (Math.abs(v) / max) * CHART_H)
                    if (h === 0) return null
                    const seg = (
                      <div
                        key={c.key}
                        className="cv-tl-seg"
                        style={{ height: `${h}px`, bottom: delta ? 0 : `${acc}px`, background: c.color } as CSSProperties}
                      />
                    )
                    if (!delta) acc += h
                    return seg
                  })}
                  {props.compactAt !== undefined && props.compactAt > 0 ? (
                    <div className="cv-tl-compact" style={{ bottom: `${Math.min(100, (props.compactAt / max) * 100)}%` }} />
                  ) : null}
                  {stepCount !== undefined && stepCount > 1 ? <span className="cv-tl-steps">{`×${stepCount}`}</span> : null}
                  {b.compacted === true ? (
                    <span className="cv-tl-compactmark" title="含上下文压缩：这一步之前的 input 被压掉一大截（断崖）">
                      ⏶
                    </span>
                  ) : null}
                </div>
              )
            })}
          </div>

          {/* 轮次徽标（DSH 的 .lc-turns）：每轮一格。视口外的轮次也按同样的柱距偏移。 */}
          {n <= TURN_LABEL_MAX ? (
            <div
              className={'cv-tl-turns' + (fit ? ' cv-tl-turns-fit' : '')}
              style={fit ? undefined : { paddingLeft: pads.left, paddingRight: pads.right }}
            >
              {turnGroups.map((g) => {
                // 视口外的轮次不画；只画与当前视口有交叠的那些轮。
                if (g.to < win.from || g.from > win.to) return null
                const left = Math.max(g.from, win.from)
                const right = Math.min(g.to, win.to)
                return (
                  <span
                    key={g.turn}
                    className="cv-tl-turn"
                    style={
                      fit
                        ? { flex: `${right - left + 1} 1 0`, minWidth: 0 }
                        : { width: (right - left + 1) * pitch - BAR_GAP }
                    }
                    title={`第 ${g.turn} 轮（${g.count} ${granularity === 'turn' ? '轮' : '步'}）`}
                  >
                    {`T${g.turn}`}
                  </span>
                )
              })}
            </div>
          ) : null}
        </div>

        {/* 右轴：指标四分位（DSH 的 lc-axis-r）；无指标时不画 */}
        {metric !== 'none' && metricTicks.length > 0 ? (
          <div className="cv-tl-axis cv-tl-axis-r" style={{ width: AXIS_W }} title={METRIC_TIP[metric]}>
            {metricTicks.map((t, i) => (
              <span key={i} style={{ top: `${(i / (metricTicks.length - 1)) * 100}%` }}>
                {metricLabelOf(metric, t)}
              </span>
            ))}
          </div>
        ) : null}
        {hoverBar !== undefined ? (
          <div className="cv-tl-tip">
            <b>
              {granularity === 'turn' && hoverBar.stepCount !== undefined
                ? `第 ${hoverBar.turn} 轮（${hoverBar.stepCount} 步）`
                : `第 ${hoverBar.turn} 轮 · 第 ${hoverBar.step} 步`}
            </b>
            {Number.isFinite(hoverBar.at) && hoverBar.at > 0 ? (
              <span className="cv-tl-tip-time">{`${fmtClock(hoverBar.at, nowMs)}（${fmtAgo(hoverBar.at, nowMs)}）`}</span>
            ) : null}
            {delta ? (
              <span title={granularity === 'turn' ? '这一轮结束时的上下文体量 − 上一轮结束时的体量' : '这一步 vs 上一步'}>
                {`${granularity === 'turn' ? '净变化' : '净变化'} ${(hoverBar as TimelineBar & { net?: number }).net! > 0 ? '+' : ''}${fmt((hoverBar as TimelineBar & { net?: number }).net ?? 0)}`}
              </span>
            ) : (
              <span title={granularity === 'turn' ? '这一轮最后一步时的上下文总量' : '这一步的输入 token'}>
                {`输入 ${fmt(hoverBar.total)}`}
              </span>
            )}
            <span title={granularity === 'turn' ? '该轮各步输出之和' : '这一步的输出 token'}>
              {`${granularity === 'turn' ? '输出合计' : '输出'} ${fmt(hoverBar.output)}`}
            </span>
            {hoverBar.cacheRead > 0 ? <span>{`缓存命中 ${fmt(hoverBar.cacheRead)}`}</span> : null}
            {granularity === 'step' && hoverStep?.tps !== undefined ? <span>{`${hoverStep.tps} tok/s`}</span> : null}
            {granularity === 'step' && hoverStep?.ttft !== undefined ? <span>{`首字 ${Math.round(hoverStep.ttft / 100) / 10}s`}</span> : null}
            {granularity === 'step' && hoverStep?.stepMs !== undefined ? <span>{`本步 ${Math.round(hoverStep.stepMs / 100) / 10}s`}</span> : null}
            {granularity === 'turn' && hoverBar.stepMs !== undefined ? (
              <span title="该轮各步耗时之和">{`该轮总耗时 ${fmtDuration(hoverBar.stepMs)}`}</span>
            ) : null}
            {metric !== 'none' &&
            metricValueOf(hoverBar, metric) !== null &&
            !(metric === 'duration' && granularity === 'turn' && hoverBar.stepMs !== undefined) ? (
              <span>{`${METRIC_LABEL[metric]} ${metricLabelOf(metric, metricValueOf(hoverBar, metric) ?? 0)}`}</span>
            ) : null}
            {hoverBar.estimated ? <span className="cv-tl-tip-note">该步的七类构成为推算值</span> : null}
            {hoverBar.compacted ? (
              <span className="cv-tl-tip-compact" title="这一步之前发生过上下文压缩：input 会一下砍掉一大截，所以「净变化」是负的、且幅度很大——不是算错">
                {compactTextOf(hoverBar.at)}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="cv-tl-legend">
        {/* 推理这一格：只有它真的进了上下文（mix.reasoning > 0，见 categories.ts 的 billedCats）才摆；
            不计入时摆一条永远没有柱段的图例像坏了（2026-12-17）。 */}
        {CATS.filter((c) => c.key !== 'reasoning' || reasoningSplit(props.mix).billed > 0).map((c) => (
          <span key={c.key} className="cv-tl-lc">
            <i style={{ background: c.color }} />
            {catLabel(c.key)}
          </span>
        ))}
        {metric !== 'none' ? (
          <span className="cv-tl-lc cv-tl-lc-metric">
            <i className="cv-tl-line" />
            {`${METRIC_LABEL[metric]}曲线（右轴）`}
          </span>
        ) : null}
      </div>
    </div>
  )
}

interface ControlsProps {
  granularity: Granularity
  onGranularity: (g: Granularity) => void
  delta: boolean
  onDelta: (d: boolean) => void
  adaptive: boolean
  onAdaptive: (on: boolean) => void
  overview: boolean
  onOverview: (on: boolean) => void
  metric: TimelineMetric
  onMetric: (m: TimelineMetric) => void
  disabled?: boolean
}

/** 标题栏右侧那一排控件（顺序照 DSH：自适应 / 总览 | 指标 ▾ | 步骤 轮次 | 全量 增量）。 */
function TimelineControls(props: ControlsProps): ReactElement {
  const dis = props.disabled === true
  return (
    <div className="cv-tl-tools">
      <div className="cv-tl-grp" role="group">
        <button
          type="button"
          className={'cv-tl-btn' + (props.adaptive ? ' cv-tl-btn-on' : '')}
          aria-pressed={props.adaptive}
          disabled={dis}
          title="按当前可视范围内的柱子重新缩放高度（默认开：最高的那根顶满，滚动时随之变化）；关掉则按全部记录的全局最大值"
          onClick={() => props.onAdaptive(!props.adaptive)}
        >
          自适应
        </button>
        <button
          type="button"
          className={'cv-tl-btn' + (props.overview ? ' cv-tl-btn-on' : '')}
          aria-pressed={props.overview}
          disabled={dis}
          title="把全部步骤 / 轮次铺满当前可视宽度（单柱变窄，不再横向滚动）；与自适应互斥"
          onClick={() => props.onOverview(!props.overview)}
        >
          总览
        </button>
      </div>
      <select
        className="cv-tl-pick"
        aria-label="右侧曲线指标"
        disabled={dis}
        value={props.metric}
        title={METRIC_TIP[props.metric]}
        onChange={(e) => props.onMetric(e.target.value as TimelineMetric)}
      >
        {METRICS.map((m) => (
          <option key={m} value={m} title={METRIC_TIP[m]}>
            {m === 'none' ? '不画曲线' : `${METRIC_LABEL[m]} ▾`}
          </option>
        ))}
      </select>
      <div className="cv-tl-grp" role="group">
        <button
          type="button"
          className={'cv-tl-btn' + (props.granularity === 'step' ? ' cv-tl-btn-on' : '')}
          aria-pressed={props.granularity === 'step'}
          disabled={dis}
          onClick={() => props.onGranularity('step')}
        >
          步骤
        </button>
        <button
          type="button"
          className={'cv-tl-btn' + (props.granularity === 'turn' ? ' cv-tl-btn-on' : '')}
          aria-pressed={props.granularity === 'turn'}
          disabled={dis}
          onClick={() => props.onGranularity('turn')}
        >
          轮次
        </button>
      </div>
      <div className="cv-tl-grp" role="group">
        <button
          type="button"
          className={'cv-tl-btn' + (props.delta ? '' : ' cv-tl-btn-on')}
          aria-pressed={!props.delta}
          disabled={dis}
          onClick={() => props.onDelta(false)}
        >
          全量
        </button>
        <button
          type="button"
          className={'cv-tl-btn' + (props.delta ? ' cv-tl-btn-on' : '')}
          aria-pressed={props.delta}
          disabled={dis}
          onClick={() => props.onDelta(true)}
        >
          增量
        </button>
      </div>
    </div>
  )
}
