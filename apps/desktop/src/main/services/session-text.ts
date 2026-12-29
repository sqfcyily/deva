import type { Message, TextPart } from '../providers/types'
import { AUTO_MARKER, CLEAR_MARKER, COMPACT_MARKER } from './model-view'
import { INSERT_MARKER, NOTIFY_MARKER } from './compaction'

/**
 * 从对话记录里取出供搜索与整理纲要用的文字（session-search.ts / session-outline.ts 共用）。
 * 只取人能读懂的部分：用户原话、助手回复、压缩摘要，以及工具调用里的命令 / 路径 / 网址等线索；
 * 引擎附带的清单块（技能、记忆）、自愈引导、清空标记、图片与工具结果正文都不取。
 */

/** 正文最多留多少字（超出掐掉中间，头尾都保留）。 */
const MAX_DIALOGUE_CHARS = 48000
const MAX_TOOL_CHARS = 12000

export interface SessionText {
  userPrompts: string[]
  assistantReplies: string[]
  /** 压缩摘要正文（较早的记录被压缩时生成）。 */
  summaries: string[]
  /**
   * 搜索用的对话正文：先是全部用户原话，再按顺序是助手回复与摘要。超长时掐掉中间，
   * 用户原话放前面，长对话里用户说过的话不会被掐掉（以后搜的多半是自己说过的词）。
   */
  dialogue: string
  /** 工具调用线索，一行一条。 */
  toolHints: string
}

export function normalizeSpace(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

/** 超长时掐掉中间：开头交代目标，结尾是结论，两头都要。 */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.45)
  return `${text.slice(0, head)}\n…\n${text.slice(text.length - (max - head - 3))}`
}

/** 用户消息里的原话：去掉引擎加的标记与说明；整条都是引擎注入的返回空串。 */
function userText(raw: string): string {
  if (raw.startsWith(AUTO_MARKER) || raw.startsWith(CLEAR_MARKER)) return ''
  let text = raw
  // 插入消息：标记 + 一行写给模型的说明 + 换行 + 用户原文。
  if (text.startsWith(INSERT_MARKER)) text = text.slice(text.indexOf('\n') + 1 || text.length)
  else if (text.startsWith(NOTIFY_MARKER)) text = text.slice(NOTIFY_MARKER.length)
  return normalizeSpace(text)
}

const HINT_KEYS = ['command', 'cmd', 'path', 'file_path', 'filePath', 'url', 'query', 'pattern', 'title', 'description']

function toolHint(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const rec = input as Record<string, unknown>
  const pieces = HINT_KEYS.map((k) => rec[k])
    .filter((v): v is string => typeof v === 'string' && !!v.trim())
    .map((v) => v.trim().slice(0, 180))
  return pieces.length ? `[${name}] ${pieces.join(' ')}`.slice(0, 240) : ''
}

export function extractSessionText(messages: Message[]): SessionText {
  const userPrompts: string[] = []
  const assistantReplies: string[] = []
  const summaries: string[] = []
  const others: string[] = []
  const hints = new Set<string>()
  const addUser = (raw: string): void => {
    if (raw.startsWith(COMPACT_MARKER)) {
      const s = normalizeSpace(raw.slice(COMPACT_MARKER.length))
      if (s) {
        summaries.push(s)
        others.push(s)
      }
      return
    }
    const s = userText(raw)
    if (!s) return
    userPrompts.push(s)
  }
  const addAssistant = (raw: string): void => {
    const s = normalizeSpace(raw)
    if (!s) return
    assistantReplies.push(s)
    others.push(s)
  }
  for (const m of messages) {
    if (typeof m.content === 'string') {
      if (m.role === 'user') addUser(m.content)
      else addAssistant(m.content)
      continue
    }
    for (const p of m.content) {
      if (p.type === 'text') {
        if ((p as TextPart).listing) continue
        // display 是用户实际打的字（text 可能被引擎展开过，如「/技能名」）。
        if (m.role === 'user') addUser(p.display ?? p.text)
        else addAssistant(p.text)
      } else if (p.type === 'tool_use') {
        const h = toolHint(p.name, p.input)
        if (h) hints.add(h)
      }
    }
  }
  return {
    userPrompts,
    assistantReplies,
    summaries,
    dialogue: clipMiddle([...userPrompts, ...others].join('\n'), MAX_DIALOGUE_CHARS),
    toolHints: clipMiddle([...hints].join('\n'), MAX_TOOL_CHARS)
  }
}
