import { readFileSync } from 'fs'
import { join } from 'path'
import type { SessionOutline } from '../../shared/chat-protocol'
import { isEn } from '../locale'
import { writeFileAtomic } from './atomic-write'
import { readSessionForIndex, type StoredSession } from './chat-store'
import { getDevaHome } from './config'
import { askMemoryModel } from './memory-consolidate'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'
import { clipMiddle, extractSessionText, normalizeSpace, type SessionText } from './session-text'

/**
 * 会话纲要：把一条对话整理成标题、纲要、主要做的事情与关键词，存进 `<DEVA_HOME>/data/session-outlines.json`
 * （会话 id → 纲要），列表搜索据此命中（见 session-search.ts）。
 *
 * 归档时自动整理，也可在行菜单或输入框 /outline 手动整理。优先用这条对话的模型整理（单次调用，
 * 同记忆整理，见 memory-consolidate.ts askMemoryModel）；没有可用模型或调用失败时，从对话里直接提取一份，
 * 不让归档或搜索因模型不可用而落空。
 */

let store: Record<string, SessionOutline> | null = null
// 同一对话同时只整理一次：归档自动整理与手动整理撞上时，后来的等前一次的结果。
const running = new Map<string, Promise<SessionOutline | null>>()

function storePath(): string {
  return join(getDevaHome(), 'data', 'session-outlines.json')
}

function loadStore(): Record<string, SessionOutline> {
  if (store) return store
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8'))
    store = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, SessionOutline>) : {}
  } catch {
    store = {}
  }
  return store
}

function persist(): void {
  try {
    writeFileAtomic(storePath(), JSON.stringify(loadStore()))
  } catch (err) {
    console.warn('[session-outline] 纲要落盘失败', err)
  }
}

export function getOutline(sessionId: string): SessionOutline | null {
  return loadStore()[sessionId] ?? null
}

/** 删除对话时一并删掉它的纲要。 */
export function removeOutline(sessionId: string): void {
  const s = loadStore()
  if (!s[sessionId]) return
  delete s[sessionId]
  persist()
}

const firstLine = (s: string): string => s.split(/[\n。！？!?]/)[0].trim()
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** 不经模型，从对话里直接提取一份纲要：首个问题当标题，末条回复（或压缩摘要）当结果。 */
function extractiveOutline(s: StoredSession, text: SessionText): SessionOutline {
  const first = text.userPrompts[0] ?? ''
  const last = text.assistantReplies[text.assistantReplies.length - 1] ?? ''
  const summary = text.summaries[text.summaries.length - 1] ?? ''
  const headline = clip(normalizeSpace(s.title) || firstLine(first) || s.id, 40)
  const highlights = text.userPrompts.slice(0, 4).map((u) => clip(firstLine(u), 90)).filter((u) => u.length >= 4)
  if (last) highlights.push(clip(firstLine(last), 90))
  return {
    headline,
    summary: clip(normalizeSpace((summary || last || first).replace(/[#*`]/g, ' ')), 200),
    highlights,
    keywords: [],
    updatedAt: Date.now(),
    sessionUpdatedAt: s.updatedAt,
    source: 'extractive'
  }
}

/** 交给模型的材料：标题、挂载目录、用户的问题（太多时取头、中、尾）、压缩摘要、助手的结论、工具线索。 */
function digestFor(s: StoredSession, text: SessionText, en: boolean): string {
  const p = text.userPrompts
  const asks =
    p.length <= 12 ? p : [...p.slice(0, 5), ...p.slice(Math.floor(p.length / 2) - 1, Math.floor(p.length / 2) + 2), ...p.slice(-4)]
  const r = text.assistantReplies
  const replies = r.length <= 4 ? r : [r[0], ...r.slice(-3)]
  const L = en
    ? { title: 'Title', root: 'Folder', asks: 'User messages', sum: 'Earlier summary', rep: 'Assistant replies', tools: 'Tool calls' }
    : { title: '对话标题', root: '挂载目录', asks: '用户的消息', sum: '较早记录的摘要', rep: '助手的回复', tools: '工具调用' }
  const parts = [
    s.title ? `[${L.title}] ${s.title}` : '',
    s.focusRoot ? `[${L.root}] ${s.focusRoot}` : '',
    asks.length ? `[${L.asks}]\n${asks.map((t, i) => `${i + 1}. ${t.slice(0, 500)}`).join('\n')}` : '',
    text.summaries.length ? `[${L.sum}]\n${text.summaries[text.summaries.length - 1].slice(0, 4500)}` : '',
    replies.length ? `[${L.rep}]\n${replies.map((t) => t.slice(0, 1200)).join('\n\n')}` : '',
    text.toolHints ? `[${L.tools}]\n${text.toolHints.slice(0, 1800)}` : ''
  ]
  return clipMiddle(parts.filter(Boolean).join('\n\n'), 14000)
}

function systemPrompt(en: boolean): string {
  return en
    ? [
        'You organize an archived conversation into an outline that makes it easy to find later by search.',
        'Output only one JSON object, no other text:',
        '{"headline":"one-line title of what was actually done","summary":"40-120 words: goal, approach, result","highlights":["3-6 main things done or concluded; keep key paths, commands, URLs, services"],"keywords":["8-15 search keywords: platforms, tools, project names, domains, error terms, synonyms"]}',
        'Stay faithful to the conversation. Do not invent anything.'
      ].join('\n')
    : [
        '你负责把一条对话整理成纲要，方便以后用搜索找回。',
        '只输出一个 JSON 对象，不要任何其他文字：',
        '{"headline":"15~32 字，一句话说清这次实际做了什么","summary":"60~160 字：背景目标、做法与结果","highlights":["主要做的事情与结论 3~6 条，保留关键路径、命令、网址、平台名"],"keywords":["8~15 个搜索关键词：平台、工具、项目名、域名、报错词、中英文同义词"]}',
        '忠于对话内容，不得编造。'
      ].join('\n')
}

const strings = (v: unknown, max: number, len: number): string[] =>
  Array.isArray(v)
    ? v.map((x) => normalizeSpace(String(x ?? ''))).filter((x) => x.length >= 2 && x.length <= len).slice(0, max)
    : []

/** 解析模型输出；不成形返回 null。 */
export function parseOutline(text: string): Pick<SessionOutline, 'headline' | 'summary' | 'highlights' | 'keywords'> | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const o = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
    const headline = typeof o.headline === 'string' ? clip(normalizeSpace(o.headline), 48) : ''
    const summary = typeof o.summary === 'string' ? clip(normalizeSpace(o.summary), 400) : ''
    const highlights = strings(o.highlights, 8, 300)
    if (!headline && !summary && !highlights.length) return null
    return { headline, summary, highlights, keywords: strings(o.keywords, 20, 40) }
  } catch {
    return null
  }
}

async function build(sessionId: string, force: boolean): Promise<SessionOutline | null> {
  const s = readSessionForIndex(sessionId)
  if (!s) return null
  const prev = getOutline(sessionId)
  if (!force && prev?.source === 'llm' && prev.sessionUpdatedAt >= s.updatedAt) return prev
  const text = extractSessionText(s.messages)
  let outline = extractiveOutline(s, text)
  const model = resolveModelRefOrNull(s.model) ?? resolveDefaultModel()
  if (model && (text.userPrompts.length || text.assistantReplies.length)) {
    const en = isEn()
    try {
      const parsed = parseOutline(await askMemoryModel(model, systemPrompt(en), digestFor(s, text, en)))
      if (parsed)
        outline = {
          ...outline,
          headline: parsed.headline || outline.headline,
          summary: parsed.summary || outline.summary,
          highlights: parsed.highlights.length ? parsed.highlights : outline.highlights,
          keywords: parsed.keywords,
          source: 'llm'
        }
    } catch (err) {
      console.warn('[session-outline] 模型整理失败，改用直接提取', sessionId, err)
    }
  }
  loadStore()[sessionId] = outline
  persist()
  return outline
}

/** 整理一条对话的纲要并存下；找不到对话返回 null。force = 已有最新的模型纲要也重新整理。 */
export function organizeSession(sessionId: string, force = false): Promise<SessionOutline | null> {
  const cur = running.get(sessionId)
  if (cur) return cur
  const job = build(sessionId, force).finally(() => running.delete(sessionId))
  running.set(sessionId, job)
  return job
}
