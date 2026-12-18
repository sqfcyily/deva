import type { StoredSession } from './chat-store'
import { isCompactionSummary } from './model-view'
import { activeTodoList, type TodoEntry } from './todos'

/** 旧摘要可能附着后来才写入的待办。按轮分叉时只取原文和旧格式仅存的开头摘要。 */
function prefix(source: StoredSession, end: number) {
  const messages = source.messages.slice(0, end)
  const keptBefore = [0]
  const retained = messages.filter((message, i) => {
    const keep = end === source.messages.length || i === 0 || !isCompactionSummary(message)
    keptBefore.push(keptBefore[i] + Number(keep))
    return keep
  })
  const notices = source.notices
    ?.filter((item) => item.after >= 0 && item.after <= end)
    .map((item) => ({ ...item, after: keptBefore[item.after] }))
  return { messages: retained, notices }
}

/** 只复制有历史依据的字段。成员、调度、运行态、回滚基线、缓存和拆分文件均留给来源。 */
export function createForkSnapshot(source: StoredSession, id: string, end: number, title: string): StoredSession {
  const { messages, notices } = prefix(source, end)
  const ids = new Set<string>()
  const forkedCards: string[] = []
  const entries = new Map(source.todos?.map((entry) => [entry.id, entry]))
  const todos: TodoEntry[] = []
  let cancelled: string[] = []
  for (const message of messages) {
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type !== 'tool_use') continue
      ids.add(part.id)
      if (part.name === 'propose_agent' || part.name === 'create_task') forkedCards.push(part.id)
      if (part.name !== 'todo_write') continue
      const entry = entries.get(part.id)
      if (entry) {
        todos.push(entry)
        cancelled = cancelled.filter((list) => list !== entry.listId)
      } else if ((part.input as { cancel?: boolean } | null)?.cancel === true) {
        const active = activeTodoList(todos, cancelled)
        if (active) cancelled.push(active.id)
      }
    }
  }
  // 手动取消没有历史时间锚点，不能把整体会话的取消状态倒灌给早期轮次。
  if (end === source.messages.length) cancelled = source.todoCancelled ?? []

  function retained<T>(record?: Record<string, T>): Record<string, T> | undefined {
    if (!record) return undefined
    return Object.fromEntries(Object.entries(record).filter(([key]) => ids.has(key)))
  }

  const background = retained(source.background)
  if (background) {
    for (const key of Object.keys(background)) if (background[key] === 'running') delete background[key]
  }
  const autotasks = retained(source.autotasks)
  if (autotasks) {
    // 结果只作回执，不提供跳转到原任务的操作。
    for (const key of Object.keys(autotasks)) autotasks[key] = { status: autotasks[key].status }
  }
  const now = Date.now()
  return structuredClone({
    id, title, createdAt: now, updatedAt: now, branchParentId: source.id,
    personaId: source.personaId, focusRoot: source.focusRoot, model: source.model, effort: source.effort,
    messages, notices, background, autotasks,
    forkedCards: forkedCards.length ? forkedCards : undefined,
    proposals: retained(source.proposals),
    asks: retained(source.asks),
    plans: retained(source.plans),
    summaries: retained(source.summaries),
    delivered: retained(source.delivered),
    durations: retained(source.durations),
    todos: todos.length ? todos : undefined,
    todoCancelled: cancelled.length ? cancelled : undefined
  })
}
