import { ipcMain } from 'electron'
import type { ChatStreamEvent, ContextUsage } from '../../shared/chat-protocol'
import { onChatEvent, publishChatEvent, publishSessionsChanged } from './chat-bus'
import { getSession, save as saveProject, type StoredSession } from './chat-store'
import {
  COMPACT_RATIO_MAX,
  COMPACT_RATIO_MIN,
  compactRatioInfo,
  compactionConfig,
  contextWindowFor,
  estimateTokens,
  modelMessages,
  triggerTokens
} from './compaction'
import { resolveDefaultModel, resolveModelRefOrNull, type ResolvedModel } from './model-resolve'
import { breakdownTotal, estimateBreakdown, scaleBreakdown } from './context-breakdown'
import { estimateTextTokens } from '../../shared/context'
import { isGenuineUserTurn } from './model-view'

/**
 * 当前对话的上下文占用（输入框模型面板 / 上下文透视面板显示用，只读，不参与任何判定）。
 *
 * 读数来源与压缩判定同口径：
 * - 回合进行中：最近一步的真实输入量。引擎只在回合结束时才把读数写进 session.lastInputTokens，所以这里
 *   订阅事件总线自己记一份（主轮的 usage 事件；子轮不发），回合结束（done）或轮中压缩成功后丢弃。
 * - 回合结束后：session.lastInputTokens（每轮收尾写入、随会话落盘，重开对话也有）。
 * - 都没有（刚压缩完、删过轮、回滚过）：按模型看到的部分做字符估算，标 estimated；记得系统提示词与工具表的
 *   大小（session.promptShape）时一并计入，与真实读数同一口径（真实读数本就包含它们）。
 * 分项（breakdown）各项都是字符估算，有真实读数时按比例对齐到它，见 context-breakdown.ts。
 * 另一套分项（parts = system / tools / messages，来自会话里记的 lastPromptParts）与逐请求记录、
 * 时间账、压缩记录一并带出，供上下文透视面板 / 时间线使用。
 * 窗口与压缩线直接调 compaction.ts 的同一套算法，用户改了模型窗口、引擎从报错里学到的真实窗口都会反映出来。
 */

/** 回合进行中各会话最近一步的真实输入量（键 = 会话 id）。不落盘。 */
const liveInput = new Map<string, number>()

/** 快照（chat:context-usage / chat:set-compact-ratio 的返回类型）。 */
export type UsageSnapshot = Extract<ChatStreamEvent, { type: 'context_usage' }>

function contextUsageOf(
  session: StoredSession | undefined,
  model: Pick<ResolvedModel, 'adapter' | 'providerId' | 'model'>
): ContextUsage {
  const cfg = compactionConfig()
  const window = contextWindowFor(model, cfg)
  const trigger = cfg.enabled ? triggerTokens(model, cfg) : null
  if (!session || session.messages.length === 0) return { used: null, estimated: false, window, trigger }
  const seen = modelMessages(session.messages)
  const parts = estimateBreakdown(session, seen)
  const real = liveInput.get(session.id) || (session.lastInputTokens ?? 0)
  if (real > 0)
    return { used: real, estimated: false, window, trigger, ...(parts ? { breakdown: scaleBreakdown(parts, real) } : {}) }
  if (parts) return { used: breakdownTotal(parts), estimated: true, window, trigger, breakdown: parts }
  return { used: estimateTokens(seen), estimated: true, window, trigger }
}

/**
 * 完整的用量快照（chat:context-usage 与 set-compact-ratio 共用一个口径）：
 * 在 contextUsageOf 的基础上，把压缩阈值、缓存命中、提示词构成、逐请求记录、时间账、压缩记录一并带出。
 * 缺省字段 = 旧会话没有那项数据（界面据此显示「未知」而不是编一个数）。
 */
function usageSnapshotOf(
  session: StoredSession | undefined,
  model: Pick<ResolvedModel, 'adapter' | 'providerId' | 'model'>
): UsageSnapshot {
  const base = contextUsageOf(session, model)
  const info = compactRatioInfo(session, model)
  const at = triggerTokens(model, undefined, info.ratio)
  const used = base.used ?? 0
  // 提示词构成：三项是本地估算，按「真实总量 / 估算总量」等比缩放——三项之和恒等于 used。
  const p = session?.lastPromptParts
  const sum = p ? p.system + p.tools + p.messages : 0
  const scale = p && sum > 0 ? used / sum : 0
  return {
    ...base,
    type: 'context_usage',
    // 实际触发点（min(比例, 窗口−输出预留−余量)）：胶囊与面板的「压缩线」都读它。
    compactAt: at,
    // 同 compactAt 的别名：模型面板沿用旧字段名 trigger，两者恒等。
    // 但关掉自动压缩时 trigger 仍保持 null（上游模型面板据此不画压缩线刻度）。
    ...(base.trigger !== null ? { trigger: at } : {}),
    cacheRead: session?.lastCacheRead ?? 0,
    cacheWrite: session?.lastCacheWrite ?? 0,
    ratio: info.ratio,
    actualRatio: info.actualRatio,
    minRatio: info.minRatio,
    maxRatio: info.maxRatio,
    defaultRatio: info.defaultRatio,
    windowUncapped: info.windowUncapped,
    compactLog: session?.compactLog ?? [],
    ...(session?.toolSpecChars ? { toolSpecChars: session.toolSpecChars } : {}),
    // systemText / toolSpecText 不随快照下发（每轮 90 KB 的常驻成本），改成面板打开时用
    // chat:context-detail 现取。
    ...(session?.messageMix ? { messageMix: session.messageMix } : {}),
    ...(session?.requestLog && session.requestLog.length > 0 ? { requestLog: session.requestLog } : {}),
    ...(session?.turnStats && session.turnStats.length > 0 ? { turnStats: session.turnStats } : {}),
    ...(session?.toolSpans && session.toolSpans.length > 0 ? { toolSpans: session.toolSpans } : {}),
    ...(session?.turnWaits && session.turnWaits.length > 0 ? { turnWaits: session.turnWaits } : {}),
    ...(p && scale > 0
      ? {
          parts: {
            system: Math.round(p.system * scale),
            tools: Math.round(p.tools * scale),
            messages: Math.round(p.messages * scale)
          }
        }
      : {})
  }
}

export function registerContextUsageIpc(): void {
  onChatEvent(({ sessionId, event }) => {
    if (event.type === 'usage') {
      if (event.input > 0) liveInput.set(sessionId, event.input)
    } else if (event.type === 'done' || (event.type === 'compacted' && event.status === 'compacted')) {
      // done：引擎随即把最后一步读数写进 lastInputTokens；压缩成功：旧读数描述的是压缩前的长历史。
      liveInput.delete(sessionId)
    }
  })

  /**
   * modelRef = 渲染层正在显示的本对话生效模型（`"providerId:modelId"`）；不传则按会话落库的模型，
   * 再没有就回落全局默认。都解析不了（模型已删）回 null。
   */
  ipcMain.handle(
    'chat:context-usage',
    (_e, sessionId: unknown, modelRef: unknown): ContextUsage | null => {
      if (typeof sessionId !== 'string') return null
      const s = getSession(sessionId)
      const model =
        (typeof modelRef === 'string' ? resolveModelRefOrNull(modelRef) : null) ??
        resolveModelRefOrNull(s?.model) ??
        resolveDefaultModel()
      if (!model) return null
      return usageSnapshotOf(s, model)
    }
  )

  /**
   * 「内容明细」的原文（替代常驻的 systemText / toolSpecText）。
   *
   * 为什么单独一条 IPC 而不塞进快照：这两项加起来约 90 KB，而它们只有在用户点开「系统提示词」或
   * 某个工具时才用得上。常驻在快照里会每轮都随之下推，代价远大于收益。
   * 新会话可能还没有这份原文 → 返回空对象，界面据此显示「这一轮没记下提示词原文」。
   */
  ipcMain.handle(
    'chat:context-detail',
    (_e, sessionId: string): { systemText?: string; toolSpecText?: Record<string, string> } => {
      const s = getSession(sessionId)
      if (!s) return {}
      const out: { systemText?: string; toolSpecText?: Record<string, string> } = {}
      if (s.systemText) out.systemText = s.systemText
      if (s.toolSpecText) out.toolSpecText = s.toolSpecText
      return out
    }
  )

  /**
   * 「推理」原文。thinking 文本挂在 provider 的 ContentPart 上（`p.thinking`），只落盘、不发模型，
   * 也不在展示消息里 —— 面板点开「推理」时按需取。
   *
   * 返回：`{ items: [{ label, chars, tokens }] }`，按消息倒序（最新在前）。只给预览（前 120 字符），
   * 不把几 MB 原文一次性传过 IPC；点开单条要全文时再取（超长截断到 20000 字符）。
   */
  ipcMain.handle(
    'chat:context-reasoning',
    (
      _e,
      sessionId: string,
      wantIndex?: number
    ):
      | { items: { label: string; chars: number; tokens: number }[] }
      | { text: string } => {
      const s = getSession(sessionId)
      if (!s) return wantIndex === undefined ? { items: [] } : { text: '' }
      // 收集顺序：按消息倒序（最新在前）、同一条消息内按块倒序 —— 与浏览器「最新的在最上」一致。
      const texts: string[] = []
      for (let i = s.messages.length - 1; i >= 0; i--) {
        const m = s.messages[i]
        const parts = typeof m.content === 'string' ? [] : (m.content ?? [])
        for (let j = parts.length - 1; j >= 0; j--) {
          const p = parts[j]
          if (p.type === 'text' && p.thinking) texts.push(p.thinking)
        }
      }
      // 只要单条全文（点开某一条时）：截到 20000 字符，避免把超长思维链整段塞回渲染层。
      if (wantIndex !== undefined) {
        const t = texts[wantIndex] ?? ''
        return { text: t.length > 20000 ? t.slice(0, 20000) + '\n…（已截断到 20000 字符）' : t }
      }
      return {
        items: texts.map((t) => {
          const one = t.replace(/\s+/g, ' ').trim()
          return {
            label: one.length > 120 ? one.slice(0, 120) + '…' : one,
            chars: t.length,
            tokens: Math.round(estimateTextTokens(t))
          }
        })
      }
    }
  )

  /**
   * 「思考随步骤的增添」数据：每步的思考 token（按轮分组），并尽量对齐 requestLog 的 `at` / `output`
   * （尾部对齐——压缩会把早期消息拆走，消息里的轮从尾部与 requestLog 吻合）。
   *
   * 为什么在主进程算：thinking 文本在 `p.thinking` 上，渲染层 messages 没有（见 chat:context-reasoning）。
   * 口径：思考 token = estimateTextTokens(p.thinking)，与 messageMix.reasoning 同一算法。
   */
  ipcMain.handle(
    'chat:context-reasoning-steps',
    (
      _e,
      sessionId: string
    ): { steps: { turn: number; step: number; tokens: number; at?: number; output?: number }[] } => {
      const s = getSession(sessionId)
      if (!s) return { steps: [] }
      // ① 从消息里按轮步数出每步思考 token（turn = 第几个真实用户轮，step = 该轮内第几条助手消息）
      const steps: { turn: number; step: number; tokens: number; at?: number; output?: number }[] = []
      let turn = 0
      let step = 0
      for (const m of s.messages) {
        if (isGenuineUserTurn(m)) {
          turn += 1
          step = 0
          continue
        }
        if (m.role !== 'assistant') continue
        step += 1
        const parts = typeof m.content === 'string' ? [] : (m.content ?? [])
        let tokens = 0
        for (const p of parts) if (p.type === 'text' && p.thinking) tokens += estimateTextTokens(p.thinking)
        steps.push({ turn, step, tokens: Math.round(tokens) })
      }
      // ② 尾部对齐 requestLog：按 turnId 分组得每轮步数与 at/output，从最后一轮往回比，步数相符才填。
      const log = s.requestLog ?? []
      const groups: { turnId: string; entries: typeof log }[] = []
      for (const e of log) {
        const last = groups.length > 0 ? groups[groups.length - 1] : null
        if (last !== null && last.turnId === (e.turnId ?? '')) last.entries.push(e)
        else groups.push({ turnId: e.turnId ?? '', entries: [e] })
      }
      // 消息侧按 turn 分组后的每轮步数
      const msgTurns: { turn: number; from: number; to: number }[] = []
      for (let i = 0; i < steps.length; i++) {
        const t = steps[i].turn
        const last = msgTurns.length > 0 ? msgTurns[msgTurns.length - 1] : null
        if (last !== null && last.turn === t) last.to = i
        else msgTurns.push({ turn: t, from: i, to: i })
      }
      // 从尾部逐轮对齐
      let gi = groups.length - 1
      let mi = msgTurns.length - 1
      while (gi >= 0 && mi >= 0) {
        const g = groups[gi]
        const mt = msgTurns[mi]
        const count = mt.to - mt.from + 1
        if (g.entries.length !== count) break
        for (let k = 0; k < count; k++) {
          const e = g.entries[k]
          const st = steps[mt.from + k]
          if (e.at !== undefined) st.at = e.at
          st.output = e.output
        }
        gi -= 1
        mi -= 1
      }
      return { steps }
    }
  )

  /**
   * 设置本对话的自动压缩触发比例（0～1）；ratio=null 恢复默认。立即落库、立即回推用量快照，
   * 下一轮（含轮中逐步检查）即按新比例判定——不必重启，也不必等一次压缩发生。
   * 超出 [COMPACT_RATIO_MIN, COMPACT_RATIO_MAX] 视为非法（返回当前快照，不改值）。
   */
  ipcMain.handle(
    'chat:set-compact-ratio',
    (_e, req: { sessionId: string; ratio: number | null }): UsageSnapshot | null => {
      const s = getSession(req?.sessionId)
      if (!s) return null
      const ratio = req?.ratio
      if (ratio === null || ratio === undefined) delete s.compactRatio
      else if (
        typeof ratio === 'number' &&
        Number.isFinite(ratio) &&
        ratio >= COMPACT_RATIO_MIN &&
        ratio <= COMPACT_RATIO_MAX
      )
        s.compactRatio = Number(ratio.toFixed(3))
      s.updatedAt = Date.now()
      saveProject(s.id)
      publishSessionsChanged()
      const ref = resolveModelRefOrNull(s.model) ?? resolveDefaultModel()
      if (!ref) return null
      const snap = usageSnapshotOf(s, ref)
      // 别处打开着的窗口也要跟着变（会话级事件）：阈值改了，胶囊的压缩线读数立刻更新。
      publishChatEventSnapshot(s.id, snap)
      return snap
    }
  )
}

/** 把快照当作会话级事件推出去（等价于 chat-state 的 emit('', sessionId, event)，此处避免多引一个模块）。 */
function publishChatEventSnapshot(sessionId: string, event: UsageSnapshot): void {
  publishChatEvent({ turnId: '', sessionId, event })
}
