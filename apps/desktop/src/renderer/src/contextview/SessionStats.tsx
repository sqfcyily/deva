/**
 * 头部统计（「上下文统计」卡）：照 DSH dsh-context 的 `statsContext.tsx` 版式。
 *
 * 派生自 bowenliang123/dsh-context（Apache-2.0）的 `client/components/statsContext.tsx`，已修改：
 *   · 数据来自 Deva 的 `messages` + `contextUsage`（见 session-activity.ts）；
 *   · 去掉了 DSH 的编队 / 费用 / 子 Agent 那几格（Deva 没有对应的数据模型）；
 *   · DSH 的三类上下文事件（注入 / 压缩 / 剪枝）→ Deva 只有「注入 / 压缩 / 清空」；
 *   · DSH 的「剪枝」一栏我们永远为 0（Deva 不做 prune），改成「清空」。
 *
 * 版式（与 DSH 一致）：
 *   第一行：4 个数字格（轮次 / 步数 / 技能加载 / 模型回复）+ 「上下文事件」格（注入 / 压缩 / 清空）
 *   第二行：左「输入输出」chips（用户 / 读取 / 写入 / 搜索）
 *           右「工具调用」chips（按工具名前几项 + 其他 +N）
 *   第三行：左「命令执行」chips（程序名分布 + 其他 +N）
 */

import type { ReactElement } from 'react'
import { REQUEST_LOG_LIMIT, type SessionSummary } from './session-activity'
import { fmt } from './vendor/format'

interface Props {
  summary: SessionSummary
  /** 文件活动（读 / 写 / 搜 次数从它的行里加）。 */
  fileReads: number
  fileWrites: number
  fileSearches: number
  /** 命令执行（程序名分布已按次数降序）。 */
  commandRuns: number
  commandPrograms: Array<{ name: string; n: number }>
}

/** 一行 chip 最多显示几个，其余折进「其他 +N」（照 DSH 的 useFittedChips 的简化版：按个数固定）。 */
const CHIP_SHOW = 5

function Chips({ items }: { items: Array<{ name: string; n: number; color?: string }> }): ReactElement {
  if (items.length === 0) return <span className="cv-schip cv-schip--dim">暂无</span>
  const shown = items.slice(0, CHIP_SHOW)
  const rest = items.slice(CHIP_SHOW)
  return (
    <span className="cv-schips">
      {shown.map((x) => (
        <span className="cv-schip" key={x.name} title={`${x.name}：${x.n} 次`}>
          <i style={x.color !== undefined ? { background: x.color } : undefined} />
          <span className="cv-schip-label">{x.name}</span>
          <b>{fmt(x.n)}</b>
        </span>
      ))}
      {rest.length > 0 && (
        <span className="cv-schip cv-schip--more" title={`还有 ${rest.length} 项：${rest.map((x) => x.name).join('、')}`}>
          <span className="cv-schip-label">{`其他 +${rest.length}`}</span>
        </span>
      )}
    </span>
  )
}

export function SessionStats({ summary, fileReads, fileWrites, fileSearches, commandRuns, commandPrograms }: Props): ReactElement {
  const { turns, steps, stepsCapped, stepsKnown, skills, skillsFailed, answers } = summary
  const stepsText = !stepsKnown ? '—' : stepsCapped ? `${REQUEST_LOG_LIMIT}+` : fmt(steps)
  const names = summary.skillUses.slice(0, 6).map((u) => (u.ok ? u.name : `${u.name}（未找到）`))
  const skillsTip =
    `skill 工具调用 ${skills + skillsFailed} 次：成功 ${skills} 次、未找到 ${skillsFailed} 次` +
    (names.length > 0 ? `\n${names.join('、')}${summary.skillUses.length > names.length ? ' …' : ''}` : '')
  const ioTotal = summary.turns + fileReads + fileWrites + fileSearches
  const toolTotal = summary.toolCalls

  return (
    <div className="cv-stat">
      {/* 第一行：数字格 + 上下文事件格。 */}
      <div className="cv-stat-core">
        <span className="cv-stat-cell cv-stat-cell--turns" title="真实用户提问的轮数（后台通知 / 成员任务 / 定时任务回传不算）">
          <b>{fmt(turns)}</b>
          <i>轮次</i>
        </span>
        <span
          className="cv-stat-cell cv-stat-cell--steps"
          title={stepsCapped ? `requestLog 只保留最近 ${REQUEST_LOG_LIMIT} 步，实际步数可能更多` : 'requestLog 条数：一步模型请求算一步'}
        >
          <b>{stepsText}</b>
          <i>步数</i>
        </span>
        <span className="cv-stat-cell cv-stat-cell--skills" title={skillsTip}>
          <b>{fmt(skills)}</b>
          <i>技能加载</i>
        </span>
        <span className="cv-stat-cell cv-stat-cell--answers" title="含可见文本的助手消息条数（只有思考 / 工具调用的步不算）">
          <b>{fmt(answers)}</b>
          <i>模型回复</i>
        </span>
        <span className="cv-stat-cell cv-stat-cell--events" title={'上下文事件：注入 = 后台通知 + 成员任务 + 回合中插入 + 压缩摘要块'}>
          <b className="cv-stat-events">
            <span className="cv-kind cv-kind--inject">注入 <em>{fmt(summary.injects)}</em></span>
            <span className="cv-kind cv-kind--compaction">压缩 <em>{fmt(summary.compactions)}</em></span>
            <span className="cv-kind cv-kind--clear">清空 <em>{fmt(summary.clears)}</em></span>
          </b>
          <i>上下文事件</i>
        </span>
      </div>

      {/* 第二行：两列（DSH 的 lc-ledger）—— 左：输入输出 / 命令执行；右：工具调用。
          DSH 右下是「编队 + 费用」，Deva 没有那套数据，空着。 */}
      <div className="cv-stat-ledger">
        <div className="cv-stat-ledger-col">
          <div className="cv-stat-ledger-head">
            <span className="cv-stat-ledger-label">输入输出</span>
            <b className="cv-stat-ledger-total">{fmt(ioTotal)}</b>
          </div>
          <Chips
            items={[
              { name: '用户', n: summary.turns, color: 'var(--success)' },
              { name: '读取', n: fileReads, color: 'var(--accent)' },
              { name: '写入', n: fileWrites, color: 'var(--info)' },
              { name: '搜索', n: fileSearches, color: 'var(--warning)' }
            ]}
          />
          <div className="cv-stat-ledger-head cv-stat-ledger-head--gap">
            <span className="cv-stat-ledger-label">命令执行</span>
            <b className="cv-stat-ledger-total">{fmt(commandRuns)}</b>
          </div>
          <Chips items={commandPrograms.map((p) => ({ name: p.name, n: p.n, color: 'var(--success)' }))} />
        </div>
        <div className="cv-stat-ledger-col">
          <div className="cv-stat-ledger-head">
            <span className="cv-stat-ledger-label">工具调用</span>
            <b className="cv-stat-ledger-total">{fmt(toolTotal)}</b>
          </div>
          <Chips items={summary.toolNames.map((t) => ({ name: t.name, n: t.n, color: 'var(--success)' }))} />
        </div>
      </div>
    </div>
  )
}
