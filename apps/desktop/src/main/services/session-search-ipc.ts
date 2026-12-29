import { ipcMain } from 'electron'
import type {
  ChatOrganizeSessionRequest,
  ChatOrganizeSessionResult,
  SessionOutline,
  SessionSearchResult
} from '../../shared/chat-protocol'
import { busySessions } from './chat-state'
import { getOutline, organizeSession } from './session-outline'
import { searchSessions, warmSearchIndex } from './session-search'

/** 对话搜索与会话纲要的 IPC（见 session-search.ts、session-outline.ts）。 */
export function registerSessionSearchIpc(): void {
  warmSearchIndex()
  ipcMain.handle('chat:search-sessions', (_e, query: unknown): Promise<SessionSearchResult> =>
    searchSessions(typeof query === 'string' ? query : '')
  )

  // 进行中的对话不整理：记录还在变，整理出来的马上就过时。
  ipcMain.handle(
    'chat:organize-session',
    async (_e, req: ChatOrganizeSessionRequest): Promise<ChatOrganizeSessionResult> => {
      if (busySessions.has(req.sessionId)) return { ok: false, code: 'busy' }
      const outline = await organizeSession(req.sessionId, req.force === true)
      return outline ? { ok: true, outline } : { ok: false, code: 'not-found' }
    }
  )

  ipcMain.handle('chat:get-outline', (_e, sessionId: unknown): SessionOutline | null =>
    typeof sessionId === 'string' ? getOutline(sessionId) : null
  )
}
