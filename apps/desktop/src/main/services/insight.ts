/**
 * 跨会话洞察页的数据层（主进程）。
 *
 * **为什么需要这个模块**：会话的用量读数（requestLog / turnStats / toolSpans / lastPromptParts …）
 * 只落在各自的 `~/.deva/data/chats/<id>.json` 里，而 `ChatSessionMeta`（左侧列表用）与
 * `chat:list-sessions` 一个用量字段都没有。要做「跨会话」的统计，只能新增一条主进程 IPC
 * 自己扫目录。
 *
 * **与上游 dsh-context 的关系**：数据形状（按日分桶、工具/技能/命令计数）参考了
 * bowenliang123/dsh-context v0.92.0 的 `host/overview*.ts` 与 `shared/days.ts`
 * （Apache-2.0），**但不搬它的磁盘分片缓存**（64 分片 + 原子替换 + 版本号 + sweep）。
 * 本机只有 30~40 个会话文件、单文件最大几 MB，每次打开洞察页现扫一遍、实测约 0.3~0.5 秒，
 * 加缓存反而多出失效逻辑（「缓存何时该失效」比「现扫」更易错）。
 *
 * **两个 IPC，分两段拉**：
 *   · `insight:overview` —— 会话列表 + KPI + 7 天柱 + 8 周热力图 + 工具排行（首屏就要）。
 *   · `insight:tallies`  —— 技能加载 + 命令执行（要额外读 messages 与压缩分片，滚到那块再拉）。
 *
 * **怎么读得快**：会话文件是几 MB 的 JSON，其中 `messages` 占 90% 以上，而 overview 一项
 * 都用不到它。所以先用一个「顶层键挑选器」（pickTopLevelKeys）把需要的键切出来再 JSON.parse
 * ——实测 38 个文件 / 42 MB 从 0.45 秒降到 0.15 秒，也省掉 40 MB 字符串分配。挑不出来时
 * 退回整份 JSON.parse（正确性优先）。
 */

import { ipcMain } from 'electron'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { getDevaHome } from './config'
import { busySessions, compacting } from './chat-state'
import {
  dayKeyOf,
  type InsightDayBucket,
  type InsightOverview,
  type InsightSession,
  type InsightSessionKind,
  type InsightSubagentUsage,
  type InsightTallies,
  type InsightTally,
  type AssocLabel,
  type AssocLogPayload,
  type AssocLogRow
} from '../../shared/insight'
import { REQUEST_LOG_LIMIT } from '../../shared/limits'
import { summarizeSubagentIndex } from './subagent-usage'



/** 读文件并发：太小体现不出异步收益、太大会把磁盘打满（实测 4 在 SSD 上最稳）。 */
const READ_CONCURRENCY = 4

/** 洞察页用得上的顶层键（其余一律不解析，见文件头「怎么读得快」）。 */
const OVERVIEW_KEYS: ReadonlySet<string> = new Set([
  'id',
  'title',
  'createdAt',
  'updatedAt',
  'focusRoot',
  'archived',
  'parentId',
  'lastInputTokens',
  'lastPromptParts',
  'messageMix',
  'requestLog',
  'turnStats',
  'toolSpans',
  'requestLogLimit'
])

// ── 顶层键挑选器（JSON 结构的轻量扫描，不解析整份）────────────────────────

function scanString(text: string, from: number): number {
  let i = from + 1
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (c === 92 /* \ */) {
      i += 2
      continue
    }
    if (c === 34 /* " */) return i + 1
    i += 1
  }
  return i
}

function skipValue(text: string, from: number): number {
  const c = text.charCodeAt(from)
  if (c === 34) return scanString(text, from)
  if (c === 123 || c === 91) {
    let depth = 0
    let i = from
    while (i < text.length) {
      const ch = text.charCodeAt(i)
      if (ch === 34) {
        i = scanString(text, i)
        continue
      }
      if (ch === 123 || ch === 91) depth += 1
      else if (ch === 125 || ch === 93) {
        depth -= 1
        if (depth === 0) return i + 1
      }
      i += 1
    }
    return i
  }
  let i = from
  while (i < text.length) {
    const ch = text.charCodeAt(i)
    if (ch === 44 || ch === 125 || ch === 93) break
    i += 1
  }
  return i
}

function isSpace(c: number): boolean {
  return c === 32 || c === 10 || c === 13 || c === 9
}

/**
 * 从一份 JSON 对象文本里只切出 wanted 里的顶层键，拼成一个新的 JSON 对象串。
 * 认不出来（不是对象 / 结构异常 / 找不到结束括号）返回 null，调用方回退整份 JSON.parse。
 */
export function pickTopLevelKeys(raw: string, wanted: ReadonlySet<string>): string | null {
  let text = raw
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let i = text.indexOf('{')
  if (i < 0) return null
  i += 1
  const parts: string[] = []
  for (;;) {
    while (i < text.length && (isSpace(text.charCodeAt(i)) || text.charCodeAt(i) === 44)) i += 1
    if (i >= text.length) return null
    if (text.charCodeAt(i) === 125) break
    if (text.charCodeAt(i) !== 34) return null
    const keyEnd = scanString(text, i)
    const key = text.slice(i, keyEnd)
    i = keyEnd
    while (i < text.length && isSpace(text.charCodeAt(i))) i += 1
    if (text.charCodeAt(i) !== 58) return null
    i += 1
    while (i < text.length && isSpace(text.charCodeAt(i))) i += 1
    const valueStart = i
    const valueEnd = skipValue(text, i)
    if (valueEnd <= valueStart) return null
    if (wanted.has(JSON.parse(key) as string)) parts.push(`${key}:${text.slice(valueStart, valueEnd)}`)
    i = valueEnd
    while (i < text.length && isSpace(text.charCodeAt(i))) i += 1
    if (text.charCodeAt(i) === 44) i += 1
  }
  return `{${parts.join(',')}}`
}

// ── 读盘 ───────────────────────────────────────────────────────────────

function chatsDir(): string {
  return join(getDevaHome(), 'data', 'chats')
}

async function listSessionFiles(): Promise<string[]> {
  try {
    const names = await fsp.readdir(chatsDir())
    // 只认 <id>.json：`_index.json` 是索引，`.json.bak-*` 是历史备份，`.compacted-*.jsonl` 是分片。
    return names.filter((n) => n.endsWith('.json') && n !== '_index.json')
  } catch {
    return []
  }
}

async function readText(dir: string, name: string): Promise<string | null> {
  try {
    const text = await fsp.readFile(join(dir, name), 'utf8')
    // 剥 BOM：历史上踩过（BOM 会让 JSON.parse 直接把整份当空）。
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  } catch {
    return null
  }
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next
      next += 1
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

// ── 会话文件里的形状（只声明用到的字段）──────────────────────────────────

interface RawRequest {
  at?: number
  input?: number
  output?: number
  cacheRead?: number
}

interface RawTurn {
  startedAt?: number
  totalMs?: number
}

interface RawSpan {
  name?: string
  startedAt?: number
  ms?: number
}

interface RawSession {
  id?: string
  title?: string
  createdAt?: number
  updatedAt?: number
  focusRoot?: string | null
  archived?: boolean
  parentId?: string
  lastInputTokens?: number
  lastPromptParts?: { system?: number; tools?: number; messages?: number }
  messageMix?: InsightSession['messageMix']
  requestLog?: RawRequest[]
  turnStats?: RawTurn[]
  toolSpans?: RawSpan[]
  requestLogLimit?: number
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function parsePicked(text: string): RawSession | null {
  const picked = pickTopLevelKeys(text, OVERVIEW_KEYS)
  if (picked !== null) {
    try {
      const s = JSON.parse(picked) as RawSession
      if (s && typeof s.id === 'string') return s
    } catch {
      /* 挑出来的不是合法 JSON → 走下面的整份解析 */
    }
  }
  try {
    const s = JSON.parse(text) as RawSession
    return s && typeof s.id === 'string' ? s : null
  } catch {
    return null
  }
}

// ── 聚合 ───────────────────────────────────────────────────────────────

function emptyDay(): InsightDayBucket {
  return { tokens: 0, input: 0, output: 0, cacheRead: 0, requests: 0, turns: 0, toolCalls: 0, toolsMs: 0, turnMs: 0 }
}

/**
 * 该会话派出的子智能体的消耗（2026-12-20 加）。
 *
 * 数据源：`<DEVA_HOME>/data/subagents/<会话 id>/_index.json`（每会话一份小索引，含每个子智能体的
 * `usage` 累计；见 subagent-store.ts 的 SubagentMeta）。不读 sub-*.json 大文件（每个可达 MB 级）。
 * 汇总口径在 subagent-usage.ts 的 summarizeSubagentIndex（纯函数，有自测）。
 */
async function scanSubagentUsage(sessionId: string): Promise<InsightSubagentUsage | undefined> {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '')
  if (safe === '') return undefined
  let text: string
  try {
    text = await fsp.readFile(join(getDevaHome(), 'data', 'subagents', safe, '_index.json'), 'utf8')
  } catch {
    return undefined
  }
  try {
    return summarizeSubagentIndex(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text))
  } catch {
    return undefined
  }
}

/** 会话归类：成员会话（有 parentId）→ 任务会话（id 以 task- 开头）→ 普通对话。 */
function kindOf(id: string, parentId: string | undefined): InsightSessionKind {
  if (typeof parentId === 'string' && parentId !== '') return 'member'
  if (id.startsWith('task-')) return 'task'
  return 'chat'
}

function toTallyList(map: Map<string, InsightTally>): InsightTally[] {
  return [...map.values()].sort((a, b) => b.n - a.n || (b.last ?? 0) - (a.last ?? 0) || a.name.localeCompare(b.name))
}

/**
 * 扫全部会话文件，聚合成洞察页首屏要的数据。
 * 每次调用都现扫（不缓存）；读不出来的文件计入 `unreadable`，不抛错。
 */
export async function scanOverview(): Promise<InsightOverview> {
  const dir = chatsDir()
  const names = await listSessionFiles()
  // 正在跑的会话：跑回合的（busySessions）+ 正在压缩的（compacting），与 chat-state 的 historyLocked 同源。
  const busy = new Set<string>([...busySessions.keys(), ...compacting])
  const toolMap = new Map<string, InsightTally>()
  let unreadable = 0

  const sessions: InsightSession[] = []

  await mapLimit(names, READ_CONCURRENCY, async (name) => {
    const text = await readText(dir, name)
    if (text === null) {
      unreadable += 1
      return
    }
    const s = parsePicked(text)
    if (s === null) {
      unreadable += 1
      return
    }
    const id = s.id ?? ''
    const days: Record<string, InsightDayBucket> = {}
    const dayOf = (at: unknown): InsightDayBucket | null => {
      const t = typeof at === 'number' && Number.isFinite(at) ? at : NaN
      const key = dayKeyOf(t)
      if (key === null) return null
      return (days[key] ??= emptyDay())
    }

    for (const r of s.requestLog ?? []) {
      const bucket = dayOf(r?.at)
      if (bucket === null) continue
      const input = num(r.input)
      const output = num(r.output)
      bucket.input += input
      bucket.output += output
      bucket.cacheRead += num(r.cacheRead)
      // 计费 token：input 已含缓存命中/写入（与胶囊的「已用」同口径），再加输出。
      bucket.tokens += input + output
      bucket.requests += 1
    }
    for (const t of s.turnStats ?? []) {
      const bucket = dayOf(t?.startedAt)
      if (bucket === null) continue
      bucket.turns += 1
      bucket.turnMs += num(t.totalMs)
    }
    for (const sp of s.toolSpans ?? []) {
      const bucket = dayOf(sp?.startedAt)
      const nameOfTool = typeof sp?.name === 'string' ? sp.name : ''
      if (bucket !== null) {
        bucket.toolCalls += 1
        bucket.toolsMs += num(sp.ms)
      }
      if (nameOfTool === '') continue
      const startedAt = num(sp.startedAt)
      const prev = toolMap.get(nameOfTool)
      if (prev === undefined) toolMap.set(nameOfTool, { name: nameOfTool, n: 1, last: startedAt })
      else {
        prev.n += 1
        if (startedAt > (prev.last ?? 0)) prev.last = startedAt
      }
    }

    const rawParts = s.lastPromptParts
    const parts =
      rawParts !== undefined && rawParts !== null && typeof rawParts === 'object'
        ? { system: num(rawParts.system), tools: num(rawParts.tools), messages: num(rawParts.messages) }
        : undefined
    const logLength = Array.isArray(s.requestLog) ? s.requestLog.length : 0
    const limit = typeof s.requestLogLimit === 'number' && s.requestLogLimit > 0 ? s.requestLogLimit : REQUEST_LOG_LIMIT
    // 该会话派出的子智能体消耗（2026-12-20）：只读 _index.json 小文件；没派出过 → undefined。
    const subagents = await scanSubagentUsage(id)

    sessions.push({
      id,
      title: typeof s.title === 'string' ? s.title : '',
      createdAt: num(s.createdAt),
      updatedAt: num(s.updatedAt),
      focusRoot: typeof s.focusRoot === 'string' && s.focusRoot !== '' ? s.focusRoot : null,
      archived: s.archived === true,
      kind: kindOf(id, s.parentId),
      running: busy.has(id),
      contextTokens: num(s.lastInputTokens),
      days,
      ...(parts !== undefined ? { parts } : {}),
      ...(s.messageMix !== undefined && s.messageMix !== null ? { messageMix: s.messageMix } : {}),
      ...(subagents !== undefined ? { subagents } : {}),
      // 已达保留上限：更早的请求没有记录、不在统计里（界面要注明口径）。
      clipped: logLength >= limit
    })
  })

  sessions.sort((a, b) => b.updatedAt - a.updatedAt)

  return {
    generatedAt: Date.now(),
    today: dayKeyOf(Date.now()) ?? '',
    unreadable,
    sessions,
    tools: toTallyList(toolMap)
  }
}

// ── 技能加载 / 命令执行（第二段，需要 messages 与压缩分片）────────────────

/**
 * 一条 run_command 命令 → 它「主要」调用的程序名。
 *
 * **简化版解析**（不是完整的 shell 词法分析器）：按引号外的 `&&` / `||` / `;` / `|` / 换行 切段，
 * 跳过 `cd`、环境变量赋值、shell 关键字这些不带程序的段，取**第一个真正的程序名**，
 * 去掉路径与 .exe/.cmd/.bat 后缀。
 *
 * 只取一个：**管道/分号之后的子命令不单独计**（`cd x && python a.py` 计到 python；
 * `grep a | head` 只计 grep，不额外计 head）。上游 dsh-context 用约 300 行的完整
 * bash/pwsh tokenizer 逐段计数；这里刻意不做——误差写在该卡片的脚注里。
 */
export function programOfCommand(cmd: string): string | null {
  for (const raw of splitSegments(cmd)) {
    let seg = raw.trim()
    // 剥前导符号 / 赋值 / 关键字 / 包装器（最多若干轮，防恶意输入转圈）。
    for (let guard = 0; guard < 24 && seg !== ''; guard++) {
      seg = seg.replace(/^[\s({!]+/, '')
      if (seg === '') break
      // 形如 `NAME=value` 的赋值（value 可带引号）：整份剥掉，继续找后面的词。
      const assign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]*)\s*/.exec(seg)
      if (assign !== null) {
        seg = seg.slice(assign[0].length)
        continue
      }
      const head = firstWord(seg)
      const lower = head.toLowerCase()
      // 声明类内建（export / local / …）：这一段只是在设变量，没有程序，跳过整段。
      if (DECL_BUILTINS.has(lower)) {
        seg = ''
        break
      }
      // 控制流关键字（if / then / else / for …）：这一段不是在跑某个程序，整段跳过。
      if (CONTROL_SKIP.has(lower)) {
        seg = ''
        break
      }
      // `do` 之后紧跟着真正的命令（`do python x`）：剥掉关键字、在同一段里继续找词。
      if (lower === 'do') {
        seg = seg.slice(head.length).replace(/^\s+/, '')
        continue
      }
      // 包装器（env / sudo / timeout …）：剥掉它连同它的选项 / 赋值 / 纯数字参数。
      if (WRAPPERS.has(lower)) {
        let rest = seg.slice(head.length)
        rest = rest.replace(/^(?:\s+(?:-\S+|[A-Za-z_][A-Za-z0-9_]*=\S*|\d+(?:\.\d+)?))*\s*/, '')
        seg = rest
        continue
      }
      break
    }
    if (seg === '') continue
    const word = firstWord(seg)
    if (word === '') continue
    const name = normalizeProgram(word)
    if (name === null) continue
    if (NAV_PROGRAMS.has(name.toLowerCase())) continue
    return name
  }
  return null
}

/**
 * 控制流关键字：段首是它们时整段跳过（条件 / 循环头里那个词不是「这次调用了哪个程序」）。
 * `do` 例外——`do python x` 里后面紧跟的就是真正的程序，单独处理（见 programOfCommand）。
 */
const CONTROL_SKIP = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'done', 'case', 'esac',
  'function', 'select', 'coproc', 'end', 'begin', 'param', 'try', 'catch', 'finally', 'switch', 'foreach'
])

/** 只设变量的内建（这些段整段跳过，后面的词不是程序）。 */
const DECL_BUILTINS = new Set(['export', 'local', 'declare', 'readonly', 'typeset'])

/** 程序包装器：真正要计的是它们后面的那个程序。 */
const WRAPPERS = new Set(['env', 'sudo', 'doas', 'time', 'nohup', 'nice', 'command', 'exec', 'stdbuf', 'caffeinate', 'timeout'])

/** cd / pushd 这类导航命令：跳过它继续找真正的程序。 */
const NAV_PROGRAMS = new Set(['cd', 'pushd', 'popd', 'chdir', 'set-location', 'sl'])

function splitSegments(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (quote !== '') {
      cur += c
      if (c === quote) quote = ''
      else if (c === '\\' && i + 1 < cmd.length) cur += cmd[++i]
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      cur += c
      continue
    }
    if (c === '\n' || c === ';') {
      out.push(cur)
      cur = ''
      continue
    }
    if (c === '&' || c === '|') {
      // && / || 算一个分隔符；单个 & / | 也算（后台 / 管道）。
      if ((c === '&' || c === '|') && cmd[i + 1] === c) i += 1
      out.push(cur)
      cur = ''
      continue
    }
    cur += c
  }
  out.push(cur)
  return out
}

function firstWord(seg: string): string {
  const c = seg[0]
  if (c === '"' || c === "'") {
    const close = seg.indexOf(c, 1)
    return close < 0 ? seg.slice(1) : seg.slice(1, close)
  }
  const m = /^\S+/.exec(seg)
  return m === null ? '' : m[0]
}

function normalizeProgram(word: string): string | null {
  if (word === '') return null
  const lower = word.toLowerCase()
  if (CONTROL_SKIP.has(lower) || lower === 'do' || DECL_BUILTINS.has(lower) || WRAPPERS.has(lower)) return null
  // 变量展开（$X）、通配（*）、以 - 开头的选项、`2>` 这类重定向碎片（`2>&1` 被 `&` 切开后的残段）都不是程序名。
  if (/^[$%*?!]/.test(word) || word.startsWith('-')) return null
  if (/^\d/.test(word) || /^[<>&]+$/.test(word)) return null
  const base = word.split(/[\\/]/).pop() ?? word
  const stripped = base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
  if (stripped === '' || /^[.-]+$/.test(stripped)) return null
  return stripped
}

/** 一条消息里 tool_use 块的最小形状（只读 name 与 input）。 */
interface RawToolUse {
  type?: string
  id?: string
  name?: string
  input?: unknown
}

interface RawMessage {
  content?: unknown
}

function toolUsesOf(messages: RawMessage[]): RawToolUse[] {
  const out: RawToolUse[] = []
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue
    for (const part of m.content as RawToolUse[]) {
      if (part && part.type === 'tool_use' && typeof part.name === 'string') out.push(part)
    }
  }
  return out
}

/**
 * 技能加载次数 + 命令程序名次数（洞察页第二段）。
 *
 * 数据来源是 `messages[]` 里 `type: 'tool_use'` 的块：
 *   · 技能 —— `name === 'skill'`，取 `input.name`。消息没有时间戳，故**只有次数、没有最近时间**。
 *   · 命令 —— `name === 'run_command'`，取 `input.command` 经 programOfCommand 解析。
 *
 * 为什么还要读 `.jsonl` 分片：压缩后旧消息被搬去 `<id>.compacted-*.jsonl` 了（模型已看不到，
 * 但统计要覆盖更早的历史）。主文件与分片可能指向同一条调用（id 相同）→ 用 id 去重。
 */
export async function scanTallies(): Promise<InsightTallies> {
  const dir = chatsDir()
  const names = await listSessionFiles()
  const skills = new Map<string, InsightTally>()
  const cmds = new Map<string, InsightTally>()
  const seen = new Set<string>()
  let unreadable = 0

  const bump = (map: Map<string, InsightTally>, name: string): void => {
    const prev = map.get(name)
    if (prev === undefined) map.set(name, { name, n: 1 })
    else prev.n += 1
  }

  const tally = (messages: RawMessage[]): void => {
    for (const part of toolUsesOf(messages)) {
      const id = typeof part.id === 'string' ? part.id : ''
      if (id !== '' && seen.has(id)) continue
      if (id !== '') seen.add(id)
      const input = (part.input ?? {}) as { name?: unknown; command?: unknown }
      if (part.name === 'skill') {
        const skillName = typeof input.name === 'string' ? input.name.trim() : ''
        if (skillName !== '') bump(skills, skillName)
      } else if (part.name === 'run_command') {
        const command = typeof input.command === 'string' ? input.command : ''
        const program = programOfCommand(command)
        if (program !== null) bump(cmds, program)
      }
    }
  }

  await mapLimit(names, READ_CONCURRENCY, async (name) => {
    const text = await readText(dir, name)
    if (text === null) {
      unreadable += 1
      return
    }
    let s: RawSession & { messages?: RawMessage[]; compacted?: { file?: string } }
    try {
      s = JSON.parse(text) as typeof s
    } catch {
      unreadable += 1
      return
    }
    if (!s || typeof s.id !== 'string') {
      unreadable += 1
      return
    }
    if (Array.isArray(s.messages)) tally(s.messages)
    const file = s.compacted?.file
    if (typeof file === 'string' && file !== '') {
      const lines = await readText(dir, file)
      if (lines === null) return
      for (const line of lines.split('\n')) {
        // 只有 tool_use 的行才值得 parse（分片里绝大多数是正文，parse 它们纯属浪费）。
        if (line === '' || !line.includes('"tool_use"')) continue
        try {
          tally([JSON.parse(line) as RawMessage])
        } catch {
          /* 单行坏了跳过：它是历史记录，不该让整张统计卡失效 */
        }
      }
    }
  })

  return {
    generatedAt: Date.now(),
    skills: toTallyList(skills),
    cmds: toTallyList(cmds),
    unreadable
  }
}

/** 联想日志的路径（<DEVA_HOME>/data/memory-assoc.jsonl）与标注文件（memory-assoc-labels.jsonl）。 */
function assocLogFile(): string {
  return join(getDevaHome(), 'data', 'memory-assoc.jsonl')
}
function assocLabelFile(): string {
  return join(getDevaHome(), 'data', 'memory-assoc-labels.jsonl')
}

/** 读记忆条目 id → 「标题 + 正文」（全局 / 各角色 / 各项目）。只用来给「记忆联想」页签显示原文。 */
async function assocContents(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const home = getDevaHome()
  const add = async (file: string): Promise<void> => {
    try {
      const raw = await fsp.readFile(file, 'utf8')
      const d = JSON.parse(raw) as { entries?: { id?: string; title?: string; body?: string }[] }
      for (const e of d.entries ?? [])
        if (e && typeof e.id === 'string')
          out.set(e.id, [e.title ?? '', e.body ?? ''].join('\n').trim())
    } catch {
      /* 文件不存在 / 坏了：跳过 */
    }
  }
  await add(join(home, 'memory.json'))
  try {
    for (const f of await fsp.readdir(join(home, 'personas', 'memory'))) {
      if (f.endsWith('.json')) await add(join(home, 'personas', 'memory', f))
    }
  } catch {
    /* 没有角色记忆目录 */
  }
  try {
    for (const d of await fsp.readdir(join(home, 'projects'))) {
      await add(join(home, 'projects', d, 'memory.json'))
    }
  } catch {
    /* 没有 projects 目录 */
  }
  return out
}

/**
 * 读「记忆联想」日志（洞察页 → 记忆联想页签）。
 * limit：取最近多少行（默认 300）；total 是日志总行数。只读，不改文件。
 */
export async function scanAssocLog(limit = 300): Promise<AssocLogPayload> {
  const now = Date.now()
  let lines: string[] = []
  try {
    const raw = await fsp.readFile(assocLogFile(), 'utf8')
    lines = raw.split('\n').filter((l) => l.trim() !== '')
  } catch {
    /* 还没有日志 */
  }
  const total = lines.length
  const rows: AssocLogRow[] = []
  for (const l of lines.slice(-Math.max(1, limit))) {
    try {
      const d = JSON.parse(l) as AssocLogRow
      if (d && typeof d.sessionId === 'string') rows.push(d)
    } catch {
      /* 坏行跳过 */
    }
  }
  rows.reverse() // 新的在前
  const labels: AssocLabel[] = []
  try {
    const raw = await fsp.readFile(assocLabelFile(), 'utf8')
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue
      try {
        const d = JSON.parse(l) as AssocLabel
        if (d && d.verdict) labels.push(d)
      } catch {
        /* skip */
      }
    }
  } catch {
    /* 还没标注过 */
  }
  const all = await assocContents()
  const contents: Record<string, string> = {}
  for (const r of rows) {
    for (const t of r.top ?? []) if (all.has(t.id) && contents[t.id] === undefined) contents[t.id] = all.get(t.id) ?? ''
    for (const id of r.picked ?? []) if (all.has(id) && contents[id] === undefined) contents[id] = all.get(id) ?? ''
  }
  return { generatedAt: now, total, rows, contents, labels }
}

/** 写一条人工标注（「准 / 不准」）到 memory-assoc-labels.jsonl（追加，一行一条）。 */
export async function writeAssocLabel(label: Omit<AssocLabel, 'ts'> & { ts?: number }): Promise<{ ok: boolean }> {
  try {
    const line: AssocLabel = {
      ts: label.ts ?? Date.now(),
      sessionId: label.sessionId,
      step: label.step,
      verdict: label.verdict,
      picked: label.picked ?? []
    }
    await fsp.mkdir(join(getDevaHome(), 'data'), { recursive: true })
    await fsp.appendFile(assocLabelFile(), `${JSON.stringify(line)}\n`, 'utf8')
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

/** 注册洞察页的 IPC（在 main/index.ts 的 registerChatIpc 旁边调用）。 */
export function registerInsightIpc(): void {
  ipcMain.handle('insight:overview', (): Promise<InsightOverview> => scanOverview())
  ipcMain.handle('insight:tallies', (): Promise<InsightTallies> => scanTallies())
  ipcMain.handle('insight:assocLog', (_e, limit?: number): Promise<AssocLogPayload> => scanAssocLog(limit))
  ipcMain.handle(
    'insight:assocLabel',
    (_e, label: Omit<AssocLabel, 'ts'> & { ts?: number }): Promise<{ ok: boolean }> => writeAssocLabel(label)
  )
}
