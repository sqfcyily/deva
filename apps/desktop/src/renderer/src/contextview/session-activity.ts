/**
 * 会话活动数据层：把 Deva 的「对话消息（messages）+ 上下文快照（contextUsage）」折成四张卡片要的统计
 * —— 头部统计 / 上下文事件 / 文件活动 / 命令执行。
 *
 * 派生自 bowenliang123/dsh-context（Apache-2.0）的 `client/components/statsContext.tsx`、`events.tsx`、
 * `fileActivity.ts`、`commandPanel.tsx` 与 `shared/fileOps.ts` 的**口径**（不是代码）。已修改：
 *   · 数据源换成 Deva 渲染层的 `ChatMessage[]` + `ContextUsage`（DSH 那边是宿主的事件流 / SurfaceNode，
 *     Deva 没有那种东西，能拿到的只有「展示消息」和「最近若干条请求记录」）。
 *   · 事件只保留「压缩 / 清空 / 注入」三类；模型切换没有历史记录，不做。
 *   · 文件增删行用 edit_file 的 old_string / new_string（write_file 用 content）估算，并标 ≈。
 *   · 命令的程序名自己从命令文本里取第一个词（跳过开头的 cd / 变量赋值 / timeout 之类的前缀）。
 *
 * **性能**：这几个函数会被面板在流式期间反复调用（messages 每帧都是新数组），所以：
 *   · `digestOf` 按消息对象做 WeakMap 缓存，没变的消息不重复解析；
 *   · `summarize` 只做标量累加（实测最大会话约 0.6 ms/次）；
 *   · `collectFiles` / `collectCommands` 要建表，调用方只在 `summary.structure` 变了时才重算
 *     （结构 = 消息条数 + 首尾消息 id + 各类计数；流式打字不会改这些，新增工具调用或状态变化才会）。
 */

import type { ChatMessage, ToolStatus } from '../store/chat'
import type { ContextUsage } from '../../../preload'
// 注入消息的 token 估算：与上下文分项同一套口径（CJK 一字一 token、其余 3.5 字符一 token）。
import { estimateTextTokens } from '../../../shared/context'
import { REQUEST_LOG_LIMIT } from '../../../shared/limits'

// 主进程 requestLog 的保留上限从 shared/limits 引（唯一来源）；本文件 re-export 给原有引用方。
export { REQUEST_LOG_LIMIT } from '../../../shared/limits'

/** grep / glob 没传 path 时的归并键（它们用 path 作搜索根，没传就是整个工作区，拿不到具体文件）。 */
export const NO_PATH = '（未填 path）'

/** 命令文本取不出第一个词时的占位（空命令 / 纯符号）。 */
export const NO_PROGRAM = '（无法识别）'

/** 一次技能加载（skill 工具调用）。 */
export interface SkillUse {
  name: string
  ok: boolean
}

/** 头部统计 + 事件计数（都是标量，每帧重算也便宜）。 */
export interface SessionSummary {
  /** 真实用户提问的轮数（后台通知 / 成员任务 / 定时任务回传 / quiet 的不算）。 */
  turns: number
  /** requestLog 条数（一步模型请求一条）。 */
  steps: number
  /** requestLog 这项数据在不在（旧会话缺省）。 */
  stepsKnown: boolean
  /** requestLog 已到保留上限（实际可能更多，只能显示 200+）。 */
  stepsCapped: boolean
  /** 成功的技能加载次数。 */
  skills: number
  /** 失败的技能加载次数。 */
  skillsFailed: number
  skillUses: SkillUse[]
  /** 模型回复数：含可见文本的 assistant 消息条数（DSH 的 answers）。 */
  answers: number
  /** compactLog 总条数（含失败）。 */
  compactions: number
  /** compactLog 里带 error 的条数（失败的压缩没改动上下文）。 */
  compactionFails: number
  /** 清空上下文的次数（展示消息里 cleared 块数）。 */
  clears: number
  /** 每次清空时「其上不再发给模型的条数」（按时间先后）。 */
  clearMarks: number[]
  /** 注入类：后台通知（含成员交差 / 定时任务回传）。 */
  injectNotify: number
  /** 注入类：成员任务（派给成员的消息）。 */
  injectTask: number
  /** 注入类：回合中插入的消息（insert 块）。 */
  injectInsert: number
  /** 注入类：压缩摘要块。 */
  compactionBlocks: number
  /** 注入类合计（= 后台通知 + 成员任务 + 插入 + 压缩摘要）。头部「上下文事件」的「注入」用它。 */
  injects: number
  /** 工具调用按名字汇总（次数降序）—— 「上下文统计」卡里的工具 chip 行。 */
  toolNames: Array<{ name: string; n: number }>
  /** 工具调用总次数（含未在 toolNames 里的；= 两者的和）。 */
  toolCalls: number
  /** 详情表（文件 / 命令）的缓存键：这个串没变就不必重算。 */
  structure: string
}

interface MsgDigest {
  turns: number
  /** 这条 assistant 消息算不算一条「模型回复」（有可见文本块）。 */
  answers: number
  tools: number
  running: number
  errors: number
  skills: number
  skillsFailed: number
  skillUses: SkillUse[]
  /** 这条消息里各工具名的次数（小数组：一条消息通常 1~5 个工具）。 */
  toolNames: Array<[string, number]>
  notify: number
  task: number
  insert: number
  compaction: number
  cleared: number
  clearMarks: number[]
}

const digests = new WeakMap<ChatMessage, MsgDigest>()

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** 一条消息对汇总的贡献（按对象缓存：流式时没变的消息直接命中）。 */
function digestOf(msg: ChatMessage): MsgDigest {
  const hit = digests.get(msg)
  if (hit) return hit
  const d: MsgDigest = {
    turns: 0,
    answers: 0,
    tools: 0,
    running: 0,
    errors: 0,
    skills: 0,
    skillsFailed: 0,
    skillUses: [],
    toolNames: [],
    notify: 0,
    task: 0,
    insert: 0,
    compaction: 0,
    cleared: 0,
    clearMarks: []
  }
  if (msg.role === 'user') {
    // 用户位但「不是用户说的话」的三种：后台通知（notify）、成员任务（task）、交差通知（quiet/handoff）。
    if (msg.notify) d.notify = 1
    else if (msg.task) d.task = 1
    else if (!msg.quiet && !msg.handoff) d.turns = 1
  }
  const names = new Map<string, number>()
  for (const b of msg.blocks ?? []) {
    switch (b.kind) {
      case 'text': {
        // 「模型回复」= 含可见文本的 assistant 消息（空文本不算——那是只有思考 / 工具调用的步）。
        if (msg.role === 'assistant' && b.text.trim() !== '') d.answers = 1
        break
      }
      case 'tool': {
        d.tools++
        names.set(b.name, (names.get(b.name) ?? 0) + 1)
        if (b.status === 'running') d.running++
        else if (b.status === 'error' || b.status === 'denied') d.errors++
        if (b.name === 'skill') {
          const ok = b.status !== 'error' && b.status !== 'denied'
          if (ok) d.skills++
          else d.skillsFailed++
          const name = str(asRecord(b.args).name) || '（未命名）'
          d.skillUses.push({ name, ok })
        }
        break
      }
      case 'insert':
        d.insert++
        break
      case 'compaction':
        d.compaction++
        break
      case 'cleared':
        d.cleared++
        d.clearMarks.push(b.count)
        break
      default:
        break
    }
  }
  if (names.size > 0) d.toolNames = [...names.entries()]
  digests.set(msg, d)
  return d
}

/** 单趟汇总：头部四个数 + 事件计数 + 详情表的缓存键。 */
export function summarize(messages: ChatMessage[], usage: ContextUsage | null): SessionSummary {
  let turns = 0
  let answers = 0
  let tools = 0
  let running = 0
  let errors = 0
  let skills = 0
  let skillsFailed = 0
  let notify = 0
  let task = 0
  let insert = 0
  let compactionBlocks = 0
  let clears = 0
  const skillUses: SkillUse[] = []
  const clearMarks: number[] = []
  const toolCounts = new Map<string, number>()
  for (const m of messages) {
    const d = digestOf(m)
    turns += d.turns
    answers += d.answers
    tools += d.tools
    running += d.running
    errors += d.errors
    skills += d.skills
    skillsFailed += d.skillsFailed
    if (d.skillUses.length > 0) skillUses.push(...d.skillUses)
    if (d.toolNames.length > 0) for (const [n, c] of d.toolNames) toolCounts.set(n, (toolCounts.get(n) ?? 0) + c)
    notify += d.notify
    task += d.task
    insert += d.insert
    compactionBlocks += d.compaction
    clears += d.cleared
    if (d.clearMarks.length > 0) clearMarks.push(...d.clearMarks)
  }
  const log = usage?.compactLog ?? []
  let compactionFails = 0
  for (const e of log) if (e.error) compactionFails++
  const steps = usage?.requestLog?.length ?? 0
  const first = messages[0]
  const last = messages[messages.length - 1]
  // 缓存键：条数 + 首尾消息 id + 工具块的结构计数（工具数 / 进行中 / 失败）+ 耗时表末条。
  // 流式打字只改 text 块，这些都不变；新增工具调用、状态变化（running → ok / error）或新来一条
  // toolSpans 才会变。耗时表末条要带上：打开面板时会重拉一次快照，toolSpans 可能比 messages 晚一步到。
  const spans = usage?.toolSpans
  const lastSpan = spans !== undefined && spans.length > 0 ? spans[spans.length - 1] : undefined
  const spanKey =
    spans === undefined
      ? 'noSpans'
      : `${spans.length}:${lastSpan !== undefined ? `${lastSpan.id}:${lastSpan.ms}` : ''}`
  const structure = [
    messages.length,
    first !== undefined ? first.id : '',
    last !== undefined ? last.id : '',
    turns,
    tools,
    running,
    errors,
    spanKey
  ].join('|')
  const toolNames = [...toolCounts.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
  return {
    turns,
    steps,
    stepsKnown: usage?.requestLog !== undefined,
    stepsCapped: steps >= REQUEST_LOG_LIMIT,
    skills,
    skillsFailed,
    skillUses,
    answers,
    compactions: log.length,
    compactionFails,
    clears,
    clearMarks,
    injectNotify: notify,
    injectTask: task,
    injectInsert: insert,
    compactionBlocks,
    injects: notify + task + insert + compactionBlocks,
    toolNames,
    toolCalls: tools,
    structure
  }
}

/**
 * 「上下文事件数」= 压缩记录条数（compactLog，含失败的——那也是一条事件、列表里同样列着）+ 清空次数。
 * 与 ContextEvents 列表的行数一致，用户数一下对得上。
 */
export function contextEventCount(s: SessionSummary): number {
  return s.compactions + s.clears
}

// ── 上下文事件 ───────────────────────────────────────────────────────────────

export type EventKind = 'inject' | 'compaction' | 'clear'

/**
 * 一条上下文事件（ContextEvents 卡的一行）。
 *
 * DSH 那边事件是宿主事件流的原始记录（kind / turn / step / tokens / time 齐全）；Deva 没有事件流，
 * 这里由三类来源拼出来，缺什么就缺什么（界面上显示 —，不编）：
 *   · 压缩 ← `contextUsage.compactLog`（有 at / turn / before / after / folded / error）；
 *   · 清空 ← 展示消息里的 `cleared` 块（只有「其上不再发给模型的条数」，**没有时间**）；
 *   · 注入 ← 展示消息里的后台通知 / 成员任务 / 定时任务交差 / 回合中插入 / 压缩摘要块，token 用
 *     `estimateTextTokens` 估（**没有时间**）。
 * 压缩摘要块与 compactLog 的条目说的是同一件事的两面（一次压缩动作 + 它注入的摘要），DSH 也把这两类分开列，
 * 所以两边都列；这样「注入」的条数才能与「会话统计」卡的 injects 对上。
 */
export interface ContextEventRow {
  /** 稳定 key（compaction 用 at+下标，其余用消息 id / 块下标）。 */
  key: string
  kind: EventKind
  /** 类型标签右侧那句话里的小前缀（如「后台通知」）。 */
  detail: string
  /** 主文字（DSH 的 label）。 */
  text: string
  /** 发生时刻（毫秒）；undefined = 这类事件没有时间记录。 */
  at?: number
  /** 第几轮（1 基，按用户位消息计）；0 = 算不出来。 */
  turn: number
  /** 相关 token：注入 = 估算加入量（+），压缩 = 净减量（−）；undefined = 拿不到。 */
  tokens?: number
  /** tokens 是否为估算（界面标 ≈）。 */
  tokensEstimated?: boolean
  /** 压缩：折叠条数。 */
  folded?: number
  /** 压缩：前后的输入量（null = 当时没有真实读数 / 还等下一次回报）。 */
  before?: number | null
  after?: number | null
  /** 压缩失败的原因（这一条没有改动上下文）。 */
  error?: string
}

/** 一条注入消息最长显示多少字（完整文本在悬停提示里）。 */
const EVENT_TEXT_MAX = 90

function oneLine(text: string, max = EVENT_TEXT_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 消息里第一段可见文字（用户位消息的正文）。 */
function firstTextOf(msg: ChatMessage): string {
  for (const b of msg.blocks ?? []) {
    if (b.kind === 'text' && b.text.trim() !== '') return b.text
    if (b.kind === 'insert' && b.text.trim() !== '') return b.text
  }
  return ''
}

/**
 * 遍历消息 + compactLog，按「发生顺序」返回所有能定位到的上下文事件。
 *
 * 拿不到的如实留空：注入与清空都没有时间（Deva 只在压缩记录里留时间戳），界面上显示 —。
 */
export function collectEvents(messages: ChatMessage[], usage: ContextUsage | null): ContextEventRow[] {
  const rows: ContextEventRow[] = []
  // 轮号按「用户位消息」计（与对话里 groupTurns 的轮下标同源）：通知 / 成员任务 / 交差通知也占一个用户位，
  // 但不是用户提问（summarize 的 turns 不计它们）。这里要给事件标「第几轮」，所以按位次计、并转成 1 基。
  let turnPos = 0
  for (const m of messages) {
    if (m.role === 'user') turnPos++
    const blocks = m.blocks ?? []
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      if (b.kind === 'cleared') {
        rows.push({
          key: `clear:${m.id}:${i}`,
          kind: 'clear',
          detail: '清空上下文',
          text: `其上 ${b.count} 条消息不再发给模型`,
          turn: turnPos
        })
      } else if (b.kind === 'insert') {
        const toks = Math.round(estimateTextTokens(b.text))
        rows.push({
          key: `insert:${m.id}:${i}`,
          kind: 'inject',
          detail: '回合中插入',
          text: oneLine(b.text),
          turn: turnPos,
          ...(toks > 0 ? { tokens: toks, tokensEstimated: true } : {})
        })
      } else if (b.kind === 'compaction') {
        // 压缩摘要块：它本身是一条"被注入进上下文"的摘要消息。压缩记录（compactLog）另有一行，
        // 两行说的是同一件事的两面（一次压缩动作 + 它注入的摘要），DSH 也把这两类分开列。
        const toks = Math.round(estimateTextTokens(b.summary))
        rows.push({
          key: `summary:${m.id}:${i}`,
          kind: 'inject',
          detail: '压缩摘要',
          text: oneLine(b.summary),
          turn: turnPos,
          ...(toks > 0 ? { tokens: toks, tokensEstimated: true } : {})
        })
      }
    }
    // 用户位但不是用户说的话：后台通知 / 成员任务 / 定时任务交差。这三种消息**有正文块**（正文就是通知文字），
    // 所以判据必须是这几个标记位，不能靠「blocks 为空」。
    if (m.role !== 'user') continue
    if (m.task === undefined && !m.notify && m.handoff === undefined && !m.quiet) continue
    const text = firstTextOf(m)
    const toks = text !== '' ? Math.round(estimateTextTokens(text)) : 0
    const inject = (detail: string, fallback: string): void => {
      rows.push({
        key: `inject:${m.id}`,
        kind: 'inject',
        detail,
        text: oneLine(text !== '' ? text : fallback),
        turn: turnPos,
        ...(toks > 0 ? { tokens: toks, tokensEstimated: true } : {})
      })
    }
    if (m.task !== undefined) inject('成员任务', `「${m.task.owner}」派来的任务：${m.task.title}`)
    else if (m.handoff !== undefined) inject('任务交差', '定时任务交来的结果')
    else if (m.notify) inject('后台通知', '后台任务通知')
    else inject('成员交差', '成员交差通知')
  }
  // 压缩：compactLog 是唯一带时间戳的记录，逐条列（含失败的）。
  const log = usage?.compactLog ?? []
  log.forEach((e, i) => {
    const net = e.before !== null && e.after !== null ? Math.max(0, e.before - e.after) : undefined
    rows.push({
      key: `compact:${e.at}:${i}`,
      kind: 'compaction',
      detail: e.error ? '压缩失败' : e.scope === 'manual' ? '手动压缩' : '自动压缩',
      text: e.error
        ? `压缩没生效：${e.error}`
        : `折叠 ${e.folded} 条消息为摘要${e.after === null ? '（净减量待下次用量回报）' : ''}`,
      at: e.at,
      turn: e.turn,
      ...(net !== undefined && net > 0 ? { tokens: net } : {}),
      folded: e.folded,
      before: e.before,
      after: e.after,
      ...(e.error !== undefined ? { error: e.error } : {}),
    })
  })
  return rows
}

// ── 文件活动 ─────────────────────────────────────────────────────────────────

export type FileOpKind = 'read' | 'write' | 'search'

/** 一条文件操作（展开某个文件时列出的那一行）。 */
export interface FileOpRow {
  /** 工具名（read_file / edit_file / grep …）。 */
  tool: string
  kind: FileOpKind
  /** 失败（error / denied）。 */
  failed: boolean
  /** 估算的增删行（edit_file / write_file 才有）。 */
  added: number
  removed: number
  /** 操作时间（毫秒）：来自 `toolSpans` 按工具调用 id 匹配；undefined = 没有记录。 */
  at?: number
  /** 参数摘要（读的 offset/limit、搜的 pattern、编辑的键……），仅供悬停查看。 */
  detail?: string
}

/** 一个被操作过的文件（或目录 / 未填 path）一行。 */
export interface FileRow {
  path: string
  reads: number
  writes: number
  searches: number
  /** 估算的新增行数（≈）。 */
  added: number
  /** 估算的删除行数（≈）。 */
  removed: number
  /** 失败（error / denied）的次数。 */
  errors: number
  /** 总操作次数（读 + 写 + 搜，排序用）。 */
  touches: number
  /** 逐条操作（展开行时列出；按发生顺序）。 */
  ops: FileOpRow[]
  /** 最近一次操作的时刻（毫秒）；undefined = 这条链上没有任何耗时记录。 */
  lastAt?: number
}

/** 工具名 → 文件操作类别（不是文件类工具返回 null）。 */
export function fileKindOf(name: string): FileOpKind | null {
  switch (name) {
    case 'read_file':
      return 'read'
    case 'write_file':
    case 'edit_file':
      return 'write'
    case 'grep':
    case 'glob':
      return 'search'
    default:
      return null
  }
}

/** 文本行数（空串算 0 行；与 dsh-context 的 linesOf 同算法）。 */
export function linesOf(text: string): number {
  if (text === '') return 0
  let n = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++
  return text.endsWith('\n') ? n : n + 1
}

/**
 * 遍历顶层工具块，按 path 归并成一行（带逐条操作明细）。
 *
 * 只统计顶层 `kind:'tool'` 块：子智能体的内层调用在历史重建里不保留入参（subagent 块的 children 恒为空），
 * 实时看得到、重开看不到，计进来会让数字对不上，所以统一不计。
 *
 * 操作时间取自 `contextUsage.toolSpans`（按工具调用 id 匹配）：主进程只记主轮、且只留最近 400 条，
 * 所以较早的操作没有时间（界面显示 —）。
 */
export function collectFiles(messages: ChatMessage[], usage: ContextUsage | null): FileRow[] {
  const spans = usage?.toolSpans
  const startedAt = new Map<string, number>()
  for (const t of spans ?? []) startedAt.set(t.id, t.startedAt)
  const rows = new Map<string, FileRow>()
  for (const m of messages) {
    const blocks = m.blocks
    if (!blocks || blocks.length === 0) continue
    for (const b of blocks) {
      if (b.kind !== 'tool') continue
      const kind = fileKindOf(b.name)
      if (kind === null) continue
      const args = asRecord(b.args)
      const raw = str(args.path).trim()
      const path = raw !== '' ? raw : NO_PATH
      let row = rows.get(path)
      if (row === undefined) {
        row = { path, reads: 0, writes: 0, searches: 0, added: 0, removed: 0, errors: 0, touches: 0, ops: [] }
        rows.set(path, row)
      }
      row.touches++
      const failed = b.status === 'error' || b.status === 'denied'
      if (failed) row.errors++
      // 行数增删是估算：edit_file 看 old_string → new_string 的行数，write_file 看 content 的行数
      // （覆盖写也按整份算，反映不了与旧文件的差）。失败的写不计行数。
      let added = 0
      let removed = 0
      if (kind === 'read') row.reads++
      else if (kind === 'search') row.searches++
      else {
        row.writes++
        if (!failed) {
          if (b.name === 'write_file') added = linesOf(str(args.content))
          else {
            added = linesOf(str(args.new_string))
            removed = linesOf(str(args.old_string))
          }
          row.added += added
          row.removed += removed
        }
      }
      const at = startedAt.get(b.id)
      if (at !== undefined && (row.lastAt === undefined || at > row.lastAt)) row.lastAt = at
      row.ops.push({
        tool: b.name,
        kind,
        failed,
        added,
        removed,
        ...(at !== undefined ? { at } : {}),
        ...(opDetailOf(b.name, args) !== '' ? { detail: opDetailOf(b.name, args) } : {})
      })
    }
  }
  return [...rows.values()].sort((a, b) => b.touches - a.touches || a.path.localeCompare(b.path))
}

/** 一条文件操作的参数摘要（展开时右侧那句小字）。 */
function opDetailOf(name: string, args: Record<string, unknown>): string {
  if (name === 'grep') {
    const pattern = str(args.pattern)
    const glob = str(args.glob)
    return [pattern !== '' ? `/${pattern}/` : '', glob !== '' ? glob : ''].filter((s) => s !== '').join(' · ')
  }
  if (name === 'glob') return str(args.pattern)
  if (name === 'read_file') {
    const offset = args.offset
    const limit = args.limit
    if (typeof offset === 'number' || typeof limit === 'number') {
      const from = typeof offset === 'number' ? offset : 1
      return typeof limit === 'number' ? `第 ${from} 行起 ${limit} 行` : `第 ${from} 行起`
    }
    return ''
  }
  if (name === 'edit_file') return str(args.old_string).split(/\r?\n/)[0] ?? ''
  return ''
}

// ── 语言徽章（照 DSH fileActivity.ts 的 CODE_LANGS）────────────────────────────

/**
 * 扩展名 → 徽章（label + 底色）。DSH 的 CODE_LANGS 之外，这里补了它归到 emoji 桶里的几种数据 / 文档格式
 * （.md / .json / .yaml / .css 已在前一组里）—— 用户点名要「.json→JSON、.md→MD」这种，emoji 图标不合适。
 */
const LANG_BADGES: ReadonlyArray<readonly [readonly string[], string, string]> = [
  [['tsx'], 'TSX', '#3178c6'],
  [['ts'], 'TS', '#3178c6'],
  [['js', 'jsx', 'mjs', 'cjs'], 'JS', '#f7df1e'],
  [['py', 'pyi', 'pyw'], 'PY', '#3572a5'],
  [['ipynb'], 'NB', '#da5b0b'],
  [['go'], 'GO', '#00add8'],
  [['rs'], 'RS', '#dea584'],
  [['java'], 'JV', '#b07219'],
  [['kt', 'kts'], 'KT', '#a97bff'],
  [['rb'], 'RB', '#701516'],
  [['php'], 'PHP', '#4f5d95'],
  [['cpp', 'cc', 'cxx', 'hpp'], 'C++', '#f34b7d'],
  [['cs'], 'C#', '#178600'],
  [['vue'], 'VUE', '#41b883'],
  [['svelte'], 'SV', '#ff3e00'],
  [['sh', 'bash', 'zsh', 'fish', 'ps1'], 'SH', '#89e051'],
  [['html', 'htm', 'xhtml'], 'HT', '#e34c26'],
  [['css', 'scss', 'sass', 'less', 'styl'], 'CSS', '#563d7c'],
  [['sql'], 'SQL', '#e38c00'],
  [['json', 'jsonc', 'json5', 'jsonl', 'ndjson'], 'JSON', '#8d8d8d'],
  [['yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env'], 'CFG', '#6f7f8f'],
  [['md', 'mdx', 'markdown', 'rst', 'adoc'], 'MD', '#2f6fa8'],
  [['xml'], 'XML', '#b9714a'],
  [['txt', 'log'], 'TXT', '#7a7a7a']
]

export interface LangBadge {
  label: string
  /** 底色（#rrggbb）。 */
  color: string
  /** 字色：底色够深就白字，浅底用深字（与 DSH 的 badgeTextColor 同算法）。 */
  text: string
}

/** 文件名的特例（DSH 的 LOCK_NAMES / 无扩展名的常见配置）：没有扩展名也要能认出来。 */
const NAME_BADGES: ReadonlyArray<readonly [readonly string[], string, string]> = [
  [['makefile', 'justfile', 'cmakelists.txt', 'dockerfile', 'jenkinsfile'], 'SH', '#89e051'],
  [['package.json', 'tsconfig.json', 'pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json'], 'JSON', '#8d8d8d']
]

/**
 * 由扩展名判语言徽章；认不出（或没有扩展名 / 未填 path）时返回 null（界面不画徽章，不硬塞占位图标）。
 *
 * 与 DSH 的差别：DSH 还会给目录、图片、锁文件、测试文件配 emoji 图标；Deva 这里只做语言徽章
 * （用户要的就是「由扩展名出来」的那个小色块）。
 */
export function langBadgeOf(path: string): LangBadge | null {
  if (path === NO_PATH) return null
  const base = path.replace(/^.*[\\/]/, '').toLowerCase()
  for (const [names, label, color] of NAME_BADGES) {
    if (names.includes(base)) return badgeOf(label, color)
  }
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = base.slice(dot + 1)
  for (const [exts, label, color] of LANG_BADGES) {
    if (exts.includes(ext)) return badgeOf(label, color)
  }
  return null
}

/** 徽章 + 字色（底色够深就白字，浅底用深字，与 DSH 的 badgeTextColor 同算法）。 */
function badgeOf(label: string, color: string): LangBadge {
  const n = parseInt(color.slice(1), 16)
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255
  return { label, color, text: lum < 0.6 ? '#ffffff' : '#1f2328' }
}

// ── 命令执行 ─────────────────────────────────────────────────────────────────

/** 一条 run_command 调用。 */
export interface CommandRow {
  id: string
  /** 命令原文（args.command）。 */
  cmd: string
  /** 从命令里解析出的程序名。 */
  program: string
  status: ToolStatus
  /** 耗时（毫秒）：来自 contextUsage.toolSpans 按 id 匹配；缺 = 没有记录（旧会话 / 超出 400 条上限）。 */
  ms?: number
  /** 开始时刻（毫秒）：同样来自 toolSpans；缺 = 没有记录。 */
  startedAt?: number
  /** 调用时给的用途说明（args.description）。 */
  description?: string
  /** 工具结果摘要（如「退出码 0」「超时」），仅作悬停提示。 */
  summary?: string
}

/** 「慢」的阈值（DSH 的 SLOW_MS = 10_000）。 */
export const SLOW_MS = 10_000

/** 值得注意的几条：最慢 / 失败最多 / 重复最多（DSH 的 attentionOf）。 */
export interface CommandAttention {
  slowest?: { cmd: string; ms: number }
  failing?: { program: string; count: number }
  repeats?: { cmd: string; count: number }
}

export interface CommandActivity {
  rows: CommandRow[]
  failed: number
  running: number
  /** 有耗时记录的那几条之和。 */
  knownMs: number
  /** 有耗时记录的条数。 */
  timed: number
  /** 耗时 ≥ SLOW_MS 的条数（「慢」筛选）。 */
  slow: number
  /** 按程序名汇总（次数降序）。 */
  programs: Array<{ name: string; n: number }>
  /** 值得注意的几条。 */
  attention: CommandAttention
}

const WRAPPERS = new Set(['env', 'nohup', 'exec', 'command', 'builtin', 'sudo', 'time'])
const CD_PREFIX = /^(?:cd|pushd)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;|\r?\n)\s*/
/** `VAR=x` 作为独立语句（后面跟 && / ; / 换行）：整句跳过，再看真正的命令。 */
const ASSIGN_STMT = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s*(?:&&|;|\r?\n)\s*/
/** `VAR=x` 作为命令前缀（后面跟空格）：只跳过赋值本身。 */
const ENV_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/
/** timeout 的带参选项：`-k 5`、`-s KILL`。 */
const TIMEOUT_OPT_ARG = /^-(?:k|s)\s+\S+\s+/
/** timeout 的不带参选项：`-v`、`--foreground`、`-k5` 之类。 */
const TIMEOUT_OPT = /^--?[A-Za-z][A-Za-z-]*(?:=\S+)?\s+/

/** 取第一个词（带引号的取引号内），返回 [词, 余下部分]。 */
function readHead(s: string): [string, string] {
  const q = s[0]
  if (q === '"' || q === "'") {
    const end = s.indexOf(q, 1)
    if (end < 0) return [s.slice(1), '']
    return [s.slice(1, end), s.slice(end + 1).trimStart()]
  }
  let e = 0
  while (e < s.length && !' \t\r\n;|&<>()$`'.includes(s[e])) e++
  return [s.slice(0, e), s.slice(e).trimStart()]
}

/** 程序名规整：去路径、去 .exe/.cmd/.bat/.ps1 后缀、小写；python3.12 之类归到 python。 */
function normalizeProgram(word: string): string {
  const base = word
    .replace(/^.*[\\/]/, '')
    .replace(/\.(exe|cmd|bat|ps1)$/i, '')
    .toLowerCase()
  if (/^python[\d.]*$/.test(base)) return 'python'
  return base
}

/**
 * 从命令文本里取程序名：跳过开头的 `cd … &&`、独立赋值语句 `VAR=x &&`、命令前缀 `VAR=x`、
 * 分组括号 `(`，以及 `env` / `nohup` / `exec` / `time` / `timeout <时长>` 这类包装，再取第一个词。
 *
 * 只取「第一个」程序：管道与分号后面的子命令不单独计（DSH 会切段统计，我们只按整条命令的第一个程序取）。
 */
export function programOf(cmd: string): string {
  let s = cmd.slice(0, 400).trim()
  if (s === '') return NO_PROGRAM
  for (let guard = 0; guard < 12; guard++) {
    if (s === '') return NO_PROGRAM
    // 前导括号 / 叹号 / 空白
    const lead = /^[({\s!]+/.exec(s)
    if (lead) {
      s = s.slice(lead[0].length)
      continue
    }
    const cd = CD_PREFIX.exec(s)
    if (cd) {
      s = s.slice(cd[0].length)
      continue
    }
    const assignStmt = ASSIGN_STMT.exec(s)
    if (assignStmt) {
      s = s.slice(assignStmt[0].length)
      continue
    }
    const env = ENV_PREFIX.exec(s)
    if (env) {
      s = s.slice(env[0].length)
      continue
    }
    const [word, rest] = readHead(s)
    if (word === '') return NO_PROGRAM
    const lower = normalizeProgram(word)
    if (lower === 'timeout') {
      // timeout [选项] 时长 命令 —— 跳过选项与时长，再看真正的命令
      let r = rest
      for (let g = 0; g < 6; g++) {
        const optArg = TIMEOUT_OPT_ARG.exec(r)
        if (optArg) {
          r = r.slice(optArg[0].length)
          continue
        }
        const opt = TIMEOUT_OPT.exec(r)
        if (opt) {
          r = r.slice(opt[0].length)
          continue
        }
        break
      }
      // 时长（可带单位 s/m/h/d，或纯数字）
      r = r.replace(/^\S+\s*/, '')
      s = r
      continue
    }
    if (WRAPPERS.has(lower)) {
      s = rest
      continue
    }
    return normalizeProgram(word) || NO_PROGRAM
  }
  return NO_PROGRAM
}

/**
 * 遍历顶层工具块里的 run_command，按「出现顺序」返回每一条，并汇总程序分布与耗时。
 *
 * 耗时取自 `contextUsage.toolSpans`（按工具调用 id 匹配）：主进程只记主轮、且只留最近 400 条，
 * 所以较早的命令会没有耗时（界面显示 —）。
 */
export function collectCommands(messages: ChatMessage[], usage: ContextUsage | null): CommandActivity {
  const spans = new Map<string, number>()
  const starts = new Map<string, number>()
  for (const t of usage?.toolSpans ?? []) {
    spans.set(t.id, t.ms)
    starts.set(t.id, t.startedAt)
  }
  const rows: CommandRow[] = []
  const counts = new Map<string, number>()
  let failed = 0
  let running = 0
  let knownMs = 0
  let timed = 0
  for (const m of messages) {
    const blocks = m.blocks
    if (!blocks || blocks.length === 0) continue
    for (const b of blocks) {
      if (b.kind !== 'tool' || b.name !== 'run_command') continue
      const args = asRecord(b.args)
      // 命令文本正常情况下在 `command`；但模型偶尔写错字段名（实测有 `cmd` / `CommandLine`），
      // 也有参数被截断时只剩 `__truncated:true`（那种根本没执行）。后者的命令是空串。
      const rawCmd = str(args.command) || str(args.cmd) || str(args.CommandLine)
      const truncated = args.__truncated === true
      const cmd = truncated ? '' : rawCmd
      const program = truncated || cmd === '' ? NO_PROGRAM : programOf(cmd)
      const ms = spans.get(b.id)
      const startedAt = starts.get(b.id)
      const description = str(args.description).trim()
      if (b.status === 'error') failed++
      if (b.status === 'running') running++
      if (ms !== undefined) {
        knownMs += ms
        timed++
      }
      if (!truncated) counts.set(program, (counts.get(program) ?? 0) + 1)
      rows.push({
        id: b.id,
        cmd,
        program,
        status: b.status,
        ...(ms !== undefined ? { ms } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(description !== '' ? { description } : {}),
        ...(b.summary !== undefined ? { summary: b.summary } : {})
      })
    }
  }
  const programs = [...counts.entries()]
    .map(([name, n]) => ({ name, n }))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
  // 值得注意的几条（照 DSH 的 attentionOf）：最慢（≥1s 才有意义）/ 失败最多的程序 / 重复最多的同一条命令。
  const attention: CommandAttention = {}
  let slowest: { cmd: string; ms: number } | undefined
  const failByProgram = new Map<string, number>()
  const repeats = new Map<string, number>()
  let slow = 0
  for (const r of rows) {
    const d = r.ms
    // 「未执行」的截断调用（cmd 为空 = 参数被截断、根本没跑）不算进「值得注意」的统计里：
    // 它既不是真的失败也不是真的慢，计进去会把「失败最多」永远占成「（无法识别）」。
    const notRun = r.cmd === ''
    const isFail = (r.status === 'error' || r.status === 'denied') && !notRun
    if (d !== undefined) {
      if (d >= SLOW_MS) slow++
      if (r.status !== 'running' && d >= 1000 && (slowest === undefined || d > slowest.ms)) slowest = { cmd: r.cmd, ms: d }
    }
    if (isFail) failByProgram.set(r.program, (failByProgram.get(r.program) ?? 0) + 1)
    if (r.status !== 'running' && !notRun) repeats.set(r.cmd, (repeats.get(r.cmd) ?? 0) + 1)
  }
  if (slowest !== undefined) attention.slowest = slowest
  let failing: { program: string; count: number } | undefined
  for (const [program, count] of failByProgram) if (failing === undefined || count > failing.count) failing = { program, count }
  if (failing !== undefined) attention.failing = failing
  let top: { cmd: string; count: number } | undefined
  for (const [cmd, count] of repeats) if (count >= 2 && (top === undefined || count > top.count)) top = { cmd, count }
  if (top !== undefined) attention.repeats = top
  return { rows, failed, running, knownMs, timed, slow, programs, attention }
}

/** 毫秒 → 「850 ms」/「1.2 s」/「2 分 5 秒」；没有记录给「—」。 */
export function fmtMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : String(Math.round(s))} s`
  const m = Math.floor(s / 60)
  const rs = Math.round(s % 60)
  return `${m} 分 ${rs} 秒`
}
