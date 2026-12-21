/**
 * 思考随步骤的增添 —— 与「上下文时间线」同格式（步骤/轮次粒度、柱上 hover 读数、轮次徽标）。
 *
 * 数据源：主进程 `chat:context-reasoning-steps`（每步的思考 token，thinking 原文渲染层看不到）。
 *
 * ⚠ 与上下文时间线的口径差异（图例/脚注里必须说清，否则两个图的数对不上会被当成 bug）：
 *   时间线柱高 = 输入；本图柱高 = **输出侧**的思考 token（`p.thinking` 的字符估算），
 *   它从不进请求输入（适配器只发 text）。所以本图不计入上下文占比、也不与时间线柱相加。
 *
 * 设计：
 *   · 柱：每步/每轮的思考 token（紫，与浏览器「推理」行的色一致 = --cv-cat-reasoning）；
 *   · 折线：累计思考 token（右轴）——「随步骤的增添」看的就是这条线越长越快；
 *   · hover：这一根思考多少 / 占累计多少 / 这一步输出多少（有对齐值时）；
 *   · 空态：本会话没有思考文本（关思考 / 旧会话 / 非思考模型）时说明原因，不画假图。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { fmt, fmtAgo, fmtClock } from './vendor/format'
import { BAR_GAP, BAR_W, initialBarWindow, nextBarWindow, windowPads, windowRangeFor } from './vendor/timeline-window'
import { aggregateThinkingByTurn, cumulativeThinking, filterThinkingSteps, type ThinkingStep } from './vendor/thinking'
import { useVisibleBarRange } from './useVisibleBars'

const CHART_H = 112
/** 图体顶部给「×N 步」标签留的空白带（2026-12-18）：标签放到柱顶，就再从柱高里扣掉这一截。 */
const HEAD_H = 13
const PLOT_H = CHART_H - HEAD_H
const AXIS_W = 44
const TURN_LABEL_MAX = 60
/** 思考柱的颜色：与浏览器「推理」那一行同色（--cv-cat-reasoning）。 */
const THINK_COLOR = 'var(--cv-cat-reasoning)'

type Granularity = 'step' | 'turn'

export interface ThinkingChartProps {
  /**
   * 每步的思考 token（来自主进程 chat:context-reasoning-steps）。
   * 传 `undefined` = 还没取到；`[]` = 取到了、本会话没有思考文本。
   */
  steps: ThinkingStep[] | undefined
  /** 副标题里补一句「含压缩前历史」的说明（由调用方给；如「早于时间线可回溯范围」）。 */
  since?: string
}

export function ThinkingChart(props: ThinkingChartProps): ReactElement {
  const [granularity, setGranularity] = useState<Granularity>('step')
  const [hover, setHover] = useState<number | null>(null)
  const [win, setWin] = useState({ from: 0, to: 0 })
  // 「屏蔽没有输出思考内容的步骤」（2026-12-18）：关 = 全部步骤照画（0 思考的柱就是没柱）；
  // 开 = 只留有思考的步骤（步骤粒度直接去掉那几根；轮次粒度按轮聚合后仍然保留「×N 步」= 该轮有思考的步数）。
  const [hideEmpty, setHideEmpty] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const allSteps = useMemo(() => props.steps ?? [], [props.steps])
  const rawAll = useMemo(() => filterThinkingSteps(allSteps, hideEmpty), [allSteps, hideEmpty])
  const hiddenCount = hideEmpty ? allSteps.length - rawAll.length : 0
  const agg = useMemo(
    () => (granularity === 'turn' ? aggregateThinkingByTurn(rawAll) : null),
    [rawAll, granularity]
  )
  const bars = useMemo((): (ThinkingStep & { stepCount?: number })[] => agg ?? rawAll, [agg, rawAll])
  const n = bars.length
  const cum = useMemo(() => cumulativeThinking(bars), [bars])

  const firstAt = rawAll.find((s) => s.at !== undefined)?.at ?? 0
  const lastAt = [...rawAll].reverse().find((s) => s.at !== undefined)?.at ?? 0
  const nowMs = Date.now()

  const recompute = useCallback(
    (el: HTMLDivElement): void => {
      const desired = windowRangeFor(el.scrollLeft, el.clientWidth, n)
      setWin((prev) => nextBarWindow(prev, desired, n))
    },
    [n]
  )

  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const onScroll = (): void => recompute(el)
    const ro = new ResizeObserver(onScroll)
    el.addEventListener('scroll', onScroll, { passive: true })
    ro.observe(el)
    // 首帧滚到最右（最新那几步）：时间线没做这件事（它默认从 1–62 起），但本图看的是「越到后面添得越多」，
    // 打开就落在最早那 65 步等于给人看一段平的线。
    el.scrollLeft = el.scrollWidth
    setWin(initialBarWindow(n))
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [n, recompute])

  // 真正看得见的柱区间（hook 要在下面 `if (n === 0)` 提前 return 之前调）。
  const view = useVisibleBarRange(scrollRef, n)

  const totalThink = cum.length > 0 ? cum[cum.length - 1] : 0

  // 标题行右侧的控件（空态也要有：「隐藏无思考步骤」开着时把全部步骤都滤掉了，得有办法关回去）
  const tools = (
    <div className="cv-tk-tools">
      <span className="cv-tk-grp">
        <button
          type="button"
          className={'cv-tk-btn' + (granularity === 'step' ? ' cv-tk-btn-on' : '')}
          aria-pressed={granularity === 'step'}
          onClick={() => {
            setGranularity('step')
            setHover(null)
          }}
        >
          步骤
        </button>
        <button
          type="button"
          className={'cv-tk-btn' + (granularity === 'turn' ? ' cv-tk-btn-on' : '')}
          aria-pressed={granularity === 'turn'}
          onClick={() => {
            setGranularity('turn')
            setHover(null)
          }}
        >
          轮次
        </button>
      </span>
      <button
        type="button"
        className={'cv-tk-btn cv-tk-toggle' + (hideEmpty ? ' cv-tk-btn-on' : '')}
        aria-pressed={hideEmpty}
        title="只显示有思考内容的步骤：没输出思考的步骤（0 token）不画。轮次粒度下柱上的 ×N 同步变成「有思考的步数」。"
        onClick={() => {
          setHideEmpty((v) => !v)
          setHover(null)
        }}
      >
        隐藏无思考步骤
      </button>
    </div>
  )

  // 空态：没取到数据，或者本会话没有思考文本，或者全被「隐藏无思考步骤」滤掉了
  if (n === 0) {
    return (
      <div className="cv-card cv-tk">
        <div className="cv-card-title cv-tk-head">
          <span className="cv-card-title-text cv-tk-title">思考随步骤的增添</span>
          {props.steps !== undefined && hiddenCount > 0 ? (
            <span className="cv-card-sub cv-tk-sub">{`已隐藏 ${hiddenCount} 个无思考步骤（共 ${allSteps.length} 步）`}</span>
          ) : null}
          {tools}
        </div>
        <div className="cv-tk-empty">
          {props.steps === undefined
            ? '正在取每步的思考量…'
            : hiddenCount > 0
              ? `这 ${hiddenCount} 步都没有输出思考内容，已按「隐藏无思考步骤」滤掉；点一下右上角按钮可恢复显示。`
              : '这个会话还没有思考文本。思考内容只在开启思考的模型上才有（只落盘，供本图统计）。'}
        </div>
      </div>
    )
  }

  const visible = bars.slice(win.from, win.to + 1)
  const pads = windowPads(win.from, win.to, n)
  const pitch = BAR_W + BAR_GAP
  // 柱高用**真正看得见的**那几根里的最大值（2026-12-20 修）：原来用 win（渲染窗口）的最大值，而
  // win 在 n ≤ 240 时就是全部柱 —— 148 轮里只要一根 1.1M 的爆量轮在，其余全被压成 1/50 高
  // （用户截图「显得很矮很矮」）。改用滚动位置算的可见区间 view；view 还没量到时退回 win。
  // 右轴（累计折线）的上限不受影响：仍是 cumWin 的累计，各按各的轴。
  const viewRange = view ?? win
  let visMax = 0
  for (let i = viewRange.from; i <= viewRange.to; i++) {
    const v = bars[i]?.tokens ?? 0
    if (v > visMax) visMax = v
  }
  const tickMax = Math.max(1, visMax)
  const ticks = [tickMax, Math.round(tickMax * 0.75), Math.round(tickMax * 0.5), Math.round(tickMax * 0.25), 0]
  const hoverBar = hover !== null ? bars[hover] : undefined

  // 轮次徽标
  const turnGroups = ((): { turn: number; count: number; from: number; to: number }[] => {
    const out: { turn: number; count: number; from: number; to: number }[] = []
    for (let i = 0; i < bars.length; i++) {
      const t = bars[i].turn
      const last = out.length > 0 ? out[out.length - 1] : null
      if (last !== null && last.turn === t) {
        last.count += 1
        last.to = i
      } else out.push({ turn: t, count: 1, from: i, to: i })
    }
    return out
  })()

  const rangeLabel = `${win.from + 1}–${win.to + 1} / ${n}`

  // 累计折线用**视口内累计**（2026-12-17）：用全量累计时，尾部窗口的线必然贴在 3.4M 那条水平线上
  // （实测几乎看不出在涨，等于没画）。视口内累计 = 从视口最左一根起、每根加自己 —— 每个窗口都能看出斜率。
  const cumBase = win.from > 0 ? cum[win.from - 1] : 0
  const hoverCum = hover !== null ? Math.max(0, (cum[hover] ?? 0) - cumBase) : 0
  const cumWin: number[] = []
  for (let vi = 0; vi < visible.length; vi++) cumWin.push((cum[win.from + vi] ?? 0) - cumBase)
  const cumMax = Math.max(1, cumWin.length > 0 ? cumWin[cumWin.length - 1] : 0)
  const cumTicks = [cumMax, Math.round(cumMax * 0.75), Math.round(cumMax * 0.5), Math.round(cumMax * 0.25), 0]

  // 累计折线的像素坐标（当前视口；直接算像素，不折腾 viewBox）。y 走 PLOT_H：顶部 HEAD_H 留给 ×N 标签。
  const lineW = Math.max(1, visible.length * pitch)
  const pts: { x: number; y: number }[] = []
  for (let vi = 0; vi < visible.length; vi++) {
    pts.push({ x: vi * pitch + BAR_W / 2, y: HEAD_H + PLOT_H - (cumWin[vi] / cumMax) * PLOT_H })
  }

  return (
    <div className="cv-card cv-tk">
      <div className="cv-card-title cv-tk-head">
        <span className="cv-card-title-text cv-tk-title">思考随步骤的增添</span>
        <span
          className="cv-card-sub cv-tk-sub"
          title={
            '柱 = 这一步的思考 token（输出侧）；折线 = 从视口最左一根起累计到这一根' +
            (firstAt > 0 ? `
时间范围：${fmtClock(firstAt, nowMs)} → ${fmtClock(lastAt, nowMs)}（最早 ${fmtAgo(firstAt, nowMs)}）` : '')
          }
        >
          {granularity === 'turn' ? `${n} 轮` : `${n} 步`} · {rangeLabel} · 共 ≈{fmt(totalThink)}
          {hiddenCount > 0 ? ` · 已隐藏 ${hiddenCount} 步` : ''}
          {props.since ? ` · ${props.since}` : ''}
        </span>
        {tools}
      </div>

      <div className="cv-tk-body">
        <div className="cv-tk-axis" style={{ width: AXIS_W }} title="每根柱：该步（该轮）的思考 token">
          {ticks.map((t, i) => (
            <span key={i} style={{ top: `${HEAD_H + (i / (ticks.length - 1)) * PLOT_H}px` }}>
              {fmt(t)}
            </span>
          ))}
        </div>

        <div className="cv-tk-scroll" ref={scrollRef}>
          <div className="cv-tk-grid" style={{ height: CHART_H }}>
            {[0, 25, 50, 75, 100].map((p) => (
              <i key={p} style={{ top: `${HEAD_H + (p / 100) * PLOT_H}px` }} />
            ))}
          </div>

          <div className="cv-tk-track" style={{ paddingLeft: pads.left, paddingRight: pads.right, height: CHART_H }}>
            {/* 累计思考曲线（右轴 0..total） */}
            {pts.length > 1 ? (
              <svg
                className="cv-tk-line"
                style={{ left: pads.left }}
                width={lineW}
                height={CHART_H}
                viewBox={`0 0 ${lineW} ${CHART_H}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <polyline points={pts.map((p) => `${p.x},${p.y}`).join(' ')} vectorEffect="non-scaling-stroke" />
                {pts.map((p, i) => (
                  <circle key={i} cx={p.x} cy={p.y} r={1.8} vectorEffect="non-scaling-stroke" />
                ))}
              </svg>
            ) : null}

            {visible.map((b, vi) => {
              const idx = win.from + vi
              const on = hover === idx
              // 柱高改画在 PLOT_H（顶部 13px 留给 ×N 标签），标签贴柱顶上方（见 .cv-tk-count）
              const h = Math.max(0, (b.tokens / tickMax) * PLOT_H)
              const prevTurn = idx > 0 ? bars[idx - 1].turn : b.turn
              return (
                <div
                  key={idx}
                  className={'cv-tk-bar' + (on ? ' cv-tk-bar-on' : '') + (prevTurn !== b.turn ? ' cv-tk-bar-turnstart' : '')}
                  style={{ width: BAR_W, marginRight: BAR_GAP }}
                  onMouseEnter={() => setHover(idx)}
                  onMouseLeave={() => setHover(null)}
                >
                  {h > 0 ? <div className="cv-tk-seg" style={{ height: `${h}px`, background: THINK_COLOR } as CSSProperties} /> : null}
                  {b.stepCount !== undefined && b.stepCount > 1 ? (
                    <span className="cv-tk-count" style={{ bottom: `${h + 1}px` }}>{`×${b.stepCount}`}</span>
                  ) : null}
                </div>
              )
            })}
          </div>

          {n <= TURN_LABEL_MAX ? (
            <div className="cv-tk-turns" style={{ paddingLeft: pads.left, paddingRight: pads.right }}>
              {turnGroups.map((g) => {
                if (g.to < win.from || g.from > win.to) return null
                const left = Math.max(g.from, win.from)
                const right = Math.min(g.to, win.to)
                return (
                  <span
                    key={g.turn}
                    className="cv-tk-turn"
                    style={{ width: (right - left + 1) * pitch - BAR_GAP }}
                    title={`第 ${g.turn} 轮（${g.count} ${granularity === 'turn' ? '轮' : '步'}）`}
                  >
                    {`T${g.turn}`}
                  </span>
                )
              })}
            </div>
          ) : null}
        </div>

        {/* 右轴：累计思考的四分位刻度（与时间线的右轴同款）；没有它，「累计思考」那条线读不出数 */}
        <div className="cv-tk-axis cv-tk-axis-r" style={{ width: AXIS_W }} title="视口内累计思考 token（从视口最左这一根起累加到这一根）">
          {cumTicks.map((t, i) => (
            <span key={i} style={{ top: `${HEAD_H + (i / 4) * PLOT_H}px` }}>
              {fmt(t)}
            </span>
          ))}
        </div>

        {hoverBar !== undefined ? (
          <div className="cv-tk-tip">
            <b>{granularity === 'turn' && hoverBar.stepCount !== undefined ? `第 ${hoverBar.turn} 轮（${hoverBar.stepCount} 步）` : `第 ${hoverBar.turn} 轮 · 第 ${hoverBar.step} 步`}</b>
            {hoverBar.at !== undefined ? (
              <span className="cv-tk-tip-time">{`${fmtClock(hoverBar.at, nowMs)}（${fmtAgo(hoverBar.at, nowMs)}）`}</span>
            ) : null}
            <span title={granularity === 'turn' ? '该轮各步思考 token 之和' : '这一步的思考 token（输出侧，字符估算）'}>
              {`思考 ≈${fmt(hoverBar.tokens)}`}
            </span>
            <span title="视口内累计：从视口最左这一根起累加到这一根的思考总量（全量累计 ≈${fmt(totalThink)}）">{`视口内累计 ≈${fmt(hoverCum)}`}</span>
            {hoverBar.output !== undefined ? (
              <span title="这一步的输出 token（requestLog.output，含思考）">{`输出 ${fmt(hoverBar.output)}`}</span>
            ) : null}
            <span className="cv-tk-tip-note">思考不计入输入</span>
          </div>
        ) : null}
      </div>

      <div className="cv-tk-legend">
        <span className="cv-tk-lc">
          <i style={{ background: THINK_COLOR }} />
          每步思考 token
        </span>
        <span className="cv-tk-lc cv-tk-lc-line">
          <i className="cv-tk-sw" />
          视口内累计（右轴）
        </span>
        <span className="cv-tk-note">
          思考是输出侧的 token（p.thinking 的字符估算），从不进请求输入（适配器只发 text）；所以它不计入「当前上下文」的占比，也不与时间线的柱相加。
        </span>
      </div>
    </div>
  )
}
