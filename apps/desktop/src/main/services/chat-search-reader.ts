/**
 * 仅供搜索线程读取。不能走 getSession/loadDisplay：它们会恢复媒体、缓存、修复历史和清理旧拆分文件。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Message, TextPart } from '../providers/types'
import type { ChatSearchBatch, ChatSearchHit, ChatSearchRequest } from '../../shared/chat-protocol'
import { matchesOf, searchPattern, visibleInput, type SearchSession, type SearchText } from '../../shared/chat-search'
import { hasToolResult, insertBody, isCompactionSummary, isGenuineUserTurn } from './model-view'
import { shownText } from './skill-invoke'

/** 直接查侧栏快照中的 id，不另行扫描目录或重建索引。落盘状态可能已变，再查一次成员与归档标记。 */
export function readHistory(dir: string, id: string, includeArchived: boolean): {
  session: SearchSession
  messages: Message[]
} | null {
  if (!/^[\w-]+$/.test(id) || id === '_index' || id.startsWith('task-')) return null
  const raw = JSON.parse(readFileSync(join(dir, id + '.json'), 'utf8'))
  if (raw.id !== id || !Array.isArray(raw.messages)) throw new Error('Invalid session')
  if (raw.parentId || (raw.archived && !includeArchived)) return null
  const session = { id, title: typeof raw.title === 'string' ? raw.title : '', archived: !!raw.archived }
  const { compacted, messages } = raw
  if (!compacted) return { session, messages }
  // 只读本会话引用的拆分文件，追加后还没被主文件确认的尾行不计入历史。
  const { file, count } = compacted
  if (!Number.isSafeInteger(count) || count < 0 || typeof file !== 'string' ||
      !file.startsWith(id + '.compacted-') || !/^[\w-]+\.compacted-[\w-]+\.jsonl$/.test(file))
    throw new Error('Invalid history reference')
  const older: Message[] = []
  for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
    if (older.length === count) break
    if (line.trim()) older.push(JSON.parse(line))
  }
  if (older.length !== count) throw new Error('Missing history')
  return { session, messages: older.concat(messages) }
}

function questionOf(message: Message): string {
  if (typeof message.content === 'string') return visibleInput(shownText(message.content))
  const question = message.content.filter((p): p is TextPart => p.type === 'text').pop()
  return question && !question.listing ? visibleInput(shownText(question)) : ''
}

type VisibleEvent = { kind: 'text'; text: string } | { kind: 'step' } | { kind: 'insert'; text: string }

/** 保持真实气泡轮号，跳过工具原始内容；只取 splitProcess 折叠边界之后的回复文本。 */
export function historyTexts(messages: Message[]): SearchText[] {
  const out: SearchText[] = []
  let turn = -1
  let prompt = ''
  let events: VisibleEvent[] = []
  let replyBlock = 0
  let insertBlock = 0

  const flush = (): void => {
    let lastStep = -1
    events.forEach((event, index) => { if (event.kind !== 'text') lastStep = index })
    events.forEach((event, index) => {
      if (event.kind === 'insert')
        out.push({ role: 'insert', text: event.text, prompt, turn, block: insertBlock++ })
      else if (event.kind === 'text' && index > lastStep)
        out.push({ role: 'assistant', text: event.text, prompt, turn, block: replyBlock++ })
    })
    events = []
  }

  for (const [index, message] of messages.entries()) {
    if (isGenuineUserTurn(message)) {
      flush()
      turn++
      prompt = questionOf(message)
      replyBlock = 0
      insertBlock = 0
      if (prompt) out.push({ role: 'user', text: prompt, prompt, turn, block: 0 })
    } else if (isCompactionSummary(message) && messages[index + 1]?.role === 'assistant') {
      // 轮中压缩在展示层是一条过程节点；轮间摘要不改变上一轮最终回复。
      events.push({ kind: 'step' })
    } else if (turn >= 0 && message.role === 'assistant') {
      if (typeof message.content === 'string') {
        if (message.content.trim()) events.push({ kind: 'text', text: message.content })
      } else {
        for (const part of message.content) {
          if (part.type === 'tool_use') {
            // 角色 / 任务提案是固定卡片，不折叠其前的正文。
            if (part.name !== 'propose_agent' && part.name !== 'create_task') events.push({ kind: 'step' })
          } else if (part.type === 'text' && !part.listing && part.text.trim())
            events.push({ kind: 'text', text: part.text })
        }
      }
    } else if (turn >= 0 && message.role === 'user' && hasToolResult(message) && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type !== 'text' || part.listing) continue
        const body = insertBody(part.text)
        if (body === null) continue
        const text = visibleInput(body)
        events.push(text ? { kind: 'insert', text } : { kind: 'step' })
      }
    }
  }
  flush()
  return out
}

/** 侧栏已按最近更新排列。按需推进生成器，翻页时不重扫前页，不建立持久索引。 */
export function* searchBatches({
  requestId, dir, sessionIds, includeArchived, query
}: ChatSearchRequest & { dir: string }): Generator<ChatSearchBatch> {
  const pattern = searchPattern(query)
  let hits: ChatSearchHit[] = []
  let incomplete = 0
  let pageSize = 0
  const take = (status: ChatSearchBatch['status']): ChatSearchBatch => {
    const batch = { requestId, hits, incomplete, status }
    hits = []
    return batch
  }
  if (pattern) {
    for (const id of new Set(sessionIds)) {
      try {
        const record = readHistory(dir, id, includeArchived)
        if (!record) continue
        const { session, messages } = record
        const items = historyTexts(messages).reverse()
        items.unshift({ role: 'title', text: session.title, turn: -1, block: 0, prompt: '' })
        for (const item of items) {
          for (const hit of matchesOf(session, item, pattern)) {
            // 看到下一条再提示翻页，避免恰好 120 条时给出空的下一页。
            if (pageSize === 120) {
              yield take('more')
              pageSize = 0
            }
            hits.push(hit)
            pageSize++
            if (hits.length === 20) yield take('searching')
          }
        }
      } catch {
        // 不把路径和对话内容带回渲染层或写入日志。坏文件不影响其余会话。
        incomplete++
      }
    }
  }
  yield take('done')
}
