import type { ChatMessage } from '../store/chat'
import { hasProcess, splitProcess } from '../features/chat/blocks'
import type { ChatSearchHit } from '../../../shared/chat-protocol'
import { fingerprintOf, searchPattern, visibleInput, type SearchText } from '../../../shared/chat-search'

/** 当前会话搜索和全局只读扫描遵循同一组可见文本规则。 */
export function displaySearchTexts(messages: ChatMessage[], streaming: boolean): SearchText[] {
  const out: SearchText[] = []
  let turn = -1
  let prompt = ''
  const counters = new Map<SearchText['role'], number>()
  const add = (role: SearchText['role'], text: string, messageIndex: number): void => {
    if (!text.trim()) return
    const block = counters.get(role) ?? 0
    counters.set(role, block + 1)
    out.push({ role, text, prompt, turn, block, messageIndex })
  }

  messages.forEach((message, messageIndex) => {
    if (message.role === 'user') {
      turn++
      prompt = message.notify || message.quiet || message.task ? '' :
        visibleInput(message.blocks.filter((block) => block.kind === 'text').map((block) => block.text).join(''))
      counters.clear()
      add('user', prompt, messageIndex)
      return
    }

    if (turn < 0) return
    const split = splitProcess(message.blocks, streaming && messageIndex === messages.length - 1)
    const visible = split ? split.visible : hasProcess(message.blocks) ? [] : message.blocks
    for (const block of message.blocks) if (block.kind === 'insert') add('insert', visibleInput(block.text), messageIndex)
    for (const block of visible) if (block.kind === 'text') add('assistant', block.text, messageIndex)
  })
  return out
}

/** 轮次可能因删轮发生偏移。优先复核原位置，不能唯一重定位时不猜。 */
export function locateSearchHit(items: SearchText[], hit: ChatSearchHit, query: string): SearchText | undefined {
  const pattern = searchPattern(query)
  if (!pattern) return
  const candidates = items.filter((item) => {
    if (item.role !== hit.role || item.text.length < hit.offset + hit.matchLength) return false
    pattern.lastIndex = hit.offset
    return pattern.exec(item.text)?.index === hit.offset && fingerprintOf(item) === hit.fingerprint
  })
  return candidates.find((item) => item.turn === hit.turn && item.block === hit.block)
    ?? (candidates.length === 1 ? candidates[0] : undefined)
}
