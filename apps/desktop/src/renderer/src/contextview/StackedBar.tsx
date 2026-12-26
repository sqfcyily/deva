/**
 * 六/七色堆叠条 —— 上下文构成的可视化主体。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）的 `client/components/stackedBar.tsx`。
 * **已修改**：① 去掉 `ViewKit`（t/fmt/catLabel 三件套）改成直接 import 本地实现；
 * ② 去掉 `TipBubble` 独立的定位组件，气泡逻辑内联（少一层依赖）；
 * ③ CSS 类名从 `lc-*` 改成 `cv-*`，样式见 `contextview.css`；
 * ④ 主题适配换成 Deva 的 `[data-theme='dark']`。
 *
 * **保留的上游设计（这些是价值所在）**：
 *   · `minBand`：极小的段也保证可见（否则 0.3% 的「技能注入」会缩成一条看不见的线）；
 *   · `reserve`：条尾两段斜线（压缩余量 + 输出预留）+ 一条触发线竖标，把「还差多少会压缩」变成肉眼可读；
 *   · hover 时整条降透明度、当前段提亮（`cv-dim` / `cv-seg-on`）；
 *   · 逐段 40ms 延迟入场动画（最多 8 段，避免长会话开场拖沓）；
 *   · 「已用总量」描边框只在 hover 时出现，平时不干扰。
 */

import { useRef, useState, type CSSProperties, type ReactElement } from 'react'
import type { ContextReserve, PartsPart } from './vendor/types'
import { catLabel } from './vendor/categories'
import { fmt } from './vendor/format'

const STAGGER_CAP = 8

interface ReserveMask {
  key: 'headroom' | 'output'
  label: string
  tokens: number
  left: number
  width: number
}

interface BarTip {
  head: string
  figure: string
  note?: string
  leftPct: number
}

export interface StackedBarProps {
  parts: PartsPart[]
  /** 窗口总量（画「空闲区」与预留斜线的分母）。 */
  max?: number
  height?: number
  hoverKey?: string | null
  onHoverKey?: (key: string | null) => void
  minBand?: number
  reserve?: ContextReserve
  /** 已用总量（画描边框）。 */
  used?: number
}

export function StackedBar(props: StackedBarProps): ReactElement {
  const [reserveOn, setReserveOn] = useState<ReserveMask['key'] | 'trigger' | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  let total = 0
  for (const p of props.parts) total += p.value
  const scale = props.max !== undefined && props.max > total ? props.max : total
  const free = props.max !== undefined && props.max > total ? props.max - total : 0
  const usedPct = scale > 0 ? total / scale * 100 : 0
  const hovering = props.hoverKey !== null && props.hoverKey !== undefined
  const showBox = props.used !== undefined && hovering
  const minBand = props.minBand !== undefined && props.minBand > 0 ? props.minBand : 0

  const visible = total > 0 ? props.parts.filter((p) => p.value > 0) : []

  // minBand：小于下限的段抬到下限，其余按比例压缩；全都不足下限时均分。
  const widths = ((): number[] => {
    if (minBand === 0 || visible.length < 2) return visible.map((p) => (p.value / scale) * 100)
    const shares = visible.map((p) => (p.value / total) * 100)
    const floor = Math.min(minBand, 100 / visible.length)
    let pinned = 0
    let pinnedRaw = 0
    for (const s of shares) {
      if (s < floor) {
        pinned += 1
        pinnedRaw += s
      }
    }
    if (pinned === 0) return visible.map((p) => (p.value / scale) * 100)
    const restRoom = 100 - pinned * floor
    const restRaw = 100 - pinnedRaw
    return shares.map((s) => (s < floor ? floor : (s * restRoom) / restRaw) * (total / scale))
  })()

  const win = props.max !== undefined && props.max > 0 ? props.max : undefined
  const reserve = win === undefined ? undefined : props.reserve
  const trackPct = (tokens: number): number =>
    Math.round(Math.max(0, Math.min(100, (tokens / scale) * 100)) * 10) / 10
  const triggerPct = reserve === undefined ? 0 : trackPct(reserve.threshold)

  const masks: ReserveMask[] = []
  let triggerDetached = false
  if (reserve !== undefined && win !== undefined) {
    const maskStart = win - reserve.output - reserve.headroom
    const pieces = [
      { key: 'headroom' as const, label: '压缩余量', tokens: reserve.headroom, from: maskStart },
      { key: 'output' as const, label: '输出预留', tokens: reserve.output, from: win - reserve.output }
    ]
    for (const piece of pieces) {
      const left = trackPct(piece.from)
      const width = trackPct(piece.from + piece.tokens) - left
      if (width > 0) masks.push({ key: piece.key, label: piece.label, tokens: piece.tokens, left, width })
    }
    triggerDetached = reserve.threshold < maskStart
  }

  // 悬停气泡：手写替代上游的 TipBubble（省一个组件，行为一致）。
  let tip: BarTip | null = null
  const hoveredMask = reserveOn === null ? undefined : masks.find((m) => m.key === reserveOn)
  if (reserveOn === 'trigger' && reserve !== undefined && triggerDetached) {
    tip = {
      head: '自动压缩触发线',
      figure: `${fmt(reserve.threshold)} · ${triggerPct}% 窗口`,
      note: '越过这条就会触发压缩（面板滑块可调）',
      leftPct: triggerPct
    }
  } else if (hoveredMask !== undefined) {
    tip = {
      head: hoveredMask.label,
      figure: fmt(hoveredMask.tokens),
      note:
        hoveredMask.key === 'headroom'
          ? triggerDetached
            ? '留给压缩的余量'
            : `留给压缩的余量（触发线在 ${triggerPct}%）`
          : '给模型回复预留的输出空间',
      leftPct: hoveredMask.left + hoveredMask.width / 2
    }
  } else if (props.hoverKey !== null && props.hoverKey !== undefined) {
    if (props.hoverKey === 'free' && free > 0) {
      const pct = scale > 0 ? (free / scale) * 100 : 0
      tip = {
        head: '空闲',
        figure: `${fmt(free)} · ${Math.round(pct)}% 窗口`,
        leftPct: usedPct + pct / 2
      }
    } else {
      let acc = 0
      let rawTotal = 0
      for (const p of props.parts) rawTotal += p.raw ?? p.value
      for (let i = 0; i < visible.length; i++) {
        const p = visible[i]
        if (p.key === props.hoverKey) {
          const count = p.raw ?? p.value
          tip = {
            head: p.label ?? catLabel(p.key),
            figure: `≈${fmt(count)} · ${rawTotal > 0 ? Math.round((count / rawTotal) * 100) : 0}% 已用`,
            leftPct: acc + widths[i] / 2
          }
          break
        }
        acc += widths[i]
      }
    }
  }

  return (
    <div className="cv-stacked-wrap" ref={wrapRef}>
      <div
        className={'cv-stacked' + (hovering ? ' cv-dim' : '')}
        style={{ height: `${props.height ?? 16}px` }}
        onMouseLeave={() => {
          props.onHoverKey?.(null)
          setReserveOn(null)
        }}
      >
        {visible.map((p, i) => {
          const on = props.hoverKey !== undefined && props.hoverKey === p.key
          return (
            <div
              key={p.key}
              className={'cv-seg' + (on ? ' cv-seg-on' : '')}
              style={
                {
                  width: `${widths[i]}%`,
                  backgroundColor: p.color,
                  '--cv-i': Math.min(i, STAGGER_CAP)
                } as CSSProperties
              }
              onMouseEnter={() => props.onHoverKey?.(p.key)}
            />
          )
        })}
        {free > 0 ? (
          <div
            key="free"
            className={'cv-free' + (props.hoverKey === 'free' ? ' cv-free-on' : '')}
            style={{ width: `${(free / scale) * 100}%`, '--cv-i': Math.min(visible.length, STAGGER_CAP + 1) } as CSSProperties}
            onMouseEnter={() => props.onHoverKey?.('free')}
          />
        ) : null}
        {masks.map((m) => (
          <div
            key={m.key}
            className={`cv-reserve cv-reserve-${m.key}`}
            style={{ left: `${m.left}%`, width: `${m.width}%` }}
            onMouseEnter={() => {
              setReserveOn(m.key)
              props.onHoverKey?.(null)
            }}
            onMouseLeave={() => setReserveOn(null)}
          />
        ))}
        {triggerDetached ? (
          <div
            className="cv-trigger"
            style={{ left: `${triggerPct}%` }}
            onMouseEnter={() => {
              setReserveOn('trigger')
              props.onHoverKey?.(null)
            }}
            onMouseLeave={() => setReserveOn(null)}
          />
        ) : null}
        {showBox ? <div className="cv-occupied-box" style={{ width: `${usedPct}%` }} /> : null}
      </div>
      {tip !== null ? (
        <div
          className="cv-bar-tip"
          style={{
            left: `${Math.min(92, Math.max(8, tip.leftPct))}%`
          }}
        >
          <span className="cv-tip-head">{tip.head}</span>
          <span className="cv-tip-fig">{tip.figure}</span>
          {tip.note !== undefined ? <span className="cv-tip-note">{tip.note}</span> : null}
        </div>
      ) : null}
    </div>
  )
}

export interface LegendProps {
  parts: PartsPart[]
  hoverKey?: string | null
  onHoverKey?: (key: string | null) => void
}

/** 图例：8×8 色块 + 类别名 + ≈token + 百分比。与上游 `makeLegend` 同形（去掉 delta）。 */
export function Legend(props: LegendProps): ReactElement {
  let total = 0
  for (const p of props.parts) total += p.raw ?? p.value
  return (
    <div className="cv-legend">
      {props.parts.map((p) => {
        const count = p.raw ?? p.value
        const on = props.hoverKey !== undefined && props.hoverKey === p.key
        return (
          <span
            key={p.key}
            className={'cv-chip' + (on ? ' cv-chip-on' : '')}
            tabIndex={0}
            onFocus={() => props.onHoverKey?.(p.key)}
            onBlur={() => props.onHoverKey?.(null)}
            onMouseEnter={() => props.onHoverKey?.(p.key)}
            onMouseLeave={() => props.onHoverKey?.(null)}
          >
            <i style={{ background: p.color }} />
            <span className="cv-chip-label">{p.label ?? catLabel(p.key)}</span>
            <span className="cv-chip-nums">
              {`≈${fmt(count)}`}
              {total > 0 ? <em>{`${Math.round((count / total) * 100)}%`}</em> : null}
            </span>
          </span>
        )
      })}
    </div>
  )
}
