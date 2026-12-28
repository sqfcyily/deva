import type { ContentPart, Message } from '../providers/types'

/**
 * 对话记录里「模型实际看到的部分」。压缩不删消息（见 compaction.ts），只在边界插入一条摘要；发给模型的
 * 内容、要不要压缩、对话文件怎么拆分存盘（chat-store.ts）都按这里截取。
 * 叶子模块：只依赖消息类型，compaction.ts 与 chat-store.ts 都引用它而不互相引用。
 */

/** 摘要消息的标记前缀：极不可能被用户键入；发给模型时据此截取、界面上据此画压缩提示。 */
export const COMPACT_MARKER = '⟦deva:compaction⟧'

/**
 * 「清空上下文」标记：一条 user 字符串消息，内容以它开头。
 *
 * 与压缩摘要的区别：**压缩摘要要发给模型**（它就是压缩后的内容载体），**清空标记不发给模型**
 * ——后者只是「从这里断开」的分隔线，模型必须完全看不到它之前的任何东西。
 * 所以 `modelRange` 里压缩用 `start = s`，清空必须用 `start = s + 1`。
 */
export const CLEAR_MARKER = '⟦deva:clear⟧'

/**
 * 引擎自愈引导消息的标记前缀（输出被截断后续写、空回合追问等）。这类 user 消息由主进程注入，
 * 不是用户说的话：不算一轮起点、不渲染成用户气泡、不进压缩转录。
 */
export const AUTO_MARKER = '⟦deva:auto⟧'

/** 该消息是否为压缩摘要。 */
export function isCompactionSummary(m: Message): boolean {
  return m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(COMPACT_MARKER)
}

/** 该消息是否为引擎注入的自愈引导（见 AUTO_MARKER）。 */
export function isAutoNudge(m: Message): boolean {
  return m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(AUTO_MARKER)
}

/** 该消息是否为「清空上下文」标记（见 CLEAR_MARKER）。 */
export function isClearedMarker(m: Message): boolean {
  return m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(CLEAR_MARKER)
}

/**
 * 回合进行中用户插入的消息标记前缀（见 compaction.ts 的 insertText）：以 user 消息（单独一条或附在工具结果之后）
 * 交给模型。它不算一轮起点、不渲染成用户气泡，而是当前助手执行步骤里的一个节点。
 */
export const INSERT_MARKER = '⟦deva:insert⟧'

/** 该消息是否包含插入消息（用户回合进行中补发的消息）。 */
export function isInsertMessage(m: Message): boolean {
  if (m.role !== 'user') return false
  if (typeof m.content === 'string') return m.content.startsWith(INSERT_MARKER)
  return m.content.some((p) => p.type === 'text' && p.text.startsWith(INSERT_MARKER))
}

export function hasToolResult(m: Message): boolean {
  return typeof m.content !== 'string' && m.content.some((p) => p.type === 'tool_result')
}

/**
 * 真实用户轮：role=user 且不含 tool_result（工具结果回灌消息不算），也不是压缩摘要或清空标记——
 * 轮中压缩会把摘要放在本轮中间，摘要若算作轮起点，下次压缩就会把它当成「本轮请求」保留、
 * 而把真正的请求原文压掉。清空标记同理：它是一条注入的分隔线，不是用户说的话。
 */
export function isGenuineUserTurn(m: Message): boolean {
  return (
    m.role === 'user' &&
    !hasToolResult(m) &&
    !isCompactionSummary(m) &&
    !isAutoNudge(m) &&
    !isClearedMarker(m) &&
    !isInsertMessage(m)
  )
}

/** 最后一轮（一轮进行中即当前这轮）的起点：最后一条真实用户消息的下标，没有则 -1。 */
export function lastTurnStart(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (isGenuineUserTurn(messages[i])) return i
  return -1
}

/**
 * 「轮次（lap）」＝ 一件事做到交差为止的连续几轮。**轮次边界不由「用户又发了一条消息」决定，
 * 而由「上一轮有没有正常做完」决定**（2026-12-18）：
 *  · 上一轮干净收尾（end_turn / stop / refusal，或没有终态提示），下一轮就是新一轮次；
 *  · 上一轮被打断（用户按停止 aborted、被截断 truncated、走满步数 step_limit、原地打转 repeated /
 *    degenerate、空回合 empty、请求失败 error），或干脆没走到收尾（进程崩溃 / 强杀）——下一轮仍属同一轮次。
 * 用途：「轮次内保留思考」靠它划边界（轮次内的助手思考回传给模型，轮次外不回传）。
 */
const UNFINISHED_NOTICES: ReadonlySet<string> = new Set([
  'aborted',
  'truncated',
  'step_limit',
  'repeated',
  'degenerate',
  'empty'
])

export interface NoticeLike {
  /** 提示前方的消息条数（锚点下标 + 1），见 StoredNotice.after。 */
  after: number
  kind: 'error' | 'notice'
  code?: string
}

/**
 * 本轮次的起点（`messages` 里的下标；没有任何真实用户轮则 -1）：
 * 从最后一条真实用户消息往前，只要上一轮是「没答完」的，就把它并入同一轮次。
 *
 * 上一轮「没答完」的判据 = 它的终态提示（notices 里锚在上一轮结尾的那条）是 error 或
 * UNFINISHED_NOTICES 之一；正常收尾（end_turn / stop / 带正文的 refusal）没有提示 → 算答完。
 * 进程崩溃 / 被强杀那一轮：runTurn 下次开轮时会先给那个边界补一条 `aborted` 提示（见 chat-turns.ts），
 * 所以崩溃同样落进这套判据，不必再多一个「上一轮崩没崩」的参数。
 * 锚点位置用区间判：`after` 最准是等于本轮起点；若压缩摘要在两轮之间插了一条（摘要算在起点之前），
 * 用户消息被推后一位、提示不动，`after` 就会比起点小 1——故认 `(上一轮起点, 本轮起点]` 这一段。
 */
export function lapStartOf(messages: Message[], notices: readonly NoticeLike[]): number {
  const starts: number[] = []
  for (let i = 0; i < messages.length; i++) if (isGenuineUserTurn(messages[i])) starts.push(i)
  if (starts.length === 0) return -1
  let k = starts.length - 1
  while (k > 0) {
    const from = starts[k - 1]
    const to = starts[k]
    const unfinished = notices.some(
      (nt) =>
        nt.after > from &&
        nt.after <= to &&
        (nt.kind === 'error' || (nt.code !== undefined && UNFINISHED_NOTICES.has(nt.code)))
    )
    if (!unfinished) break
    k -= 1
  }
  return starts[k]
}

/**
 * 「轮次内保留思考」：发给模型前，把**轮次之外**的助手消息上的 `thinking` 原文去掉
 * （返回新数组/新消息对象，不改 `history` 里的对象——那里还要留着给「思考随步骤的增添」统计）。
 *
 * `sent` 是 `modelMessages(history)` 的视图（还经过 stubLongInforms / trimHistoryImages，但两者
 * 都保持长度与顺序），故第 i 条在 `history` 里的下标按 `modelRange` 的 head/start 反推。
 * `lapStart` = 轮次起点（history 下标，见 lapStartOf）；<= 0 表示不剥（整个视图都在轮次内）。
 */
export function stripThinkingBeforeLap(sent: Message[], history: Message[], lapStart: number): Message[] {
  if (lapStart <= 0) return sent
  const { head, start } = modelRange(history)
  let out: Message[] | null = null
  for (let i = 0; i < sent.length; i++) {
    const hi = head >= 0 ? (i === 0 ? head : start + i - 1) : start + i
    if (hi >= lapStart) continue
    const m = sent[i]
    if (m.role !== 'assistant' || typeof m.content === 'string') continue
    let parts: ContentPart[] | null = null
    m.content.forEach((p, j) => {
      if (p.type !== 'text' || !p.thinking) return
      parts ??= [...(m.content as ContentPart[])]
      const np = { ...p }
      delete np.thinking
      parts[j] = np
    })
    if (!parts) continue
    out ??= sent.slice()
    out[i] = { ...m, content: parts }
  }
  return out ?? sent
}

/**
 * 模型实际看到的部分：从最后一条「边界标记」之后起。边界标记有两种：
 *  - **压缩摘要**（`start = s`，摘要本身要发给模型——它就是压缩后的内容载体）；
 *  - **清空标记**（`start = s + 1`，标记本身**不能**发给模型，它只是一条分隔线）。
 * 取两者里更靠后的那条。
 *
 * 一轮进行中压缩时还要在前面带上那一轮的请求原文（head，否则 -1）。没有边界时 start = 0。
 * 由消息结构判断、不需额外字段：两轮之间压缩，摘要紧挨着保留部分的第一条真实用户消息；一轮进行中压缩，
 * 摘要插在这一轮中间，后面紧跟的是助手消息，这一轮的请求在摘要之前。旧版压缩直接删掉了早期消息
 * （摘要在最前，或轮内时紧跟在本轮请求之后），按同一规则得到的仍是原来发给模型的那些。
 *
 * **清空标记也参与 head 的判定**：清空之后如果紧跟助手消息（说明是在一轮中途清的），
 * 那一轮的请求原文在标记之前，但它属于「已清空」的部分，**不能带回去**——head 恒为 -1。
 */
export function modelRange(messages: Message[]): { head: number; start: number } {
  let s = -1
  let cleared = false
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isCompactionSummary(messages[i]) || isClearedMarker(messages[i])) {
      s = i
      cleared = isClearedMarker(messages[i])
      break
    }
  }
  if (s < 0) return { head: -1, start: 0 }
  // 清空标记：严格从标记之后开始，且绝不回头带本轮请求（上面那段说明）。
  if (cleared) return { head: -1, start: s + 1 }
  const next = messages[s + 1]
  if (!next || isGenuineUserTurn(next)) return { head: -1, start: s }
  return { head: lastTurnStart(messages.slice(0, s)), start: s }
}

/** 对话记录里从哪条起仍会发给模型（一轮进行中压缩时，那一轮的请求原文在它之前另行带上）。 */
export function modelStart(messages: Message[]): number {
  return modelRange(messages).start
}

/**
 * 模型视图最早用到的那条消息的下标（有 head 即 head）：它之前的消息已不发给模型，对话文件把这一段
 * 拆到单独的文件里存（见 chat-store.ts），每步只重写之后的部分。
 */
export function modelFirst(messages: Message[]): number {
  const { head, start } = modelRange(messages)
  return head >= 0 ? head : start
}

/**
 * 「从哪条清空分支」的解析（2026-12-18）：`at` 是清空标记在记录里的绝对下标（界面的 cleared 块
 * 的 `count` 就是它，见 chat-display.ts）；不传 / 不是整数 / 不指向清空标记 → 回退到最后一条清空标记。
 * 都没有回 -1。撤销清空不在这里——它只认最后一条。
 */
export function clearMarkerIndexAt(messages: Message[], at?: number): number {
  if (typeof at === 'number' && Number.isInteger(at) && at >= 0 && at < messages.length && isClearedMarker(messages[at]))
    return at
  for (let i = messages.length - 1; i >= 0; i--) if (isClearedMarker(messages[i])) return i
  return -1
}

/**
 * 发给模型的消息（见 modelRange）。没压缩过时原样返回同一个数组；否则是新数组，但消息对象与记录共享
 * ——要改写某条消息须改记录本身（如 attachListing 换掉末条），这里的视图下次重算即可。
 */
export function modelMessages(messages: Message[]): Message[] {
  const { head, start } = modelRange(messages)
  if (head < 0 && start === 0) return messages
  const tail = messages.slice(start)
  return head >= 0 ? [messages[head], ...tail] : tail
}
