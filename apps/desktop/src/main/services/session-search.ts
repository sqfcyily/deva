import { basename } from 'path'
import type { SessionSearchHit, SessionSearchResult } from '../../shared/chat-protocol'
import { listSessions, readSessionForIndex, sessionFileStamp, type ChatSessionMeta } from './chat-store'
import { listPersonas } from './personas'
import { getOutline } from './session-outline'
import { extractSessionText } from './session-text'

/**
 * 对话搜索（左侧列表搜索框，chat:search-sessions）：除标题、角色名、文件夹名外，还搜纲要（session-outline.ts）、
 * 对话正文（含压缩前的较早记录）与工具调用线索；已归档的对话也搜。
 *
 * 正文索引只在内存里：每条对话按文件修改时间 / 大小判断要不要重读，没变的直接用上次的结果，
 * 所以只有首次搜索要把对话读一遍（启动后也会在后台预先读，见 warmSearchIndex）。读的过程中定时让出主进程，
 * 几百条长对话也不会让窗口卡住；新的搜索来了，旧的那次就提前结束。多个词用空格分开，全部出现才算命中。
 */

interface IndexEntry {
  mtimeMs: number
  size: number
  dialogue: string
  toolHints: string
}

const index = new Map<string, IndexEntry>()
/** 每做这么久（毫秒）就让出一次主进程。 */
const SLICE_MS = 12
const yieldToLoop = (): Promise<void> => new Promise((r) => setImmediate(r))
// 最近一次搜索的序号：新搜索开始后，还在跑的旧搜索据此提前结束。
let searchSeq = 0

function entryFor(id: string): IndexEntry | null {
  const stamp = sessionFileStamp(id)
  if (!stamp) {
    index.delete(id)
    return null
  }
  const cur = index.get(id)
  if (cur && cur.mtimeMs === stamp.mtimeMs && cur.size === stamp.size) return cur
  const session = readSessionForIndex(id)
  if (!session) return cur ?? null
  const text = extractSessionText(session.messages)
  const entry = { ...stamp, dialogue: text.dialogue, toolHints: text.toolHints }
  index.set(id, entry)
  return entry
}

/** 删除对话时丢掉它的索引。 */
export function forgetSearchEntry(id: string): void {
  index.delete(id)
}

/**
 * 启动后在后台把全部对话建好索引：首次搜索不必当场读完所有对话（几百条对话要几秒）。
 * 每读一条就让出主进程一次，不卡界面与正在进行的回合。
 */
export function warmSearchIndex(delayMs = 15_000): void {
  setTimeout(() => {
    const ids = listSessions()
      .filter((m) => !m.parentId)
      .map((m) => m.id)
    const step = (): void => {
      const id = ids.shift()
      if (id === undefined) return
      try {
        entryFor(id)
      } catch {
        /* 单条读不出不影响其余：搜索时再试 */
      }
      setImmediate(step)
    }
    step()
  }, delayMs)
}

/** 取命中处前后的一段：优先选几个词挨得最近的位置。 */
export function snippetOf(text: string, terms: string[], max = 76): string {
  const low = text.toLowerCase()
  let best = -1
  let bestScore = -1
  for (const term of terms) {
    for (let from = 0, n = 0; n < 12; n++) {
      const at = low.indexOf(term, from)
      if (at < 0) break
      const win = low.slice(Math.max(0, at - 24), Math.max(0, at - 24) + max)
      const score = terms.reduce((sum, t) => sum + (win.includes(t) ? 10 + t.length : 0), 0)
      if (score > bestScore) {
        bestScore = score
        best = at
      }
      from = at + term.length
    }
  }
  if (best < 0) return text.slice(0, max).replace(/\s+/g, ' ')
  const start = Math.max(0, best - 22)
  const end = Math.min(text.length, start + max)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

function matchSession(m: ChatSessionMeta, terms: string[], personaName: string): SessionSearchHit | null {
  const all = (hay: string): boolean => terms.every((t) => hay.includes(t))
  const o = getOutline(m.id)
  const outlineText = o ? [o.headline, o.summary, ...o.highlights, ...o.keywords].filter(Boolean).join(' · ') : ''
  const header = [m.title, m.focusRoot ? basename(m.focusRoot.replace(/[\\/]+$/, '')) : '', personaName]
    .join(' ')
    .toLowerCase()
  if (all(header)) return { score: 100, source: 'title', snippet: o?.summary ? snippetOf(o.summary, terms, 68) : '' }
  const withOutline = `${header} ${outlineText.toLowerCase()}`
  if (outlineText && all(withOutline)) return { score: 85, source: 'outline', snippet: snippetOf(outlineText, terms) }
  const e = entryFor(m.id)
  if (!e) return null
  // 几个词可以分别落在标题、纲要、正文里：拼起来判断。
  const withDialogue = `${withOutline} ${e.dialogue.toLowerCase()}`
  if (all(withDialogue)) return { score: 65, source: 'content', snippet: snippetOf(e.dialogue, terms) }
  if (e.toolHints && all(`${withDialogue} ${e.toolHints.toLowerCase()}`))
    return { score: 45, source: 'tool', snippet: snippetOf(e.toolHints, terms) }
  return null
}

export async function searchSessions(rawQuery: string): Promise<SessionSearchResult> {
  const query = rawQuery.trim().toLowerCase()
  const terms = query.split(/\s+/).filter(Boolean)
  const results: Record<string, SessionSearchHit> = {}
  if (!terms.length) return { query, results }
  const seq = ++searchSeq
  const names = new Map(listPersonas().map((p) => [p.id, p.name]))
  let sliceStart = Date.now()
  // 成员会话不单独列在左侧列表，不搜。
  for (const m of listSessions()) {
    if (m.parentId) continue
    const hit = matchSession(m, terms, names.get(m.personaId ?? '') ?? '')
    if (hit) results[m.id] = hit
    if (Date.now() - sliceStart > SLICE_MS) {
      await yieldToLoop()
      if (seq !== searchSeq) return { query, results: {} }
      sliceStart = Date.now()
    }
  }
  return { query, results }
}
