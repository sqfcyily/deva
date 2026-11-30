import type { ContextBreakdown } from '../../shared/chat-protocol'
import { estimateTextTokens } from '../../shared/context'
import type { ContentPart, Message, ToolSpec } from '../providers/types'
import { messageTokens, partTokens } from './compaction'
import type { StoredSession } from './chat-store'
import { isMcpTool } from './tools'

/**
 * 上下文占用分项（输入框上下文卡片显示用，只读，不参与任何判定）。
 *
 * 一次请求 = 系统提示词 + 工具定义 + 模型看到的消息。系统提示词与工具表在每轮开头定下（见 chat-turns.ts），
 * 那时按字符估算一次记进 session.promptShape（随会话落盘，重开对话也有）；消息部分每次现算，
 * 再从中拆出随消息下发的清单（技能 / 记忆 / 工具用法 / 成员）与子智能体的派发及结果。
 * 各项都是估算；有真实读数时由调用方按比例对齐到真实总量（见 scaleBreakdown）。
 */

/** 每轮开头记下的固定开销：系统提示词与工具定义的估算 token 数。 */
export interface PromptShape {
  system: number
  tools: number
  mcpTools: number
}

/** 工具定义的估算：名称 + 说明 + 参数结构，再加每个工具的固定包装开销。 */
function toolTokens(t: ToolSpec): number {
  return estimateTextTokens(t.name + t.description + JSON.stringify(t.inputSchema ?? {})) + 8
}

/** 估算一轮请求的固定开销（本轮开头调用，结果写进 session.promptShape）。 */
export function promptShape(system: string, tools: ToolSpec[]): PromptShape {
  let builtin = 0
  let mcp = 0
  for (const t of tools) {
    if (isMcpTool(t.name)) mcp += toolTokens(t)
    else builtin += toolTokens(t)
  }
  return { system: Math.round(estimateTextTokens(system)), tools: Math.round(builtin), mcpTools: Math.round(mcp) }
}

const SUBAGENT_TOOLS = new Set(['run_subagent', 'send_to_subagent'])

function isListing(p: ContentPart): boolean {
  return (p.type === 'text' || p.type === 'tool_result') && !!p.listing
}

/** 拆分模型看到的消息：清单、子智能体（派发调用 + 交回的结果）、其余。 */
function splitMessages(messages: Message[]): Pick<ContextBreakdown, 'listings' | 'subagents' | 'messages'> {
  const subIds = new Set<string>()
  for (const m of messages)
    if (m.role === 'assistant' && typeof m.content !== 'string')
      for (const p of m.content) if (p.type === 'tool_use' && SUBAGENT_TOOLS.has(p.name)) subIds.add(p.id)

  let listings = 0
  let subagents = 0
  let total = 0
  for (const m of messages) {
    total += messageTokens(m)
    if (typeof m.content === 'string') continue
    for (const p of m.content) {
      if (isListing(p)) listings += partTokens(p)
      else if (p.type === 'tool_use' && subIds.has(p.id)) subagents += partTokens(p)
      else if (p.type === 'tool_result' && subIds.has(p.toolUseId)) subagents += partTokens(p)
    }
  }
  return {
    listings: Math.round(listings),
    subagents: Math.round(subagents),
    messages: Math.max(0, Math.round(total - listings - subagents))
  }
}

/** 分项估算；还没发过请求（不知道系统提示词与工具多大）时返回 undefined。 */
export function estimateBreakdown(
  session: Pick<StoredSession, 'promptShape'>,
  messages: Message[]
): ContextBreakdown | undefined {
  const shape = session.promptShape
  if (!shape) return undefined
  return { ...shape, ...splitMessages(messages) }
}

export function breakdownTotal(b: ContextBreakdown): number {
  return b.system + b.tools + b.mcpTools + b.listings + b.subagents + b.messages
}

/**
 * 按比例把估算分项对齐到真实总量：卡片上各项加起来等于上方的总数，不会出现「分项之和 ≠ 已用」。
 * 字符估算对中英文、代码的偏差大体同向，按比例缩放比把差额全记到某一项上更接近实际。
 */
export function scaleBreakdown(b: ContextBreakdown, used: number): ContextBreakdown {
  const sum = breakdownTotal(b)
  if (sum <= 0 || used <= 0) return b
  const k = used / sum
  const keys = Object.keys(b) as (keyof ContextBreakdown)[]
  const out = { ...b }
  for (const key of keys) out[key] = Math.round(b[key] * k)
  return out
}
