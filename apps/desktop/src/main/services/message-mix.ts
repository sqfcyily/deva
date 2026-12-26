/**
 * 消息五类分项统计（**主进程侧算**，渲染层不再自己遍历全部 messages）。
 *
 * 为什么挪到主进程：原来的做法是渲染层 `ContextComposition` 里每帧调 `foldMessages(messages)`，
 * 它要遍历全部消息、对每个 tool 块做 `JSON.stringify(input)`。实测 1176 条消息 / 1338 块：
 * 中位 4.21 ms、最差 10.07 ms —— 占一帧预算（16.7 ms）的 25%，而且 `messages` 在流式时**每帧都变**，
 * 所以那个 useMemo 每帧都会重算。监控抓到的 renderer CPU 峰值 5~7 秒/2 秒，这是其中一块。
 *
 * 现在改成：主进程在每步组装请求时顺手算一次（那时本来就在遍历 history 算 messageTokens），
 * 结果随 `context_usage` 一起下发，渲染层直接读字段、O(1)。
 *
 * 口径与渲染层旧实现一致（否则界面上的分项会变）：
 *  · user      —— 普通用户文本消息
 *  · inject    —— 带 `⟦deva:...⟧` 标记的消息、压缩摘要、提示/错误块、后台通知
 *  · skill     —— Deva 的技能清单混在系统提示词里，故恒为 0（保留这类让七项形状与上游一致）
 *  · assistant —— 助手正文
 *  · tool      —— 工具调用与工具结果
 *
 * 注意：`ContentPart` 只有五种（text / tool_use / tool_result / image / document），**没有 thinking**。
 * 思考过程落盘时不保留（只在流式事件里出现），所以 assistant 这一类只含正文。
 */

import type { ContentPart, Message } from '../providers/types'
import { estimateTextTokens } from '../../shared/context'
import { lapStartOf, modelMessages, stripThinkingBeforeLap, type NoticeLike } from './model-view'

/** Deva 注入类消息的文本前缀（主进程写入会话时打的标记）。 */
const INJECT_MARKERS = ['⟦deva:compaction⟧', '⟦deva:notify⟧', '⟦deva:insert⟧', '⟦deva:auto⟧']

/** 与 shared/context.ts 的固定口径一致（图片/文档按估值，不算 base64 长度）。 */
const IMAGE_TOKENS = 1600
const DOC_TOKENS = 3000

export interface MessageMix {
  user: number
  inject: number
  skill: number
  assistant: number
  tool: number
  /**
   * 推理（2026-12-10 新增）：助手消息里 `thinking` 字段的 token 数。
   *
   * 为什么加：从前思考文本落盘即丢，这一类恒为 0、也算不出来（`ContentPart` 里根本没有 thinking）。
   * 现在 `agent-loop.ts` 把思考挂在 text 块的 `thinking` 字段上落地，这里才有东西可算。
   * 缺省 = 旧会话没有思考文本，或该模型不返回思考流。
   *
   * **口径（2026-12-18 改）**：`reasoning` 只算「真的回传进上下文的那部分」——
   * `billedMixOf` 算出来的值（「轮次内保留思考」开着时轮次内的思考；关着时恒为 0）；不算的进 `reasoningAside`。
   */
  reasoning: number
  /**
   * 没计入上下文（没回传）的思考 token（2026-12-18 新增）：只用于界面上那句「不计入 ≈X」。
   * `reasoning + reasoningAside` = 这条视图里全部 thinking 的估算。
   */
  reasoningAside?: number
}

function isInjectText(text: string): boolean {
  return INJECT_MARKERS.some((m) => text.startsWith(m) || text.includes(m))
}

/** 一个内容块的 token 与类别。 */
function blockOf(part: ContentPart, role: Message['role']): { cat: keyof MessageMix; tokens: number } {
  switch (part.type) {
    case 'text': {
      const t = part.text ?? ''
      if (isInjectText(t)) return { cat: 'inject', tokens: estimateTextTokens(t) }
      return { cat: role === 'user' ? 'user' : 'assistant', tokens: estimateTextTokens(t) }
    }
    case 'tool_use': {
      // 与上游 estimateCallTokens 同构：名字 + 参数各算一份。
      let args = ''
      try {
        args = JSON.stringify(part.input ?? {})
      } catch {
        args = ''
      }
      return { cat: 'tool', tokens: estimateTextTokens(part.name ?? '') + estimateTextTokens(args) }
    }
    case 'tool_result': {
      // content 是字符串（图片另在 images 字段，按固定口径加）。
      const tokens = estimateTextTokens(part.content ?? '') + (part.images?.length ? IMAGE_TOKENS * part.images.length : 0)
      return { cat: 'tool', tokens }
    }
    case 'image':
      return { cat: 'tool', tokens: IMAGE_TOKENS }
    case 'document':
      return { cat: 'tool', tokens: DOC_TOKENS }
    default:
      return { cat: 'inject', tokens: 8 }
  }
}

/**
 * 把（已经 modelMessages 处理过的）历史折成五类。调用点在组装请求处，每步一次。
 *
 * @param messages 这一步真正要发给模型的 messages（即 modelMessages(history) 的结果）
 */
export function messageMixOf(messages: Message[]): MessageMix {
  const out: MessageMix = { user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, reasoning: 0 }
  for (const m of messages) {
    const parts: ContentPart[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content ?? [])
    for (const p of parts) {
      const { cat, tokens } = blockOf(p, m.role)
      out[cat] += tokens
      // 思考文本额外再记一笔（2026-12-10 新增）：它与正文挂在**同一个 text 块**上
      // （`thinking` 是引擎侧字段，见 providers/types.ts），所以不能靠 `blockOf` 的单一返回值分类，
      // 否则「既有正文又有思考」的块会漏掉一边。这里在正文算完之后补上思考那份。
      if (p.type === 'text' && p.thinking) out.reasoning += estimateTextTokens(p.thinking)
    }
  }
  return out
}

/**
 * 「推理」计不计数，跟着「轮次内保留思考」开关走（2026-12-18）——一切按**实际发出去的那份视图**算：
 *   · `carryOn === true`（开关开 + 模型认 reasoning_content）：轮次内的思考会随请求回传、进 prompt →
 *     这部分记进 `reasoning`（计入上下文构成）；轮次外的记进 `reasoningAside`（只显示「不计入」）。
 *   · 否则：`reasoning` = 0、全部思考进 `reasoningAside`，与改造前一致。
 * `history` 是完整记录（`modelMessages` 的截取在里面做），`notices` 用来判轮次边界（见 model-view.ts 的 lapStartOf）。
 */
export function billedMixOf(history: Message[], notices: readonly NoticeLike[], carryOn: boolean): MessageMix {
  const view = modelMessages(history)
  const all = messageMixOf(view) // 这条视图里全部 thinking（reasoning 那一格）
  if (!carryOn || all.reasoning <= 0) {
    return { ...all, reasoning: 0, reasoningAside: all.reasoning }
  }
  const lap = lapStartOf(history, notices)
  // 剥掉轮次外的 thinking 之后剩下的就是会被回传的；lap <= 0 时 stripThinkingBeforeLap 原样返回（整个视图都在轮次内）。
  // 这里只数 thinking（不再 messageMixOf 整份——正文那部分已经算过，6M 字符的思考再估一遍是浪费）。
  let billed = 0
  for (const m of stripThinkingBeforeLap(view, history, lap)) {
    if (typeof m.content === 'string') continue
    for (const p of m.content) if (p.type === 'text' && p.thinking) billed += estimateTextTokens(p.thinking)
  }
  return { ...all, reasoning: billed, reasoningAside: Math.max(0, all.reasoning - billed) }
}
