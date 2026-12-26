/**
 * 活动热力图：最近 8 周每日的计费 Token（周日起头，7 行 × 8 列，5 档：0 / 25% / 50% / 75% / 100%）。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `client/components/heatmap.tsx`，
 * 已修改：去掉「按会话数 / Token 切换指标」「点某天筛选会话」这些交互（本轮不做按天筛选），
 * 只画 Token 一档；格子尺寸与配色改走本地 `ci-*` CSS（复用 Deva 的 --accent 语义色）。
 */

import type { ReactElement } from 'react'
import { fmt } from '../contextview/vendor/format'
import { heatColumns, heatLevel, type DayTotal } from './aggregate'

export interface ActivityHeatmapProps {
  today: string
  days: Map<string, DayTotal>
  pending: boolean
}

const WEEKS = 8
const MONTHS = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月']

export function ActivityHeatmap(props: ActivityHeatmapProps): ReactElement {
  const columns = heatColumns(props.today, WEEKS, props.days)
  if (columns === null) {
    return (
      <div className="ci-card ci-heat">
        <div className="ci-card__title">
          <span className="ci-card__name">活动热力图</span>
        </div>
        <div className="ci-empty">日期无效，无法生成热力图</div>
      </div>
    )
  }
  let max = 0
  let any = false
  for (const col of columns) {
    for (const cell of col) {
      if (cell.future || cell.total === undefined) continue
      any = true
      if (cell.total.tokens > max) max = cell.total.tokens
    }
  }
  return (
    <div className="ci-card ci-heat">
      <div className="ci-card__title">
        <span className="ci-card__name">活动热力图</span>
        <span className="ci-card__meta">最近 8 周每日的计费 Token</span>
      </div>
      {!any ? (
        <div className="ci-empty">{props.pending ? '正在统计…' : '最近 8 周没有用量记录'}</div>
      ) : (
        <div className="ci-heat__wrap">
          <div className="ci-heat__wds" aria-hidden="true">
            {[0, 1, 2, 3, 4, 5, 6].map((row) => (
              <span key={row} className="ci-heat__wd">
                {row === 1 ? '一' : row === 3 ? '三' : row === 5 ? '五' : ''}
              </span>
            ))}
          </div>
          <div className="ci-heat__grid">
            <div className="ci-heat__mons" aria-hidden="true">
              {columns.map((col, ci) => {
                // 某列的第一天（周日）跨了月 → 在这一列上方标月份。
                const first = col[0]?.key.slice(0, 7) ?? ''
                const last = col[6]?.key.slice(0, 7) ?? ''
                const monthLabel =
                  ci === 0 || first !== last ? MONTHS[Number((col[6]?.key ?? first).slice(5, 7)) - 1] : null
                return (
                  <span key={ci} className="ci-heat__mon">
                    {monthLabel ?? ''}
                  </span>
                )
              })}
            </div>
            <div className="ci-heat__cols">
              {columns.map((col, ci) => (
                <div key={ci} className="ci-heat__col">
                  {col.map((cell) => {
                    if (cell.future) return <span key={cell.key} className="ci-heat__cell ci-heat__cell--future" aria-hidden="true" />
                    const tokens = cell.total?.tokens ?? 0
                    const level = heatLevel(tokens, max)
                    const tip = cell.total === undefined
                      ? `${cell.key}\n无记录`
                      : `${cell.key}\n计费 Token ${fmt(tokens)}\n请求 ${cell.total.requests} 次\n会话 ${cell.total.sessions} 个`
                    return (
                      <span
                        key={cell.key}
                        className={`ci-heat__cell ci-heat__cell--${level}`}
                        title={tip}
                        role="img"
                        aria-label={tip}
                      />
                    )
                  })}
                </div>
              ))}
            </div>
          </div>
          <div className="ci-heat__legend" aria-hidden="true">
            <span>少</span>
            {[0, 1, 2, 3, 4].map((lv) => (
              <span key={lv} className={`ci-heat__cell ci-heat__cell--${lv}`} />
            ))}
            <span>多</span>
          </div>
        </div>
      )}
    </div>
  )
}
