import { useEffect, useRef, useState, type RefObject } from 'react'
import type { ChatMessage } from '../store/chat'
import { displaySearchTexts, locateSearchHit } from './history-search-display'
import type { SearchTarget } from './useHistorySearch'
import { useStableCallback } from './shell-common'

interface JumpOptions {
  target: SearchTarget | null
  sessionId: string
  messages: ChatMessage[]
  streaming: boolean
  scrollRef: RefObject<HTMLElement>
  jumpToTurn: (turn: number) => void
  onResolved: (nonce: number, found: boolean) => void
}

interface Flash {
  sessionId: string
  messageId: string
  insert: boolean
  text: string
  offset: number
  length: number
}

/** 用实际文本节点定位，不改动 React 管理的 Markdown DOM。格式化导致找不到原文时只突出气泡。 */
function highlightText(element: HTMLElement, flash: Flash): Range | null {
  if (!('highlights' in CSS)) return null
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let range: Range | null = null
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (flash.insert && !node.parentElement?.closest('.tl__insert')) continue
    if (!flash.insert && node.parentElement?.closest('.tl__item, .msg__process-row')) continue
    const start = (node.nodeValue ?? '').indexOf(flash.text)
    if (start < 0) continue
    if (range) return null
    range = new Range()
    range.setStart(node, start + flash.offset)
    range.setEnd(node, start + flash.offset + flash.length)
  }
  if (range) CSS.highlights.set('deva-history', new Highlight(range))
  return range
}

/** 在会话切换的贴底复位之后调用。命中后先换渲染窗口，下一帧再看实际气泡的位置。 */
export function useHistorySearchJump({
  target, sessionId, messages, streaming, scrollRef, jumpToTurn, onResolved
}: JumpOptions): Flash | null {
  const [flash, setFlash] = useState<Flash | null>(null)
  const applied = useRef<number>()
  const jump = useStableCallback(jumpToTurn)
  useEffect(() => setFlash(null), [sessionId])
  useEffect(() => {
    if (!target || target.hit.sessionId !== sessionId || applied.current === target.nonce) return
    if (!messages.length) {
      const timeout = window.setTimeout(() => onResolved(target.nonce, false), 5000)
      return () => window.clearTimeout(timeout)
    }
    applied.current = target.nonce
    const { hit, query, nonce } = target
    const item = locateSearchHit(displaySearchTexts(messages, streaming), hit, query)
    if (item?.messageIndex === undefined) {
      setFlash(null)
      onResolved(nonce, false)
      return
    }
    jump(item.turn)
    setFlash({
      sessionId, messageId: messages[item.messageIndex].id, insert: hit.role === 'insert',
      text: item.text, offset: hit.offset, length: hit.matchLength
    })
    onResolved(nonce, true)
    return
  }, [target, messages, streaming, sessionId, onResolved, jump])

  // 父组件收到 onResolved 就会清空 target；高亮计时不能挂在上一个 effect 上。
  useEffect(() => {
    if (!flash) return
    const frame = requestAnimationFrame(() => {
      const pane = scrollRef.current
      const bubble = pane?.querySelector<HTMLElement>('.cf-msg.is-search-hit')
      if (!pane || !bubble) return
      const range = highlightText(bubble, flash)
      const rect = (range ?? bubble).getBoundingClientRect()
      const bounds = pane.getBoundingClientRect()
      if (rect.top < bounds.top || rect.bottom > bounds.bottom)
        pane.scrollTop += rect.top - bounds.top - Math.min(96, pane.clientHeight / 3)
    })
    const timer = window.setTimeout(() => setFlash(null), 2800)
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      CSS.highlights?.delete('deva-history')
    }
  }, [flash, scrollRef])
  return flash?.sessionId === sessionId ? flash : null
}
