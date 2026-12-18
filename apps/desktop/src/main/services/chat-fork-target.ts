import { createHash } from 'node:crypto'
import type { ChatForkFailure, ChatForkSessionRequest } from '../../shared/chat-protocol'
import type { Message } from '../providers/types'
import type { StoredSession } from './chat-store'
import { turnRanges } from './chat-history'

type ForkTarget = { ok: true; request: ChatForkSessionRequest; end: number; previous: boolean }

/** 校验整个前缀，不能截断一次工具调用，也不能替正在运行的来源补写结果。 */
function validPairs(messages: Message[], end: number): boolean {
  const pending = new Set<string>()
  for (let i = 0; i < end; i++) {
    const { role, content } = messages[i]
    if (pending.size && role !== 'user') return false
    if (typeof content !== 'string') {
      for (const part of content) {
        if (part.type === 'tool_use') {
          if (role !== 'assistant' || pending.has(part.id)) return false
          pending.add(part.id)
        } else if (part.type === 'tool_result') {
          if (role !== 'user' || !pending.delete(part.toolUseId)) return false
        }
      }
    }
    if (role === 'user' && pending.size) return false
  }
  return !pending.size
}

/** 只定位已结束轮。追加新一轮不改变旧锚点，前缀重排、压缩、删轮则必须重选。 */
export function forkTarget(
  source: StoredSession,
  generating: boolean,
  requested?: number
): ForkTarget | ChatForkFailure {
  const messages = source.messages
  const ranges = turnRanges(messages)
  const last = ranges.length - (generating ? 2 : 1)
  if (requested !== undefined && (!Number.isInteger(requested) || requested < 0 || requested >= ranges.length))
    return { ok: false, reason: 'changed' }
  if (requested !== undefined && requested > last) return { ok: false, reason: 'unfinished' }
  if (last < 0) return { ok: false, reason: 'empty' }
  const targetTurnIndex = requested ?? last
  const { start, end } = ranges[targetTurnIndex]
  if (!validPairs(messages, end)) return { ok: false, reason: 'incomplete' }
  // 意外中断只留下请求、没有回复或终态提示时，不把它当作完整的一轮。
  if (!messages.slice(start, end).some((m) => m.role === 'assistant') &&
      !source.notices?.some((n) => n.after > start && n.after <= end))
    return { ok: false, reason: 'incomplete' }

  const hash = createHash('sha256').update(JSON.stringify([source.id, targetTurnIndex]))
  for (let i = 0; i < end; i++) hash.update(JSON.stringify(messages[i]))
  return {
    ok: true,
    end,
    previous: generating,
    request: { sourceSessionId: source.id, targetTurnIndex, targetAnchor: hash.digest('hex') }
  }
}
