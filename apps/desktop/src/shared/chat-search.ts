import { ATTACH_TEXT_PREFIX, ATTACH_FOLDER_PREFIX, ATTACH_PATH_PREFIX } from './attachment-markers'
import type { ChatSearchHit } from './chat-protocol'

export type SearchSession = { id: string; title: string; archived?: boolean }

export interface SearchText {
  role: ChatSearchHit['role']
  turn: number
  block: number
  text: string
  /** 同样的回答可能出现在不同问题下，定位时连同原问题一起复核。 */
  prompt: string
  messageIndex?: number
}

export const SEARCH_QUERY_LIMIT = 512

const hiddenPrefixes = ['⟦deva:', '<成员通知>', ATTACH_TEXT_PREFIX, ATTACH_FOLDER_PREFIX, ATTACH_PATH_PREFIX]

export function visibleInput(text: string): string {
  return text.trim() && !hiddenPrefixes.some((prefix) => text.startsWith(prefix)) ? text : ''
}

// 转义所有特殊字符，按字面匹配。直接在原文取下标，避免大小写转换改变 Unicode 字符串长度。
export function searchPattern(query: string): RegExp | null {
  const q = query.trim()
  return q ? new RegExp(q.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&'), 'giu') : null
}

/** 跳转时比对内容，不依赖重载后会变化的展示消息 ID。 */
export function fingerprintOf(item: SearchText): string {
  let hash = 2166136261
  for (const s of [item.prompt, item.text]) {
    for (let i = 0; i < s.length; i++) hash = Math.imul(hash ^ s.charCodeAt(i), 16777619)
  }
  return [item.prompt.length, item.text.length, hash >>> 0].join(':')
}

/** 全局每个文本块一条摘要；会话内查找按出现位置逐个遍历。 */
export function* matchesOf(
  session: SearchSession,
  item: SearchText,
  pattern: RegExp,
  all = false
): Generator<ChatSearchHit> {
  const { role, turn, block, text } = item
  let fingerprint: string | undefined
  for (const match of text.matchAll(pattern)) {
    const offset = match.index!
    const start = Math.max(0, offset - 64)
    const end = Math.min(text.length, offset + match[0].length + 64)
    const prefix = start > 0 ? '…' : ''
    yield {
      sessionId: session.id,
      title: session.title,
      archived: session.archived,
      role, turn, block, offset,
      fingerprint: (fingerprint ??= fingerprintOf(item)),
      snippet: prefix + text.slice(start, end) + (end < text.length ? '…' : ''),
      matchStart: offset - start + prefix.length,
      matchLength: match[0].length
    }
    if (!all) return
  }
}
