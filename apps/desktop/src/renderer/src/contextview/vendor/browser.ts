/**
 * 上下文浏览器的数据层：七类 → 可折叠列表 → 单条。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）的 `client/components/browser.tsx` 的**结构**，
 * 但**不搬代码**：上游那 999 行深度依赖宿主的 `Assembled`（按 seq 重建的完整视图面）、
 * `HeaderRecord`（历史工具表快照）、`ContextEventRecord`（事件流）。Deva 没有这些东西。
 *
 * **本文件最重要的两个设计决定：**
 *
 * ① **默认零成本，点开才算**
 *    七类的总数直接读主进程下发的 `messageMix` / `parts` / `toolSpecChars`（全 O(1)）；
 *    只有当用户点开某一类时，才去遍历 messages 生成条目列表。
 *    这是刻意的：面板打开时千万不能遍历 1000+ 条消息（那正是之前 renderer CPU 尖峰的来源）。
 *
 * ② **做不到的如实说，不假装**
 *    上游每一类都能展开看原文（系统提示词全文、每个工具的 JSON schema、消息全文）。
 *    我们能展开的只有四类：
 *      · tools   —— 有 `toolSpecChars`（46 个工具的分项字符数）→ 每个工具一行
 *      · user / assistant / tool / inject —— 有 messages → 逐块一行
 *    **系统提示词（system）展开不了**：主进程有原文（`systemPrompt()`）但从不下发给渲染层。
 *    这一类只给总数，并在界面上明写「原文未下发」。宁可少一个展开，也不编一段假内容。
 */

import type { ChatBlock, ChatMessage } from '../../store/chat'
import { estimateTextTokens } from '../../../../shared/context'
import type { TokenCat } from './types'

/** 一条可展示的条目。 */
export interface BrowserItem {
  /** 稳定 key（展开状态、hover 联动都用它）。 */
  key: string
  /** 主文字：工具名 / 消息预览。 */
  label: string
  /** ≈token。 */
  tokens: number
  /** 次要信息（工具来源、消息角色、时间等）。 */
  meta?: string
  /** 展开后的完整内容；没有就给 undefined（界面不显示「展开」按钮）。 */
  detail?: string
  /** 错误标记（工具结果失败之类）。 */
  err?: boolean
  /**
   * 这条消息在不在「当前上下文」里（2026-12-17 新增）。
   *
   * 「当前上下文」= 最后一条压缩摘要 / 清空标记**之后**的消息（模型这一步真看到的东西）。
   * 之前的 = 历史（还留在会话文件里、界面上也能看，但不再发给模型）。
   * 界面据它给历史条目打「历史」标、并说明它不计入上面的 token 合计。
   * 缺省（undefined）= 这一类不是按消息下标来的（tools / system / reasoning），不存在这个问题。
   */
  inContext?: boolean
}

/** 一个类别（七类之一）。 */
export interface BrowserCategory {
  key: TokenCat
  /** 该类总 token（来自主进程，O(1)）。 */
  tokens: number
  /**
   * 旁路数量（2026-12-17 新增，只给 reasoning 用）：**不计入**上下文合计的那种。
   * 推理不进输入（见 categories.ts 的 MESSAGE_CATS 注释），所以它不能占 tokens 那一格 ——
   * 折叠行要写「推理 1.2M（不计入）· 1551 项」，不参与分母、不画进堆叠条。
   */
  aside?: number
  /** 条目数；null = 没展开过（还没算）。 */
  count: number | null
  /** 条目列表；null = 未展开。 */
  items: BrowserItem[] | null
  /** 能不能展开到单条。 */
  expandable: boolean
  /** 不能展开时给一句原因（界面上直接显示）。 */
  note?: string
}
/** Deva 注入类消息的文本前缀（与主进程 message-mix.ts 保持一致）。 */
const INJECT_MARKERS = ['⟦deva:compaction⟧', '⟦deva:notify⟧', '⟦deva:insert⟧', '⟦deva:auto⟧']

function isInjectText(text: string): boolean {
  return INJECT_MARKERS.some((m) => text.startsWith(m) || text.includes(m))
}

/** 预览：压成一行、截到 n 个字符。 */
function preview(s: string, n = 68): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, n) + '…' : one
}

/** 字符数 → token（与 Deva 全局口径一致：CJK 一字 1 token、其余 3.5 字 1 token）。 */
function tokensOf(text: string): number {
  return estimateTextTokens(text)
}

/** 一个内容块属于哪一类（与 message-mix.ts 同口径）。 */
function catOfBlock(block: ChatBlock, role: ChatMessage['role']): TokenCat {
  switch (block.kind) {
    case 'text': {
      if (isInjectText(block.text)) return 'inject'
      return role === 'user' ? 'user' : 'assistant'
    }
    case 'tool':
      return 'tool'
    case 'thinking':
      // 与主进程 message-mix.ts 的 reasoning 一桶对齐（2026-12-16：此前归 assistant，
      // 而页面图例 / Token 统计里 reasoning 是独立一类，浏览器若把它并进 assistant 就对不上号）。
      return 'reasoning'
    default:
      // 卡片类（notify / quiet / error / compaction / insert / 各种卡）一律算注入。
      return 'inject'
  }
}

/** 单块的 token（与 message-mix.ts 的 blockOf 保持同一算法，避免两边数不一样）。 */
function tokensOfBlock(block: ChatBlock): number {
  switch (block.kind) {
    case 'text':
    case 'thinking':
      return tokensOf(block.text)
    case 'tool': {
      let args = ''
      try {
        args = JSON.stringify(block.args ?? {})
      } catch {
        args = ''
      }
      return tokensOf(block.name ?? '') + tokensOf(args) + tokensOf(block.summary ?? '')
    }
    case 'compaction':
      return tokensOf(block.summary)
    case 'insert':
      return tokensOf(block.text)
    case 'error':
      return tokensOf(block.message)
    case 'notice':
      return 8
    default:
      return 16
  }
}

/** 从块里取出可展示的正文（有就返回，没有返回 undefined）。 */
function detailOfBlock(block: ChatBlock): string | undefined {
  switch (block.kind) {
    case 'text':
    case 'thinking':
    case 'insert':
      return block.text
    case 'compaction':
      return block.summary
    case 'error':
      return block.message
    case 'tool': {
      try {
        return JSON.stringify(block.args ?? {}, null, 2)
      } catch {
        return undefined
      }
    }
    default:
      return undefined
  }
}

/**
 * 生成某一类的条目列表（**只在用户点开该类时调用**）。
 *
 * @param cat         要展开的类
 * @param messages    当前会话消息
 * @param toolChars   `toolSpecChars`（工具名 → 字符数）；tools 类用它
 * @param catTokens   该类的真实总 token（用于把字符数按比例摊成 token，保证守恒）
 */
export function itemsOfCategory(
  cat: TokenCat,
  messages: ChatMessage[],
  toolChars: Record<string, number> | undefined,
  catTokens: number,
  toolText?: Record<string, string>,
  systemText?: string,
  /**
   * 范围（2026-12-17 新增）：`range` = 当前上下文边界（见 contextRangeOf）；
   * `includeHistory` = 是否把边界之前的历史消息也列出来（默认 true）。
   */
  opts?: { range?: ContextRange; includeHistory?: boolean }
): BrowserItem[] {
  // ── tools：按 toolSpecChars 分项（Deva 唯一有分项的一类）──────────────
  if (cat === 'tools') {
    if (toolChars === undefined || Object.keys(toolChars).length === 0) return []
    const entries = Object.entries(toolChars).sort((a, b) => b[1] - a[1])
    let totalChars = 0
    for (const [, c] of entries) totalChars += Math.max(0, c)
    return entries.map(([name, chars]) => ({
      key: `tool:${name}`,
      label: name,
      // 按字符占比摊该类的真实 token：七类之和仍守恒（与 billedParts 同一套做法）。
      tokens: totalChars > 0 ? Math.round(((chars ?? 0) / totalChars) * catTokens) : 0,
      // meta 报**字符数**而不是 token：这一项的原始数据就是字符数，换算成 token 只是估算，
      // 摆出真数据比摆估算更有用（用户就是想知道「哪个工具定义最长」）。
      meta: `${chars} 字符`,
      // spec 原文（description + inputSchema）：有就能点开看，没有（旧会话）就只显示一行。
      ...(toolText?.[name] !== undefined ? { detail: toolText[name] } : {})
    }))
  }

  // ── 系统提示词：只有原文在手时才能展开 ─────────────────────────────
  if (cat === 'system') {
    if (systemText === undefined || systemText === '') return []
    // 按「## 」节切分成条目：提示词本身是分节写的（规范 / 工具 / 技能 / 记忆…），
    // 一整块 8 万字符没法读，切成节才能逐条看。切不出节就整篇一条。
    const parts = systemText.split(/\n(?=## )/)
    return parts.map((text, i) => {
      const firstLine = text.split('\n')[0] ?? ''
      const title = firstLine.replace(/^##\s*/, '').trim() || `第 ${i + 1} 段`
      return {
        key: `system:${i}`,
        label: preview(title, 60),
        tokens: tokensOf(text),
        meta: `${text.length} 字符`,
        detail: text
      }
    })
  }

  // ── 其余几类：走单趟公共实现（一次遍历、按类分桶），再取自己要的那一桶 ──
  return collectFromMessages(messages, countsFor(cat, catTokens), opts)[cat]
}

/** 只给一类一个总数的 counts 记录（复用 collectFromMessages 的签名）。 */
function countsFor(cat: TokenCat, tokens: number): Record<TokenCat, number> {
  return {
    system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, reasoning: 0,
    [cat]: tokens
  }
}

/**
 * 单趟遍历 messages，把「按消息的六类」条目全分进各自的桶 —— 倒序（最新在前）、
 * 带 `inContext` 标记、并把当前上下文那批按比例缩到该类真实 token。
 *
 * 抽出来是为了**只有一份口径**：从前 itemsOfCategory 与 allItemsByCategory 各写一遍遍历，
 * 2026-12-17 修倒序时只改了一处，另一处仍是旧序（就是用户看到「列表顺序对不上」的来源）。
 */
function collectFromMessages(
  messages: ChatMessage[],
  counts: Record<TokenCat, number>,
  opts?: { range?: ContextRange; includeHistory?: boolean }
): Record<TokenCat, BrowserItem[]> {
  const out: Record<TokenCat, BrowserItem[]> = {
    system: [], tools: [], user: [], inject: [], skill: [], assistant: [], tool: [], reasoning: []
  }
  const cats: TokenCat[] = ['user', 'inject', 'skill', 'assistant', 'tool']
  const rawInContext: Record<string, number> = {}
  const range = opts?.range
  const includeHistory = opts?.includeHistory ?? true
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    const blocks = m.blocks ?? []
    // 同条消息内也倒序：一条助手回复里后半段的块更新。
    for (let j = blocks.length - 1; j >= 0; j--) {
      const inCtx = range === undefined ? true : inRange(range, i, j)
      if (!inCtx && !includeHistory) continue
      const block = blocks[j]
      const cat = catOfBlock(block, m.role)
      // 推理不进这里（它是「不计入上下文」的旁路，条目由主进程 chat:context-reasoning 给）。
      if (cat === 'reasoning') continue
      if (!cats.includes(cat)) continue
      const tokens = tokensOfBlock(block)
      if (tokens <= 0) continue
      const detail = detailOfBlock(block)
      const label =
        block.kind === 'tool' ? block.name ?? '(工具)' : detail !== undefined ? preview(detail) : `(${block.kind})`
      if (inCtx) rawInContext[cat] = (rawInContext[cat] ?? 0) + tokens
      out[cat].push({
        key: `${cat}:${i}:${j}`,
        label,
        tokens,
        inContext: inCtx,
        ...(block.kind === 'tool' && block.summary !== undefined ? { meta: preview(block.summary, 40) } : {}),
        ...(detail !== undefined ? { detail } : {}),
        ...(block.kind === 'error' ? { err: true } : {})
      })
    }
  }
  // 当前上下文那批按比例缩到 counts[cat]（与 billedParts 同一条口径：形状用估算、总量锚真实）。
  // 历史那批**不缩**（它们不在当前上下文里，没有「真实总量」可锚），保持估算原值并带 inContext=false。
  for (const cat of cats) {
    const raw = rawInContext[cat] ?? 0
    const real = counts[cat] ?? 0
    if (raw <= 0 || real <= 0) continue
    const k = real / raw
    const list = out[cat]
    let assigned = 0
    let firstIdx = -1
    for (let n = 0; n < list.length; n++) {
      const it = list[n]
      if (it.inContext !== true) continue
      it.tokens = Math.round(it.tokens * k)
      assigned += it.tokens
      if (firstIdx < 0) firstIdx = n
    }
    // 四舍五入零头补给最新那条（下标最小者），保证「当前上下文条目之和 == 折叠行的数」严格成立。
    if (firstIdx >= 0) list[firstIdx].tokens = Math.max(0, list[firstIdx].tokens + (real - assigned))
  }
  return out
}

/**
 * 「当前上下文」的边界（2026-12-17 新增），按**块**粒度 —— 因为显示消息是合并气泡，
 * 一条助手气泡里可能同时有「压缩前」与「压缩后」的块。
 *
 * 规则与主进程 `model-view.ts` 的 `modelRange` 对齐：最后一条压缩摘要 / 清空标记就是边界。
 *   · 压缩摘要 —— 摘要本身要发给模型（含）；**轮内压缩**时（压缩块落在某个气泡的中间而非独占一行），
 *     该气泡里在它之前的块都已被折掉，但**本轮请求原文（head）仍随请求发出** → 单独记 headMsg。
 *   · 清空标记 —— 标记只是一条分隔线，不含（边界 = 它的下一个块）。
 * 找不到边界 → fromMsg = -1（整份都在上下文里，inRange 恒 true）。
 */
export interface ContextRange {
  /** 边界所在消息下标（含该消息的 fromBlock 起的块）；-1 = 没有边界，全线在上下文里。 */
  fromMsg: number
  /** 同一条消息里的起始块下标（含）。 */
  fromBlock: number
  /** 轮内压缩时「本轮请求原文」所在的用户消息下标（它在边界之前，但仍发给模型）；-1 = 无。 */
  headMsg: number
}

export function contextRangeOf(messages: ChatMessage[]): ContextRange {
  for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = messages[i].blocks ?? []
    for (let j = blocks.length - 1; j >= 0; j--) {
      const b = blocks[j]
      if (b.kind === 'cleared') return { fromMsg: i, fromBlock: j + 1, headMsg: -1 }
      if (b.kind === 'compaction') {
        // 轮内压缩：压缩块之前还有本气泡的块（同样已被折掉）→ head = 气泡之前最近的真实用户消息。
        if (j > 0) {
          for (let k = i - 1; k >= 0; k--) {
            const m = messages[k]
            if (m.role === 'user' && m.notify !== true && m.quiet !== true) {
              return { fromMsg: i, fromBlock: j, headMsg: k }
            }
          }
        }
        return { fromMsg: i, fromBlock: j, headMsg: -1 }
      }
    }
  }
  return { fromMsg: -1, fromBlock: 0, headMsg: -1 }
}

/** 某条消息的第 j 个块在不在当前上下文里。 */
function inRange(r: ContextRange, i: number, j: number): boolean {
  if (r.fromMsg < 0) return true
  if (i === r.headMsg) return true
  if (i > r.fromMsg) return true
  return i === r.fromMsg && j >= r.fromBlock
}

/**
 * 一次遍历消息、把七类条目同时分进各自的桶（DNA / 扁平列表模式用）。
 *
 * 为什么不直接对七类各调一次 `itemsOfCategory`：那个函数每次都要全量遍历 messages，
 * 七次就是七倍开销。大会话（1000+ 消息）下这是实打实的卡顿来源（本项目有过教训：
 * 面板里遍历全部消息曾是 renderer CPU 尖峰的来源）。这里走一遍、按类分桶。
 *
 * **仍然只在用户主动开 DNA 模式 / 点开某一类时调用**，默认路径（七行折叠）不走这里。
 */
export function allItemsByCategory(
  messages: ChatMessage[],
  toolChars: Record<string, number> | undefined,
  counts: Record<TokenCat, number>,
  toolText?: Record<string, string>,
  systemText?: string,
  reasoningItems?: BrowserItem[],
  opts?: { range?: ContextRange; includeHistory?: boolean }
): Record<TokenCat, BrowserItem[]> {
  const out = collectFromMessages(messages, counts, opts)
  out.system = itemsOfCategory('system', messages, toolChars, counts.system ?? 0, toolText, systemText)
  out.tools = itemsOfCategory('tools', messages, toolChars, counts.tools ?? 0, toolText, systemText)
  out.reasoning = reasoningItems ?? []
  return out
}

/**
 * 组装七类的折叠行（**这一步不做任何遍历**，全部 O(1) 读主进程下发的数）。
 *
 * @param counts      七类 token（billedParts 的结果）
 * @param toolCount   工具个数（`toolSpecChars` 的键数，用来在折叠行上显示「N 项」）
 * @param expanded    当前展开的类（null = 全折叠）
 * @param messages    只在 expanded 非 null 时才用到
 */
export function categoriesOf(
  counts: Record<TokenCat, number>,
  toolCount: number,
  expanded: TokenCat | null,
  messages: ChatMessage[],
  toolChars: Record<string, number> | undefined,
  toolText?: Record<string, string>,
  systemText?: string,
  /**
   * 「推理」条目（2026-12-17 新增，由主进程 chat:context-reasoning 给）。
   *
   * 为什么不走 messages：thinking 文本只落在原始消息的 `p.thinking` 字段上，`toDisplayMessages`
   * 只转 `p.text` → 渲染层 messages 的 blocks 里根本没有 thinking（只有流式中那几条，实测 3 条 vs 890 条）。
   * 传 `undefined` = 还没取（没展开过）；传 `[]` = 取过了但真的没有。
   */
  reasoningItems?: BrowserItem[],
  /** 推理总量（不计入上下文；由调用方给，来自 reasoningItems 求和或 messageMix.reasoning）。 */
  reasoningAside?: number,
  /** 范围（2026-12-17）：边界 + 是否含历史。缺省 = 全部消息、不做边界过滤。 */
  opts?: { range?: ContextRange; includeHistory?: boolean }
): BrowserCategory[] {
  // 系统提示词能不能展开，取决于主进程有没有把原文下发（0.1.17 起才有 systemText）。
  const canSystem = systemText !== undefined && systemText !== ''
  // 推理计不计入（2026-12-18）：`counts.reasoning > 0` 表示它真的被回传进了 prompt（开关开 + 轮次内）。
  // 计入时它跟别的类一样占 tokens / 分母；不计入才走 `aside`（「不计入 ≈X」）。
  const billed = (counts.reasoning ?? 0) > 0
  const defs: { key: TokenCat; expandable: boolean; note?: string; count?: number; aside?: number }[] = [
    {
      key: 'system',
      expandable: canSystem,
      // 只有旧会话（没有 systemText）才写这句；新会话能展开就不必说「做不到」。
      ...(canSystem ? {} : { note: '这一轮没记下提示词原文（旧会话），只能给总数。' })
    },
    { key: 'tools', expandable: true, count: toolCount },
    { key: 'user', expandable: true },
    { key: 'inject', expandable: true },
    {
      key: 'skill',
      expandable: false,
      note: 'Deva 把技能清单混在系统提示词里，没有独立的来源标记，所以这一类恒为 0；要看技能清单请展开「系统提示词」。'
    },
    { key: 'assistant', expandable: true },
    { key: 'tool', expandable: true },
    {
      // 2026-12-16 补：此前 7 行里漏了 reasoning。
      // 2026-12-17 修两处：① 条目来自主进程 chat:context-reasoning（thinking 文本不在渲染层 messages 里）；
      //                  ② 当时它一概不计入 → 走 `aside`（不占 tokens、不进分母）。
      // 2026-12-18 改：计不计入跟着「轮次内保留思考」走 —— billed 时跟别的类一样占 tokens/占比，不再有 aside。
      key: 'reasoning',
      expandable: true,
      ...(billed ? {} : { aside: reasoningAside ?? 0 }),
      ...(billed || (reasoningAside ?? 0) > 0
        ? {}
        : { note: '这一类需要模型返回思考文本（thinking 流）。当前会话没有，或旧会话没存。' })
    }
  ]

  return defs.map((d) => {
    const isOpen = expanded === d.key
    // 只有展开的那一类才遍历 messages —— 这是本文件的核心性能约束。
    // reasoning 还没取回来时给 null（不是 []）：否则折叠行上会先闪一个「0 项」再跳成真实条数。
    const items =
      isOpen && d.expandable
        ? d.key === 'reasoning'
          ? (reasoningItems ?? null)
          : itemsOfCategory(d.key, messages, toolChars, counts[d.key] ?? 0, toolText, systemText, {
              range: opts?.range,
              includeHistory: opts?.includeHistory ?? true
            })
        : null
    return {
      key: d.key,
      tokens: Math.max(0, counts[d.key] ?? 0),
      ...(d.aside !== undefined ? { aside: Math.max(0, d.aside) } : {}),
      count: items !== null ? items.length : d.count ?? null,
      items,
      expandable: d.expandable,
      ...(d.note !== undefined ? { note: d.note } : {})
    }
  })
}
