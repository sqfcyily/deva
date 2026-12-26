/**
 * 三张排行卡：工具调用、技能加载、命令执行。
 *
 * 数据来源与口径（与 `main/services/insight.ts` 一致）：
 *   · 工具调用 —— `toolSpans`（次数 + 最近时间；每个会话最多留最近 400 条）。
 *   · 技能加载 —— `messages` 里 `skill` 工具调用（**只有次数**：消息没有时间戳，
 *     `toolSpans` 也不记 skill，所以「最近何时」拿不到，不显示这一列）。
 *   · 命令执行 —— `run_command` 参数里的命令文本（简化解析：取每段第一个程序名）。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `client/components/overviewTally.tsx` +
 * `overviewSkills.tsx` → 合成本地版 `TallyCard`：
 * 已修改：按「一行一个名字 + 次数 + 占比条」呈现（去掉按名字配色的 nameColor）、
 * 去掉「点名字筛选会话」的交互、条宽用百分比 + CSS calc 减去圆点占位。
 */

import type { ReactElement } from 'react'
import type { InsightTally } from '../../../shared/insight'

export interface TallyCardProps {
  title: string
  /** 卡片右上角的口径说明。 */
  note?: string
  /** 卡片底部脚注（误差 / 局限说明）。 */
  footnote?: string
  items: readonly InsightTally[]
  /** 是否显示「最近」列（只有工具调用有）。 */
  showLast?: boolean
  pending: boolean
  icon: ReactElement
}

const MAX_ROWS = 20

function relativeTime(at: number, now: number): string {
  const diff = Math.max(0, now - at)
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  if (day < 30) return `${day} 天前`
  return new Date(at).toLocaleDateString()
}

export function TallyCard(props: TallyCardProps): ReactElement {
  const items = [...props.items].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
  const shown = items.slice(0, MAX_ROWS)
  const max = shown.length > 0 ? shown[0].n : 0
  const now = Date.now()
  const total = items.reduce((sum, x) => sum + x.n, 0)
  return (
    <div className="ci-card ci-tally">
      <div className="ci-card__title">
        <span className="ci-card__name">
          {props.icon}
          {props.title}
        </span>
        {props.note !== undefined && <span className="ci-card__meta">{props.note}</span>}
      </div>
      {shown.length === 0 ? (
        <div className="ci-empty">
          {props.pending ? '正在统计…' : '没有记录'}
        </div>
      ) : (
        <>
          <div className="ci-tally__list">
            {shown.map((item) => {
              const share = max > 0 ? Math.max(2, Math.round((item.n / max) * 100)) : 0
              return (
                <div key={item.name} className="ci-tally__row" title={`${item.name} · ${item.n} 次`}>
                  <span className="ci-tally__name">{item.name}</span>
                  <span className="ci-tally__count">×{item.n}</span>
                  {props.showLast === true && item.last !== undefined && (
                    <span className="ci-tally__last">{relativeTime(item.last, now)}</span>
                  )}
                  <span className="ci-tally__bar" style={{ width: `${share}%` }} aria-hidden="true" />
                </div>
              )
            })}
          </div>
          {items.length > MAX_ROWS && <div className="ci-tally__more">… 还有 {items.length - MAX_ROWS} 项（共 {total} 次）</div>}
          {props.footnote !== undefined && <div className="ci-tally__foot">{props.footnote}</div>}
        </>
      )}
    </div>
  )
}
