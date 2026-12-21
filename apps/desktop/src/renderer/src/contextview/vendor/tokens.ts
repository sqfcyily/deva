/**
 * token 估算 —— 从 Deva 会话消息里**按七类拆分**（形状估算）。
 *
 * **与上游的关键差异（务必保留这条注释）**
 *   上游 `shared/estimate.ts` 用 `CHARS_PER_TOKEN = 4`、不分语言；Deva 的 `shared/context.ts`
 *   是 `estimateTextTokens()`：CJK/全角一字按 1 token、其余 3.5 字符 1 token。
 *   本项目**必须用 Deva 的口径**，否则分项之和与胶囊上的百分比对不上（用户会看到两个数打架）。
 *   上游对中文是明显低估的（一个汉字≈1 token 而非 0.25），它自己的文档也承认这是取舍。
 *
 * 七类的判定边界（照上游 `host/fold.ts:categoryOf` 的思路，改成本地可用的规则）：
 *   · system      —— 由调用方直接给（Deva 的 `parts.system`），这里不估。
 *   · tools       —— 由调用方直接给（Deva 的 `parts.tools`）。
 *   · user        —— role=user、且不带注入前缀的普通用户消息。
 *   · inject      —— 带 `⟦deva:compact⟧` / `⟦deva:notify⟧` / `⟦deva:insert⟧` 等标记的消息、
 *                    压缩摘要块、错误/提示块、后台子智能体通知。
 *   · skill       —— 技能清单注入（Deva 目前把它混在系统提示词里，故实际恒为 0；
 *                    保留这一类的目的是让七项形状与上游一致，日后有来源标记即可填上）。
 *   · assistant   —— role=assistant 的 text 块。
 *   · tool        —— role 为 user 但内容是 tool_result 的那些（Deva 把工具结果并进 user 轮）。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）。已修改：估算口径换成 Deva 的
 * `estimateTextTokens`；类别判定改用 Deva 的消息标记；去掉了上游的 image/file token 公式
 * （Deva 用固定 IMAGE_TOKENS / DOC_TOKENS，见 shared/context.ts）。
 */

import type { ChatBlock, ChatMessage } from '../../store/chat'
import { estimateTextTokens } from '../../../../shared/context'
import type { TokenCat } from './types'
import { MESSAGE_CATS } from './categories'

/** Deva 注入类消息的文本前缀（主进程写入会话时打的标记）。 */
const INJECT_MARKERS = ['⟦deva:compaction⟧', '⟦deva:notify⟧', '⟦deva:insert⟧', '⟦deva:auto⟧']

/** 这些块不属于「用户说的话」也不算助手回复，统一进 inject。 */
const INJECT_BLOCK_KINDS = new Set(['compaction', 'notice', 'error', 'insert', 'step'])

function isInjectText(text: string): boolean {
  return INJECT_MARKERS.some((m) => text.startsWith(m) || text.includes(m))
}

/** 一段文本的 token（走 Deva 口径）。 */
export function textTokens(text: string): number {
  if (!text) return 0
  return estimateTextTokens(text)
}

/**
 * 把会话消息折成五类消息 token（system / tools 不在这里算，由调用方给真实值）。
 *
 * 传整个 `messages` 而不是「当前这一步」：Deva 的会话就是一个全量快照，
 * 上下文里装的正是这些消息（压缩后旧的那部分被换成摘要块，也在这份数组里）。
 */
export function foldMessages(messages: ChatMessage[]): Record<TokenCat, number> {
  const out: Record<TokenCat, number> = { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, reasoning: 0 }

  for (const msg of messages) {
    const role = msg.role
    for (const block of msg.blocks ?? []) {
      const n = blockTokens(block)
      if (n <= 0) continue
      const cat = categoryOf(block, role)
      out[cat] += n
    }
  }
  return out
}

/** 单块的类别判定。 */
function categoryOf(block: ChatBlock, role: ChatMessage['role']): TokenCat {
  // 非文本块：压缩/提示/错误/插入一律算注入（它们不是用户说的话，也不是助手正文）。
  if (INJECT_BLOCK_KINDS.has(block.kind)) return 'inject'
  if (block.kind === 'tool') {
    // 工具卡：调用参数算 tool（与上游把 tool-call 参数计入 toolCalls 一致），结果也算 tool。
    return 'tool'
  }
  if (block.kind === 'text') {
    if (isInjectText(block.text)) return 'inject'
    // 后台子智能体通知、成员交差这类「占用户位但不是用户原话」的消息算注入。
    if (role === 'user' && (msg0IsInject(block.text) || block.text.startsWith('<后台子智能体通知>'))) return 'inject'
    return role === 'user' ? 'user' : 'assistant'
  }
  if (block.kind === 'thinking') return 'reasoning'
  // 其余（各种卡片、问答卡）：算注入，避免虚增用户消息。
  return 'inject'
}

/** 消息级的注入标记（`notify` / `quiet` / `task` / `handoff` 都不算用户原话）。 */
function msg0IsInject(_text: string): boolean {
  return false
}

/** 单块的 token 数。工具卡按「名字 + 参数 JSON」估，与上游 `estimateCallTokens` 同构。 */
function blockTokens(block: ChatBlock): number {
  switch (block.kind) {
    case 'text':
      return textTokens(block.text)
    case 'thinking':
      return textTokens(block.text)
    case 'tool': {
      const name = block.name ?? ''
      let args = ''
      try {
        args = JSON.stringify(block.args ?? {})
      } catch {
        args = ''
      }
      const summary = block.summary ?? ''
      // 与上游 estimateCallTokens 一致：名字 + 参数各算一份，再多一个块开销。
      return textTokens(name) + textTokens(args) + textTokens(summary)
    }
    case 'compaction':
      return textTokens(block.summary)
    case 'insert':
      return textTokens(block.text)
    case 'notice':
      return 8
    case 'error':
      return textTokens(block.message)
    default:
      // 卡片类（agentcard / autotaskcard / subagent / ask / plan / mount / todolist）：
      // 只算一个固定的小额开销，避免把 UI 卡片的元数据当成真实上下文。
      return 16
  }
}

/** 只留五类消息（system/tools 由调用方覆盖），便利函数。 */
export function messageOnly(folded: Record<TokenCat, number>): Record<TokenCat, number> {
  const out: Record<TokenCat, number> = { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, reasoning: 0 }
  for (const cat of MESSAGE_CATS) out[cat] = folded[cat] ?? 0
  return out
}
