/**
 * 环形图 —— 七类 token 占比。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）的 `client/components/donut.tsx`。
 * **已修改**：CSS 类名 `lc-*` → `cv-*`；去掉上游的 Tailwind 容器查询类
 * （`@max-[240px]/lc-card:mx-auto`、`stroke-4`、`animate-lc-donut-in`），改为本地 CSS 实现同样的效果。
 *
 * **保留的上游巧思**：`r = 15.9155`（2πr ≈ 100），于是 `strokeDasharray` 可以直接吃百分比，
 * 省掉整套角度换算。这是上游最值得抄的一处小聪明。
 */

import { type CSSProperties, type ReactElement, type ReactNode } from 'react'

const SEG_GAP = 0.5

export interface DonutSegment {
  key: string
  color: string
  value: number
}

export interface DonutProps {
  segments: DonutSegment[]
  centerTop: ReactNode
  centerSub?: ReactNode
  size?: number
  hoverKey?: string | null
  onHoverKey?: (key: string | null) => void
}

export function Donut(props: DonutProps): ReactElement {
  const size = props.size ?? 118
  let total = 0
  for (const s of props.segments) {
    if (Number.isFinite(s.value) && s.value > 0) total += s.value
  }
  const arcs: { key: string; color: string; len: number; offset: number }[] = []
  let acc = 0
  if (total > 0) {
    for (const s of props.segments) {
      const v = Number.isFinite(s.value) && s.value > 0 ? s.value : 0
      if (v === 0) continue
      const pct = (v / total) * 100
      // 起点在 12 点方向：offset = 100 - acc + 25（上游原式，因为圆的起点在 3 点方向）。
      arcs.push({ key: s.key, color: s.color, len: pct, offset: 100 - acc + 25 })
      acc += pct
    }
  }
  // 段间留白：每段两端各切 half gap（1 段时不切，否则一个满环会缺一道口）。
  if (arcs.length > 1) {
    for (const a of arcs) {
      const cut = Math.min(SEG_GAP / 2, a.len / 4)
      a.len -= cut * 2
      a.offset -= cut
    }
  }
  const hovering =
    props.hoverKey !== null && props.hoverKey !== undefined && arcs.some((a) => a.key === props.hoverKey)

  return (
    <div
      className={'cv-donut' + (hovering ? ' cv-donut-dim' : '')}
      style={{ width: size, height: size }}
      onMouseLeave={() => props.onHoverKey?.(null)}
    >
      <svg viewBox="0 0 42 42" width={size} height={size} aria-hidden="true">
        {arcs.length === 0 ? (
          <circle className="cv-donut-track" cx="21" cy="21" r="15.9155" />
        ) : (
          arcs.map((a, i) => (
            <circle
              key={a.key}
              className={'cv-donut-seg' + (props.hoverKey === a.key ? ' cv-donut-seg-on' : '')}
              cx="21"
              cy="21"
              r="15.9155"
              strokeDasharray={`${a.len} ${100 - a.len}`}
              strokeDashoffset={a.offset}
              style={{ '--cv-i': i, stroke: a.color } as CSSProperties}
              onMouseEnter={() => props.onHoverKey?.(a.key)}
            />
          ))
        )}
      </svg>
      <div className="cv-donut-center">
        <b style={{ fontSize: Math.max(11, Math.round(size * 0.13)) }}>{props.centerTop}</b>
        {props.centerSub !== undefined ? (
          <span style={{ fontSize: Math.max(10, Math.round(size * 0.105)) }}>{props.centerSub}</span>
        ) : null}
      </div>
    </div>
  )
}
