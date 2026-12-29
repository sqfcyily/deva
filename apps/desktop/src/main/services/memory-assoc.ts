/**
 * 记忆主动联想（memory association）· 主进程落地层：读记忆文件、读配置、写日志、给 agent-loop 用。
 *
 * 纯计算（分词 / 索引 / 打分 / 去重 / 阈值 / 拼块）全在 `memory-assoc-core.ts`（不碰 fs，便于自测）；
 * 这里只干四件事：
 *  ① **池子**：全局活跃记忆 + 当前工作区的项目私有记忆 + 全局遗忘区（归档）→ `buildPool` 去重折叠 → 倒排索引，
 *     按相关文件的 mtime 缓存（变了才重建，照 tasks.ts 的 refreshIfDiskChanged 套路）。
 *     **归档默认进池（2026-12-24 用户拍板）**：遗忘区是「想不起来的旧经验」，本来就该被联想捞出来；
 *     前提是 `buildPool` 的 ④ 要把「与活跃记忆重复的旧版」剔掉（originalId 指向活跃 / token 覆盖率 ≥0.55 / Jaccard ≥0.7）——
 *     2026-12-23 评审里被挑中 69 个 id 全是归档旧版，是因为当时 ④ 只有 bigram 0.7 一道、拦不住改写过的旧版；
 *     2026-12-24 第二轮评审又发现「纯活跃池 = 记忆清单」，挂上清单后触发为 0 —— 所以归档必须回来。
 *     `config.memoryAssoc.includeArchive=false` 可手动关掉归档（只剩活跃池）。
 *  ② **配置**：`config.memoryAssoc`（缺省 = `{ enabled: true, mode: 'shadow', includeArchive: true }`）；
 *  ③ **日志**：每次算完往 `<DEVA_HOME>/data/memory-assoc.jsonl` 追加一行（shadow 与 inject 都写）；
 *     **shadow 下也模拟冷却**（2026-12-24）：shadow 不把 assoc 块挂进历史 → 「每 3 步一次 / 同 id 20 步 / 已注过」不生效 →
 *     同一查询每步都 ok。这里用进程内 Map 记「假如注了」的步号与 id，下次算时经 `AssocPickOptions.sim` 传进纯函数核；
 *  ④ **对外入口** `assocPartFor()`：shadow 只记分返回 null，inject 才返回 TextPart。
 *
 * **默认 shadow 不是保守，是必须**：谁也不知道阈值 3.0 在这台机器的记忆上会不会天天触发。
 * 先用 shadow 跑一段、看 jsonl 里的分布（`reason` 与 `top[0].score`），确认命中率合理再改 inject。
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'fs'
import { dirname, join } from 'path'
import type { Message, TextPart } from '../providers/types'
import { getConfig, getDevaHome } from './config'
import { GLOBAL_SCOPE, listMemories, memoryPath } from './memory'
import {
  ASSOC_DEFAULT_BUDGET_CHARS,
  ASSOC_DEFAULT_COOLDOWN_STEPS,
  ASSOC_DEFAULT_MAX_ITEMS,
  ASSOC_DEFAULT_THRESHOLD,
  ASSOC_ID_COOLDOWN_STEPS,
  ASSOC_MAX_CONTENT_CHARS,
  ASSOC_SECOND_FACTOR,
  type AssocEntry,
  type AssocIndex,
  type AssocSimState,
  assocPart,
  buildIndex,
  buildPool
} from './memory-assoc-core'

/** 纯函数核整份转出：调用方（agent-loop / 自测 / 面板）只认这一个模块即可。 */
export * from './memory-assoc-core'

// ── 配置 ──────────────────────────────────────────────────────────────────────

/** `config.memoryAssoc` 归一化后的形状。 */
export interface MemoryAssocConfig {
  /** 总开关。缺省 true。 */
  enabled: boolean
  /** shadow = 只算分写日志不注入；inject = 真注入。**缺省 shadow**。 */
  mode: 'shadow' | 'inject'
  /** 第一条的分数下限（缺省见 core 的 ASSOC_DEFAULT_THRESHOLD；2026-12-24 第三轮换了打分公式后重新标定过）。 */
  threshold: number
  /** 第二条起要 ≥ threshold × secondFactor（缺省 1.2，见 core 的 ASSOC_SECOND_FACTOR）。**旧的 ratio 字段已不用**。 */
  secondFactor: number
  /** 每次最多注入几条。缺省 2。 */
  maxItems: number
  /** 条目行总字符上限（不含固定标题）。缺省 320。 */
  budgetChars: number
  /** 两次注入之间至少隔几步。缺省 3。 */
  cooldownSteps: number
  /**
   * 遗忘区归档是否进池。**缺省 true（2026-12-24 用户拍板：遗忘区要进池）**：只有字面 false 才关。
   * 重复问题由 `buildPool` ④ 负责剔（originalId 指向活跃 / token 覆盖率 ≥0.55 / Jaccard ≥0.7）——「进池」与「不重复」分开管。
   */
  includeArchive: boolean
}

function numOr(v: unknown, dflt: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : dflt
}

/**
 * 读 `config.memoryAssoc` 并归一化。**没配过 / 配坏了一律按缺省**，尤其 `mode` 只认字面 'inject'，
 * 其它任何值（拼错、大小写错、null）都落回 shadow——宁可只记日志，不可意外开注入。
 */
export function assocConfig(): MemoryAssocConfig {
  const raw = getConfig().memoryAssoc as Record<string, unknown> | undefined
  const obj = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: obj.enabled !== false,
    mode: obj.mode === 'inject' ? 'inject' : 'shadow',
    threshold: numOr(obj.threshold, ASSOC_DEFAULT_THRESHOLD),
    secondFactor: numOr(obj.secondFactor, ASSOC_SECOND_FACTOR),
    maxItems: Math.floor(numOr(obj.maxItems, ASSOC_DEFAULT_MAX_ITEMS)),
    budgetChars: Math.floor(numOr(obj.budgetChars, ASSOC_DEFAULT_BUDGET_CHARS)),
    cooldownSteps: Math.floor(numOr(obj.cooldownSteps, ASSOC_DEFAULT_COOLDOWN_STEPS)),
    includeArchive: obj.includeArchive !== false
  }
}

// ── 索引缓存（按文件 mtime 失效） ───────────────────────────────────────────────

interface IndexCache {
  /** 三个文件的 mtime 指纹 + 工作区根。 */
  sig: string
  index: AssocIndex
  stats: ReturnType<typeof buildPool>['stats']
}

let cache: IndexCache | null = null

/** 文件的 mtime 指纹（不存在 / 读不了记 `-`；文件被删也要让指纹变，故连路径一起带上）。 */
function fileSig(p: string): string {
  try {
    return `${p}@${statSync(p).mtimeMs}`
  } catch {
    return `${p}@-`
  }
}

/**
 * 记忆文件的时间指纹：全局 memory.json、本会话角色的角色记忆（personaId 有才读）、当前工作区的项目记忆。
 * 任何一个文件被改（写入 / 删除 / 改配置）都会让指纹变 → 重建索引。
 */
function sigOf(root: string | null, personaId: string | null): string {
  const files: string[] = [fileSig(memoryPath(GLOBAL_SCOPE))]
  if (personaId) files.push(fileSig(memoryPath({ kind: 'role', personaId })))
  if (root) files.push(fileSig(memoryPath({ kind: 'project', root })))
  return files.join('|')
}

/**
 * 读记忆文件 → 联想池。只读，绝不写记忆文件。
 *
 * 池子 = 全局记忆 + 本角色的角色记忆（personaId 有才读）+ 当前工作区的项目记忆。
 * 条目正文取「标题 + 正文」（上游记忆是两段式；联想的打分与展示都看这一份文本）。
 * 上游 main 没有「遗忘区 / 归档」，所以归档池恒为空。
 */
function loadPool(
  root: string | null,
  personaId: string | null
): { entries: AssocEntry[]; stats: ReturnType<typeof buildPool>['stats'] } {
  const contentOf = (e: { title?: string; body?: string }): string => [e.title ?? '', e.body ?? ''].join('\n').trim()
  const active: AssocEntry[] = []
  for (const e of listMemories(GLOBAL_SCOPE))
    active.push({ id: e.id, content: contentOf(e), scope: 'global' })
  if (personaId)
    for (const e of listMemories({ kind: 'role', personaId }))
      active.push({ id: e.id, content: contentOf(e), scope: 'global' })
  if (root)
    for (const e of listMemories({ kind: 'project', root }))
      active.push({ id: e.id, content: contentOf(e), scope: 'project' })
  const { pool, stats } = buildPool(active, [])
  return { entries: pool, stats }
}

/** 取（必要时重建）当前会话的联想索引。相关记忆文件 mtime 没变就复用内存里的那份。 */
export function assocIndexFor(root: string | null, personaId: string | null = null): AssocIndex {
  const sig = sigOf(root, personaId)
  if (cache && cache.sig === sig) return cache.index
  const { entries, stats } = loadPool(root, personaId)
  cache = { sig, index: buildIndex(entries), stats }
  return cache.index
}

/** 当前缓存里的池子统计（面板 / 自测 / 排查用）；未建过返回 null。 */
export function assocPoolStats(): ReturnType<typeof buildPool>['stats'] | null {
  return cache ? cache.stats : null
}

/** 清掉索引缓存（自测换 DEVA_HOME / 换工作区时用）。 */
export function resetAssocCache(): void {
  cache = null
}

// ── 日志 ──────────────────────────────────────────────────────────────────────

/** 联想日志：`<DEVA_HOME>/data/memory-assoc.jsonl`（只在磁盘上留痕，不进上下文、不占预算）。 */
export function assocLogPath(): string {
  return join(getDevaHome(), 'data', 'memory-assoc.jsonl')
}

export interface AssocLogLine {
  /** 毫秒时间戳。 */
  ts: number
  sessionId: string
  /** 本步的步号（= 历史里 assistant 消息条数）。 */
  step: number
  mode: 'shadow' | 'inject'
  /** 查询 token 的前 20 个。 */
  queryTop: string[]
  /** 查询源原文（2026-12-23 加：洞察页要看「拿什么去匹配的」；每路最多 400 字）。 */
  querySrc?: { thinking: string; text: string; toolHead: string; userText: string }
  /** 真正进入打分的全部 token（2026-12-24 第四轮加）。 */
  queryToks?: string[]
  /** 打分前几名（最多 5 条）：id / 分数 / 作用域。 */
  top: { id: string; score: number; scope: string; why?: string; matchedBySrc?: { thinking: number; text: number; toolHead: number; userText: number }; matchedTokens?: string[] }[]
  /** 本次挑中的 id（shadow 下是「本来会注入的」）。 */
  picked: string[]
  /** 这次有没有真的注入（inject 模式且挑中了才为 true）。 */
  injected: boolean
  /** 联想块总字符数（含标题）。 */
  chars: number
  /** 没注入的原因（ok / no-hit / filtered-listed / already-covered / memory-ops-context / memory-tidy-session / below-threshold / cooling / no-pick / empty-query）。 */
  reason: string
  /** 当前池子大小与去重前的归档条数（排查用）。 */
  pool?: { active: number; archiveRaw: number; archiveByOriginal: number; archiveAfterSim: number; archiveAfterActive: number; pool: number }
  /** 是否事件步（报错 / 新用户指令）→ 门槛 5.5；普通步 6.8（2026-12-28 事件分级门槛）。 */
  eventStep?: boolean
}

/**
 * 上一次写进日志的签名。为什么需要：`attachListing` 的 build 回调在**同一步的重连重发**里会被反复调用
 * （见 agent-loop.ts 的 `reconnect:` 循环），不拦的话同一步会写好几行一模一样的记录。
 */
let lastLogSig = ''

/** 联想日志大小上限：超了就把当前文件改名成 `memory-assoc.1.jsonl`（只留一代），防止无限增长。
 *  每步一行约 0.4~0.6 KB，4 MB ≈ 7000~10000 步，够回放分析用；shadow 阶段长期开着也不会撑爆盘。 */
const ASSOC_LOG_MAX_BYTES = 4 * 1024 * 1024

/** 追加一行 JSON 到联想日志。写失败一律静默（日志绝不拖垮请求）。 */
export function logAssoc(line: AssocLogLine): void {
  const sig = [line.sessionId, line.step, line.mode, line.reason, line.picked.join(',')].join('|')
  if (sig === lastLogSig) return
  lastLogSig = sig
  try {
    const p = assocLogPath()
    mkdirSync(dirname(p), { recursive: true })
    try {
      if (statSync(p).size > ASSOC_LOG_MAX_BYTES) renameSync(p, p.replace(/\.jsonl$/, '.1.jsonl'))
    } catch {
      /* 文件还不存在 / 改名失败：照常追加 */
    }
    // 与 memory-audit.jsonl 同样的写法：UTF-8 无 BOM、LF 换行、一行一条
    appendFileSync(p, `${JSON.stringify(line)}\n`, 'utf8')
  } catch {
    /* 日志失败不影响联想本身 */
  }
}

// ── 影子模式的模拟注入状态（2026-12-24） ────────────────────────────────────────

/**
 * shadow 模式不把 assoc 块挂进历史 → `assocHistoryState` 折不出注入记录 →「每 3 步最多一次 / 同 id 20 步不再注 /
 * 本会话已注过」三条冷却在 shadow 下永不生效（实测 240 条 ok 里模拟冷却后只剩约 30 次，同一查询最多连中 56 步）。
 * 这里用进程内 Map 记「假如注了」的状态，传给 `assocPart` 的 `opts.sim` 一起判 —— 这样 shadow 日志里的 ok
 * 才等于「开 inject 的话真的会注几次」。不落盘：重启后重新算（和步号退回时的处理一致，见 assocPart 的 sim 合并）。
 */
const shadowSim = new Map<string, AssocSimState>()

/** 清掉模拟状态（自测用；生产不调用）。 */
export function resetShadowSim(): void {
  shadowSim.clear()
}

function simFor(sessionId: string): AssocSimState {
  let s = shadowSim.get(sessionId)
  if (!s) {
    // 简单封顶：会话很多时丢最老的（Map 按插入序，先删第一个）
    if (shadowSim.size > 200) {
      const first = shadowSim.keys().next().value
      if (first !== undefined) shadowSim.delete(first)
    }
    s = { lastInjectStep: -1, idStep: new Map(), digestStep: new Map(), assocIds: new Set(), assocDigests: new Set() }
    shadowSim.set(sessionId, s)
  }
  return s
}

// ── 对外入口 ──────────────────────────────────────────────────────────────────

export interface AssocContext {
  sessionId: string
  /** 当前工作区（挂载的文件夹）：有则把该项目的私有记忆并进池子。 */
  workspaceRoot: string | null
  /** 当前角色：有则把该角色的角色记忆也并进池子（上游 main 的记忆是全局 / 角色 / 项目三层）。 */
  personaId?: string
  /** 会话标题（2026-12-25）：只给「整场在记忆整理/审计」的会话级熔断用（见 looksLikeMemoryTidySession）。 */
  sessionTitle?: string
  /** 当前时间（自测可注入固定值）。 */
  now?: number
}

/**
 * 给 agent-loop 的入口：算一次联想。
 *
 *  · **shadow（缺省）**：只算分、写一行日志、返回 **null**（不注入）。
 *  · **inject**：挑中了就返回一块 TextPart（带 `listing: { kind: 'assoc', … }`），由 attachListing 附到
 *    本次请求的末条消息上。
 *
 * 返回 null 的其余情况：总开关关着、池子是空的、查询无 token、没有命中、没达到阈值、冷却中、
 * 候选都已在【记忆条目】清单里或本会话已经注过。**任何异常都不抛**（弹性：联想是加分项，坏了不能拖垮请求）。
 */
export function assocPartFor(history: Message[], ctx: AssocContext): TextPart | null {
  const cfg = assocConfig()
  if (!cfg.enabled) return null
  const now = ctx.now ?? Date.now()
  let index: AssocIndex
  let stats: ReturnType<typeof buildPool>['stats'] | null = null
  try {
    index = assocIndexFor(ctx.workspaceRoot, ctx.personaId ?? null)
    stats = assocPoolStats()
  } catch {
    return null
  }
  if (!index.n) return null

  // 影子模式：把「假如注过」的状态传进去模拟冷却（inject 模式靠历史里的 assoc listing 折叠，不需要 sim）
  const sim = cfg.mode === 'shadow' ? simFor(ctx.sessionId) : undefined
  const { part, debug } = assocPart(history, index, {
    threshold: cfg.threshold,
    secondFactor: cfg.secondFactor,
    maxItems: cfg.maxItems,
    budgetChars: cfg.budgetChars,
    maxContentChars: ASSOC_MAX_CONTENT_CHARS,
    cooldownSteps: cfg.cooldownSteps,
    idCooldownSteps: ASSOC_ID_COOLDOWN_STEPS,
    now,
    ...(sim ? { sim } : {}),
    ...(ctx.sessionTitle ? { sessionTitle: ctx.sessionTitle } : {})
  })

  // 影子模式模拟注入：这一步「本来会注」→ 记下步号与 id/摘要，下一步起就当它注过了（冷却 + 已注过）。
  // 步号比历史里记的还小（压缩把历史摘要了、assistant 条数退回）→ 先把这份状态清掉再记。
  if (sim && part !== null) {
    if (sim.lastInjectStep > debug.step) {
      sim.lastInjectStep = -1
      sim.idStep.clear()
      sim.digestStep.clear()
      sim.assocIds.clear()
      sim.assocDigests.clear()
    }
    sim.lastInjectStep = debug.step
    for (const s of part.listing?.kind === 'assoc' ? part.listing.listed : []) {
      sim.idStep.set(s.key, debug.step)
      sim.digestStep.set(s.digest, debug.step)
      sim.assocIds.add(s.key)
      sim.assocDigests.add(s.digest)
    }
  }

  const injected = cfg.mode === 'inject' && part !== null
  logAssoc({
    ts: now,
    sessionId: ctx.sessionId,
    step: debug.step,
    mode: cfg.mode,
    queryTop: debug.queryTop,
    ...(debug.querySrc ? { querySrc: debug.querySrc } : {}),
    ...(debug.queryToks ? { queryToks: debug.queryToks } : {}),
    top: debug.top,
    picked: debug.picked,
    injected,
    chars: debug.chars,
    reason: debug.reason,
    ...(debug.eventStep !== undefined ? { eventStep: debug.eventStep } : {}),
    ...(stats
      ? {
          pool: {
            active: stats.active,
            archiveRaw: stats.archiveRaw,
            archiveByOriginal: stats.archiveByOriginal,
            archiveAfterSim: stats.archiveAfterSim,
            archiveAfterActive: stats.archiveAfterActive,
            pool: stats.pool
          }
        }
      : {})
  })

  return cfg.mode === 'inject' ? part : null
}
