import { ipcMain } from 'electron'
import type {
  ChatForkFailure,
  ChatForkSessionRequest,
  ChatForkSessionResult,
  ChatPrepareForkRequest,
  ChatPrepareForkResult
} from '../../shared/chat-protocol'
import { isEn } from '../locale'
import { publishSessionsChanged } from './chat-bus'
import { getSession, hasIncompleteHistory, saveForkSession } from './chat-store'
import { busySessions, compacting, genId, historyLocked, rewinding } from './chat-state'
import { forkTarget } from './chat-fork-target'
import { createForkSnapshot } from './chat-fork-snapshot'
import { copyForkResults } from './chat-fork-files'

const unavailable: ChatForkFailure = { ok: false, reason: 'unavailable' }
const changed: ChatForkFailure = { ok: false, reason: 'changed' }
const pending = new Set<string>()

function locate(input: ChatPrepareForkRequest) {
  const id = input?.sourceSessionId
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || id.startsWith('task-')) return unavailable
  const source = getSession(id)
  if (!source || source.id !== id || source.parentId || source.archived || 'memberProfile' in source) return unavailable
  if (hasIncompleteHistory(source)) return { ok: false, reason: 'incomplete' } as const
  // 只读快照允许生成中查看之前的完整轮。压缩 / 回滚可能改写前缀，始终互斥。
  const generating = busySessions.has(id)
  if (historyLocked(id) && (!generating || compacting.has(id) || rewinding.has(id)))
    return { ok: false, reason: 'busy' } as const
  const result = forkTarget(source, generating, input.targetTurnIndex)
  return result.ok ? { ...result, source } : result
}

function prepare(input: ChatPrepareForkRequest): ChatPrepareForkResult {
  const target = locate(input)
  if (!target.ok) return target
  return { ok: true, request: target.request, previous: target.previous }
}

async function forkSession(input: ChatForkSessionRequest): Promise<ChatForkSessionResult> {
  if (!Number.isInteger(input?.targetTurnIndex) || typeof input.targetAnchor !== 'string') return changed
  const target = locate(input)
  if (!target.ok) return target
  if (target.request.targetAnchor !== input.targetAnchor) return changed
  const { source, end } = target
  if (pending.has(source.id)) return { ok: false, reason: 'busy' }
  pending.add(source.id)
  try {
    const title = isEn() ? `${source.title || 'New chat'} (branch)` : `${source.title || '新对话'}（分支）`
    const fork = createForkSnapshot(source, genId('fork'), end, title)
    await copyForkResults(source.id, fork)
    // 跨异步文件复制后重新定位，避免把已经回滚的历史保存下来。
    const current = locate(input)
    if (!current.ok) return current
    if (current.request.targetAnchor !== input.targetAnchor) return changed
    saveForkSession(fork)
    publishSessionsChanged()
    return { ok: true, sessionId: fork.id }
  } catch {
    return { ok: false, reason: 'save-failed' }
  } finally {
    pending.delete(source.id)
  }
}

export function registerChatForkIpc(): void {
  ipcMain.handle('chat:prepare-fork', (_event, request: ChatPrepareForkRequest) => prepare(request))
  ipcMain.handle('chat:fork-session', (_event, request: ChatForkSessionRequest) => forkSession(request))
}
