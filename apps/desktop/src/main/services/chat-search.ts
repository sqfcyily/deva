import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { ipcMain, type BrowserWindow, type WebContents } from 'electron'
import type { ChatSearchBatch, ChatSearchRequest } from '../../shared/chat-protocol'
import { SEARCH_QUERY_LIMIT } from '../../shared/chat-search'
import { getDevaHome } from './config'

// 每个窗口最多一个任务。改词、关闭面板或窗口销毁时连同正在解析的大文件一起取消。
export function registerChatSearchIpc(mainWindow: () => BrowserWindow | null): void {
  const jobs = new Map<WebContents, { id: string; stop: () => void; more: () => void }>()
  ipcMain.on('chat:search', ({ sender }, request: ChatSearchRequest) => {
    if (sender !== mainWindow()?.webContents) return
    jobs.get(sender)?.stop()
    const id = request?.requestId
    const send = (batch: ChatSearchBatch): void => {
      if (!sender.isDestroyed()) sender.send('chat:search-batch', batch)
    }
    const fail = (): void => send({ requestId: id, hits: [], incomplete: 0, status: 'error' })
    if (typeof id !== 'string' || !id || typeof request.includeArchived !== 'boolean' ||
        typeof request.query !== 'string' || !request.query.trim() || request.query.length > SEARCH_QUERY_LIMIT ||
        !Array.isArray(request.sessionIds) || request.sessionIds.length > 10000 ||
        request.sessionIds.some((sessionId) => typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId))) return fail()
    let worker: Worker
    try {
      worker = new Worker(join(__dirname, 'chat-search-worker.js'), {
        workerData: {
          requestId: id,
          dir: join(getDevaHome(), 'data', 'chats'),
          sessionIds: request.sessionIds,
          includeArchived: request.includeArchived,
          query: request.query
        }
      })
    } catch {
      return fail()
    }
    let active = true
    let waitingForMore = false
    const stop = (): void => {
      if (!active) return
      active = false
      jobs.delete(sender)
      sender.off('destroyed', stop)
      sender.off('did-start-loading', stop)
      void worker.terminate()
    }
    jobs.set(sender, { id, stop, more: () => {
      if (!waitingForMore) return
      waitingForMore = false
      worker.postMessage('more')
    } })
    sender.once('destroyed', stop)
    sender.once('did-start-loading', stop)
    worker.on('message', (batch: ChatSearchBatch) => {
      if (!active) return
      if (batch.status === 'more') waitingForMore = true
      send(batch)
      if (batch.status === 'done') stop()
    })
    const failed = (): void => {
      if (active) fail()
      stop()
    }
    worker.once('error', failed)
    worker.once('exit', failed)
  })
  ipcMain.on('chat:search-more', ({ sender }, id: string) => {
    const job = jobs.get(sender)
    if (job?.id === id) job.more()
  })
  ipcMain.on('chat:search-cancel', ({ sender }, id: string) => {
    const job = jobs.get(sender)
    if (job?.id === id) job.stop()
  })
}
