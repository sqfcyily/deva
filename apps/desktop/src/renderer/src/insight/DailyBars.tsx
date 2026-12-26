/**
 * 按天用量柱图（单柱 · 计费 Token）。
 *
 * 原计划照上游做「成对柱」（Token + 成本），但 Deva 拿不到单价（config.json 的模型对象没有单价字段），
 * 成本柱做不了 —— 按确认改成**单柱**：每天一根 Token 柱，悬停显示当日请求次数与输出 token。
 *
 * 归因口径：按**请求发生的那天**（requestLog[].at 的本地日），不是按会话最后活跃日。
 *
 * 2026-12-20：不再写死「最近 7 天」，改成由上层传 `keys`（所选时间范围覆盖的日键，从早到晚）——
 * 今天 / 7 天 / 30 天 / 自定义区间都画同一张图；超过 14 天时柱子横向滚动。
 * 点某根柱 = 只看那一天（上层把范围切成单日；再点同一根或点「今天」回来）。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `client/components/overviewUsage.tsx`，
 * 已修改：删掉右侧成本轴与成本柱、删掉成对柱的 legend；柱顶数字只给当日最大值写；宽度自适应。
 */

import type { CSSProperties, ReactElement } from 'react'
import { fmt } from '../contextview/vendor/format'
import type { DayTotal } from './aggregate'

export interface DailyBarsProps {
  /** 要画的日键（从早到晚），来自所选时间范围。空数组 = 没选到有效范围。 */
  keys: readonly string[]
  days: Map<string, DayTotal>
  pending: boolean
  /** 这几个日键范围的一句话说明（标题旁 meta）。 */
  rangeText?: string
  /** 点某一根柱：只看那一天。不给就没得点。 */
  onPickDay?: (key: string) => void
  /** 当前「只看单日」的那一天（高亮那根柱）。 */
  pickedDay?: string | null
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六']

function weekdayOfKey(key: string): string {
  const y = Number(key.slice(0, 4))
  const m = Number(key.slice(5, 7))
  const d = Number(key.slice(8, 10))
  return WEEKDAY[new Date(y, m - 1, d).getDay()] ?? ''
}

export function DailyBars(props: DailyBarsProps): ReactElement {
  const keys = props.keys
  const columns = keys.map((key) => ({ key, entry: props.days.get(key) }))
  let max = 0
  let any = false
  for (const c of columns) {
    const t = c.entry?.tokens ?? 0
    if (t > max) max = t
    if (t > 0) any = true
  }
  const n = columns.length
  // 柱子多（> 14 天）时：小一号的字、横轴只写「日」；横向滚动由 .ci-daily__scroll 管。
  const dense = n > 14
  // 列宽 min 16px + gap 8px：超过一屏时容器要撑到 n×24，网格线才会跟着铺满（absolute left/right:0 按容器宽算）。
  const gridCols: CSSProperties = {
    gridTemplateColumns: `repeat(${n}, minmax(16px, 1fr))`,
    ...(dense ? { minWidth: n * 24 } : {})
  }

  return (
    <div className="ci-card ci-daily">
      <div className="ci-card__title">
        <span className="ci-card__name">按天用量</span>
        <span className="ci-card__meta">
          {props.rangeText ?? (n > 0 ? `${keys[0]} → ${keys[n - 1]}` : '')}
          {n > 0 ? ' · 按请求发生的那天归属 · 计费 Token' : ''}
        </span>
      </div>
      {n === 0 ? (
        <div className="ci-empty">{props.pending ? '正在统计…' : '所选时间范围无效'}</div>
      ) : !any ? (
        <div className="ci-empty">{props.pending ? '正在统计…' : '所选时间范围没有用量记录'}</div>
      ) : (
        <div className="ci-daily__plot" role="group" aria-label="按天用量">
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
              {columns.map((c) => {
                const tokens = c.entry?.tokens ?? 0
                const pct = max <= 0 || tokens <= 0 ? 0 : Math.max(2, Math.round((tokens / max) * 100))
                const tip = [
                  `${c.key}（周${weekdayOfKey(c.key)}）`,
                  `计费 Token ${fmt(tokens)}`,
                  `请求 ${c.entry?.requests ?? 0} 次`,
                  `输出 ${fmt(c.entry?.output ?? 0)} token`,
                  `会话 ${c.entry?.sessions ?? 0} 个`,
                  props.onPickDay ? '单击只看这一天' : ''
                ]
                  .filter((s) => s !== '')
                  .join('\n')
                const on = props.pickedDay === c.key
                return (
                  <button
                    key={c.key}
                    type="button"
                    className={`ci-daily__col${on ? ' is-on' : ''}`}
                    title={tip}
                    onClick={props.onPickDay ? () => props.onPickDay?.(c.key) : undefined}
                  >
                    <div className="ci-daily__bar-wrap">
                      <span
                        className={`ci-daily__bar${tokens > 0 ? '' : ' is-zero'}`}
                        style={{ height: `${pct}%` }}
                        aria-label={tip}
                        role="img"
                      >
                        {tokens > 0 && pct === 100 && <span className="ci-daily__val">{fmt(tokens)}</span>}
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
            <div className="ci-daily__xlabels" style={gridCols} aria-hidden="true">
              {columns.map((c) => (
                <span key={c.key} className="ci-daily__xlabel">
                  {dense ? String(Number(c.key.slice(8, 10))) : c.key.slice(5)}
                  {!dense && <span className="ci-daily__wd">周{weekdayOfKey(c.key)}</span>}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
