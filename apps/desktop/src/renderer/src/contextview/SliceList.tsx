/**
 * 环图右侧的占比列表。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）的 `client/components/sliceList.tsx`。
 * 已修改：CSS 类名 `lc-*` → `cv-*`；去掉 `@max-[240px]/lc-card` 容器查询类。
 */

import { type ReactElement } from 'react'

export interface SliceRow {
  key: string
  color: string
  label: string
  pct: string
  count: string
  tip?: string
}

export interface SliceListProps {
  rows: SliceRow[]
  hoverKey?: string | null
  onHoverKey?: (key: string | null) => void
}

export function SliceList(props: SliceListProps): ReactElement {
  const setHoverKey = props.onHoverKey
  return (
    <div className="cv-sl" onMouseLeave={() => setHoverKey?.(null)}>
      {props.rows.map((r) => (
        <div
          key={r.key}
          className={'cv-sl-row' + (props.hoverKey !== undefined && props.hoverKey === r.key ? ' cv-sl-row-on' : '')}
          title={r.tip}
          {...(setHoverKey === undefined
            ? {}
            : {
                tabIndex: 0,
                onFocus: () => setHoverKey(r.key),
                onBlur: () => setHoverKey(null)
              })}
          onMouseEnter={() => setHoverKey?.(r.key)}
        >
          <div className="cv-sl-main">
            <i className="cv-sl-dot" style={{ background: r.color }} />
            <span className="cv-sl-label" title={r.tip ?? r.label}>
              {r.label}
            </span>
            <span className="cv-sl-pct">{r.pct}</span>
          </div>
          {r.count !== '' ? (
            <div className="cv-sl-sub" title={r.count}>
              {r.count}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  )
}
