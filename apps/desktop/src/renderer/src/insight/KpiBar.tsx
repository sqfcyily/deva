/**
 * 洞察页 KPI 栏：所选时间范围内的 6 个读数（会话数 / 计费 Token / 缓存命中 / 轮次 / 工具执行 / 活跃时长）。
 *
 * 没有「预估成本」这一格：Deva 的 config.json 里模型对象只有 id / name / enabled /
 * contextWindow / maxOutput，**没有单价字段**（模型渠道是自建中转，价目对不上），
 * 按约定不做、也不写「—」占位。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 overview 页 KPI 栏
 * （`client/components/overviewPanel.tsx` 的 `lc-ov-kpis`），已修改：去掉成本格；
 * 工具执行拆成次数+耗时两行（上格式）；多一句口径说明（requestLog 每条会话最多 200 条）。
 */

import type { ReactElement } from 'react'
import { REQUEST_LOG_LIMIT } from '../../../shared/limits'
import { fmt } from '../contextview/vendor/format'
import type { Summary } from './aggregate'

export interface KpiBarProps {
  summary: Summary
  /** 至少有一个会话的 requestLog 被截断（已达 200 条保留上限）。 */
  clippedSessions: number
  /** 数据尚未到（首屏）。 */
  pending: boolean
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时 ${min % 60} 分`
  return `${Math.floor(hr / 24)} 天 ${hr % 24} 小时`
}

export function KpiBar(props: KpiBarProps): ReactElement {
  const { summary } = props
  const b = summary.bucket
  const pending = props.pending
  const show = (v: string): string => (pending ? '—' : v)
  return (
    <div className="ci-kpis">
      <div className="ci-kpi">
        <span className="ci-kpi__label">会话数</span>
        <span className="ci-kpi__value">{show(String(summary.sessions))}</span>
        <span className="ci-kpi__sub">共 {summary.sessionsTotal} 个</span>
      </div>
      <div className="ci-kpi" title="计费 Token = 每次请求的输入 + 输出（输入已含缓存命中/写入）">
        <span className="ci-kpi__label">计费 Token</span>
        <span className="ci-kpi__value">{show(fmt(b.tokens))}</span>
        <span className="ci-kpi__sub">{show(`${fmt(b.requests)} 次请求`)}</span>
      </div>
      <div className="ci-kpi" title="缓存命中的输入 ÷ 全部输入（与输入框胶囊同口径）">
        <span className="ci-kpi__label">缓存命中率</span>
        <span className="ci-kpi__value">{pending ? '—' : summary.cacheHit === null ? '—' : `${summary.cacheHit}%`}</span>
        <span className="ci-kpi__sub">{summary.cacheHit === null && !pending ? '无读数' : '按字数加权'}</span>
      </div>
      <div className="ci-kpi" title="回合数来自 turnStats（2026-12-10 起记录，更早的会话无此项）">
        <span className="ci-kpi__label">轮次</span>
        <span className="ci-kpi__value">{show(String(b.turns))}</span>
        <span className="ci-kpi__sub">回合数</span>
      </div>
      <div className="ci-kpi" title="工具执行次数与耗时来自 toolSpans（每个会话最多留最近 400 条）">
        <span className="ci-kpi__label">工具执行</span>
        <span className="ci-kpi__value">{show(String(b.toolCalls))}</span>
        <span className="ci-kpi__sub">{pending ? '—' : fmtDuration(b.toolsMs)}</span>
      </div>
      <div className="ci-kpi" title="Deva 实际干活的时长：回合净耗时之和（已扣掉等你作答 / 批准计划的时间）">
        <span className="ci-kpi__label">活跃时长</span>
        <span className="ci-kpi__value">{pending ? '—' : fmtDuration(b.turnMs)}</span>
        <span className="ci-kpi__sub">不含等用户的时间</span>
      </div>
      {props.clippedSessions > 0 && (
        <div className="ci-kpi__note" title={`每个会话的 requestLog 只保留最近 ${REQUEST_LOG_LIMIT} 条请求，更早的没有记录`}>
          ⓘ {props.clippedSessions} 个会话的请求记录已达 {REQUEST_LOG_LIMIT} 条上限，更早的请求未计入
        </div>
      )}
    </div>
  )
}
