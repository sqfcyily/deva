/**
 * 跨会话洞察页的共用类型与日期工具（主进程统计与渲染层展示共用一份）。
 *
 * 日期工具（dayKeyOf / shiftDayKey / weekdayOf / sundayOfWeek / startOfDayKey / daysBackOf）
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `shared/days.ts`，已修改：
 * 去掉本页不用的月份网格与「自定义区间」工具，仅保留按日分桶、周网格所需的那几个。
 * 全部按**本地时区**取日子（与用户看到的「今天」一致；上游同口径）。
 */

/** 时间范围：今天 / 最近 7 天 / 最近 30 天（含今天）。 */
export type InsightRange = 'today' | '7d' | '30d'

/** 一个会话在某一天的用量小计（按请求发生的那天归属，不按会话最后活跃日）。 */
export interface InsightDayBucket {
  /** 计费 token = input + output（input 已含缓存命中/写入，与胶囊的「已用」同口径）。 */
  tokens: number
  input: number
  output: number
  cacheRead: number
  /** 这一天的模型请求次数（requestLog 条数）。 */
  requests: number
  /** 这一天的回合数（turnStats 条数）。 */
  turns: number
  /** 这一天的工具执行次数（toolSpans 条数）。 */
  toolCalls: number
  /** 这一天的工具执行耗时合计（毫秒）。 */
  toolsMs: number
  /** 这一天的净回合耗时合计（毫秒，已扣等用户的时间）。 */
  turnMs: number
}

export type InsightSessionKind = 'chat' | 'task' | 'member'

/** 一个子智能体的用量（2026-12-20 加）：来自子智能体记录里的 usage 累计（它自己的模型请求不在主对话 requestLog 里）。 */
export interface InsightSubagentSpend {
  id: string
  agent: string
  description: string
  steps: number
  input: number
  output: number
  cacheRead: number
}

/** 一个会话派出的子智能体的消耗合计（洞察页附在会话卡下面一行「子智能体消耗」）。 */
export interface InsightSubagentUsage {
  /** 该会话派出的子智能体个数（含没有用量数据的旧记录）。 */
  total: number
  /** 有用量数据的个数（2026-12-20 起记录；旧记录没有 usage → counted 比 total 小）。 */
  counted: number
  steps: number
  input: number
  output: number
  cacheRead: number
  /** 每个子智能体一条，按输入 token 降序。 */
  items: InsightSubagentSpend[]
}

export interface InsightSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 挂载的工作区绝对路径；null = 未挂载。 */
  focusRoot: string | null
  archived: boolean
  kind: InsightSessionKind
  /** 是否正有一轮在跑 / 正在压缩。 */
  running: boolean
  /** 最近一次真实输入 token（「上下文大小」排序用）；没有读数时为 0。 */
  contextTokens: number
  days: Record<string, InsightDayBucket>
  /** 最近一次提示词构成（估算 token）：system / tools / messages。旧会话可能没有。 */
  parts?: { system: number; tools: number; messages: number }
  /** 消息五类分项（主进程每步算好；含 reasoning）。旧会话可能没有。 */
  messageMix?: {
    user: number
    inject: number
    skill: number
    assistant: number
    tool: number
    reasoning?: number
  }
  /** requestLog 已达保留上限（默认 200 条）：更早的请求没有记录、未计入统计。 */
  clipped: boolean
  /** 该会话派出的子智能体消耗（2026-12-20 加）：没有派出过就没有这一项。 */
  subagents?: InsightSubagentUsage
}

/** 一个名字的计数（工具 / 技能 / 程序名）。`last` 只在有时间的来源（工具调用）上出现。 */
export interface InsightTally {
  name: string
  n: number
  last?: number
}

export interface InsightOverview {
  generatedAt: number
  /** 主进程本地日期的今天（YYYY-MM-DD），渲染层据此排 7 天 / 8 周网格。 */
  today: string
  /** 读取失败（坏文件 / 解析不了）的会话数。 */
  unreadable: number
  sessions: InsightSession[]
  /** 工具调用排行（来自 toolSpans，既有次数也有最近时间）。 */
  tools: InsightTally[]
}

export interface InsightTallies {
  generatedAt: number
  /** 技能加载次数（来自 messages 里 skill 工具的调用；消息没有时间戳，故无 last）。 */
  skills: InsightTally[]
  /** 命令执行的程序名计数（来自 run_command 的命令文本；无时间戳）。 */
  cmds: InsightTally[]
  /** 读取失败的文件数。 */
  unreadable: number
}

// ── 日期工具（本地时区）──────────────────────────────────────────────

export const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

export function dayKeyOf(time: number): string | null {
  if (!Number.isFinite(time)) return null
  const d = new Date(time)
  const y = d.getFullYear()
  if (!Number.isFinite(y) || y < 1970 || y > 9999) return null
  return `${String(y).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function dateOfDayKey(key: string): Date | null {
  if (!DAY_KEY_RE.test(key)) return null
  const y = Number(key.slice(0, 4))
  const m = Number(key.slice(5, 7))
  const d = Number(key.slice(8, 10))
  const date = new Date(y, m - 1, d)
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null
  return date
}

export function shiftDayKey(key: string, delta: number): string | null {
  const date = dateOfDayKey(key)
  if (date === null) return null
  date.setDate(date.getDate() + delta)
  return dayKeyOf(date.getTime())
}

export function weekdayOf(key: string): number | null {
  const date = dateOfDayKey(key)
  return date === null ? null : date.getDay()
}

/** 该日所在周的周日（热力图按「周日为一列的开头」排）。 */
export function sundayOfWeek(key: string): string | null {
  const weekday = weekdayOf(key)
  return weekday === null ? null : shiftDayKey(key, -weekday)
}

export function startOfDayKey(key: string): number | null {
  const date = dateOfDayKey(key)
  if (date === null) return null
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** 某个范围从今天往前数几天（today = 0，7d = 6，30d = 29）。 */
export function daysBackOf(range: InsightRange): number {
  return range === 'today' ? 0 : range === '7d' ? 6 : 29
}

/** 该范围覆盖的全部日键（从最早到今天；今天在前则只含今天）。today 不合法时给空数组。 */
export function dayKeysOfRange(range: InsightRange, today: string): string[] {
  const back = daysBackOf(range)
  const keys: string[] = []
  for (let d = -back; d <= 0; d++) {
    const key = shiftDayKey(today, d)
    if (key === null) return []
    keys.push(key)
  }
  return keys
}

/** 自定义区间的最长跨度（天）：再长就不画柱图了（防止误选十年把页面卡死）。 */
export const CUSTOM_RANGE_MAX_DAYS = 400

/**
 * 自定义时间范围（洞察页「自定义」用，2026-12-20）：from → to 之间的全部日键（含两端，从早到晚）。
 * 任一端不合法、from > to、或跨度超过 CUSTOM_RANGE_MAX_DAYS 时给空数组（调用方按「无记录」显示）。
 */
export function dayKeysBetween(from: string, to: string): string[] {
  if (!DAY_KEY_RE.test(from) || !DAY_KEY_RE.test(to)) return []
  if (dateOfDayKey(from) === null || dateOfDayKey(to) === null) return []
  if (from > to) return []
  const keys: string[] = []
  let key: string | null = from
  while (key !== null && keys.length < CUSTOM_RANGE_MAX_DAYS) {
    keys.push(key)
    if (key >= to) break
    key = shiftDayKey(key, 1)
  }
  // 跨度超过上限（没走到 to）→ 视为非法，给空数组
  return keys.length > 0 && keys[keys.length - 1] === to ? keys : []
}

// ── 记忆联想日志（洞察页「记忆联想」页签）────────────────────────────────
//
// 数据源：`<DEVA_HOME>/data/memory-assoc.jsonl`（主进程 memory-assoc.ts 每步写一行）与
// `<DEVA_HOME>/data/memory-assoc-labels.jsonl`（人在页面上标的「准 / 不准」）。
// 一行 = 一步（一次往返）。`top[].why` 是这条候选「没被选中」的原因（picked / in-memory-listing /
// already-assoc / cooldown / same-origin / near-dup / below-threshold / below-second-bar /
// score-below-threshold / max-items / budget）；老日志没有 why 时页面按 reason 兜底显示。

export interface AssocLogTop {
  id: string
  score: number
  scope: string
  why?: string
  /** 命中 token 分别来自哪一路查询源。 */
  matchedBySrc?: { thinking: number; text: number; toolHead: number; userText: number }
  /** 命中该候选的 token（前 12 个）。 */
  matchedTokens?: string[]
}

export interface AssocLogRow {
  ts: number
  sessionId: string
  step: number
  mode: string
  queryTop: string[]
  /** 查询源原文（老日志没有该字段）：模型上一步的思考 / 正文、最后一条工具结果首行、本轮用户消息。 */
  querySrc?: { thinking: string; text: string; toolHead: string; userText: string }
  top: AssocLogTop[]
  picked: string[]
  injected: boolean
  chars: number
  reason: string
}

export interface AssocLabel {
  ts: number
  sessionId: string
  step: number
  verdict: 'good' | 'bad'
  picked: string[]
}

export interface AssocLogPayload {
  generatedAt: number
  /** 日志总行数（不是 rows.length：rows 只给最近 limit 行）。 */
  total: number
  /** 最近 limit 行（时间倒序：新的在前）。 */
  rows: AssocLogRow[]
  /** id → 记忆正文（只含 rows 里出现过的 id）。 */
  contents: Record<string, string>
  /** 已标注（sessionId|step → verdict）。 */
  labels: AssocLabel[]
}
