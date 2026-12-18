import { randomInt } from 'node:crypto'
import {
  onAppNotice,
  onChatEvent,
  publishSessionsChanged,
  type AppNotice,
  type ChatEventPayload
} from '../chat-bus'
import { getChatRuntime, type ChatStreamEvent } from '../chat'
import { ensureSession, getSession, listSessions, save as saveSession } from '../chat-store'
import {
  DEFAULT_PERSONA_ID,
  getPersona,
  listPersonas,
  resolvePersonaId,
  upsertPersona,
  type PersonaRecord
} from '../personas'
import { personaWorkspace } from '../role-home'
import { resolveDefaultEffort, resolveDefaultModel, resolveModelRefOrNull } from '../model-resolve'
import { previewSchedule } from '../tasks'
import type { TaskCreateInput } from '../tasks-types'
import { paginate } from './paginate'
import { chatStyle, deliverReply, followTurn, hideTyping, resumeTyping, type ChatReplyPost } from './chat-reply'
import { seededShape } from '../../../shared/avatar-shape'
import { getChannelConfig, updateChannelConfig } from './store'
import type {
  ActionResult,
  AdapterHost,
  ChannelId,
  ChannelState,
  ChatAddress,
  InboundAction,
  InboundMessage,
  MessageHandle,
  NoticeView,
  PromptView,
  RemoteAdapter,
  RemoteUser,
  TurnBlock,
  TurnPage,
  TurnStatus
} from './types'

/**
 * 远程通道中枢（平台无关）：会话总线 ⇄ 各 IM 适配器。
 *
 *  出站：订阅 chat-bus，把每一轮的流事件聚合成「回合视图」（正文 / 状态；工具只化作「正在…」提示），按平台限频
 *        节流、超长分页，推给**绑定了该对话**的 IM 私聊；问答 / 计划审阅 / 挂载请求另发交互卡。
 *        回复方式为「仅最终结果」的机器人不发回合卡片，改为聊天式回复（见 chat-reply.ts）。
 *        没有任何私聊跟随的对话若停下来等决定，交互卡推到已配对用户的私聊（人走开了也能拍板）。
 *  入站：鉴权（只认已配对用户）→ 指令（/new /list /stop …）或普通消息 → chatRuntime.send；
 *        卡片按钮 / 表单 → chatRuntime.answerAsk / decidePlan / answerMount。
 *
 *  手机端发起的回合与桌面端走同一入口（chatRuntime 即桌面 IPC 处理器背后的那组函数），落盘、检查点、
 *  安全闸门完全一致；桌面端把它当作「后台回合」，结束时从磁盘重载。
 */

// ───────── 通道注册 ─────────

interface Channel {
  adapter: RemoteAdapter
  state: ChannelState
  error?: string
}

const channels = new Map<ChannelId, Channel>()
const stateListeners = new Set<() => void>()

function notifyState(): void {
  for (const l of stateListeners) l()
}

/** 通道状态 / 配对用户变化时回调（index.ts 据此推给设置页）。 */
export function onHubChange(l: () => void): () => void {
  stateListeners.add(l)
  return () => stateListeners.delete(l)
}

export function channelState(id: ChannelId): { state: ChannelState; error?: string } {
  const c = channels.get(id)
  return c ? { state: c.state, error: c.error } : { state: 'off' }
}

export async function startChannel(adapter: RemoteAdapter): Promise<void> {
  await stopChannel(adapter.id)
  const ch: Channel = { adapter, state: 'connecting' }
  channels.set(adapter.id, ch)
  notifyState()
  const host: AdapterHost = {
    onMessage: (msg) => {
      // 平台回调要尽快返回（飞书长连接 3s 内要 ack），实际处理一律异步。
      void handleMessage(msg).catch((e) => console.warn('[remote] 处理消息失败：', errText(e)))
    },
    onAction: (a) => handleAction(a),
    onState: (state, error) => {
      if (channels.get(adapter.id) !== ch) return
      ch.state = state
      ch.error = error
      notifyState()
      if (state === 'connected') void greetPending(adapter)
    }
  }
  try {
    await adapter.start(host)
  } catch (e) {
    if (channels.get(adapter.id) === ch) {
      ch.state = 'error'
      ch.error = errText(e)
      notifyState()
    }
  }
}

/**
 * 扫码创建的机器人只知道扫码人的用户 id、还没有私聊：连上后主动打个招呼，
 * 顺带拿到私聊 chatId（通知要推到那里）。失败不要紧——用户先发消息时同样会补上。
 */
async function greetPending(adapter: RemoteAdapter): Promise<void> {
  for (const u of getChannelConfig(adapter.id).users) {
    if (u.chatId) continue
    try {
      const chatId = await adapter.openDirect(u.id, {
        tone: 'success',
        title: '已连接到 Deva',
        text: `你好！我已经连上你电脑上的 Deva，现在可以直接给我发消息了。\n\n${HELP}`
      })
      if (chatId) setUserChat(adapter.id, u.id, chatId)
    } catch (e) {
      console.warn('[remote] 主动发起私聊失败：', errText(e))
    }
  }
}

function setUserChat(id: ChannelId, userId: string, chatId: string): void {
  updateChannelConfig(id, (c) => ({
    ...c,
    users: c.users.map((u) => (u.id === userId ? { ...u, chatId } : u))
  }))
}

export async function stopChannel(id: ChannelId): Promise<void> {
  const ch = channels.get(id)
  if (!ch) return
  channels.delete(id)
  pairing.delete(id)
  notifyState()
  try {
    await ch.adapter.stop()
  } catch (e) {
    console.warn('[remote] 停止通道失败：', errText(e))
  }
}

export async function stopAllChannels(): Promise<void> {
  await Promise.all([...channels.keys()].map((id) => stopChannel(id)))
}

function liveAdapter(id: ChannelId): RemoteAdapter | null {
  const ch = channels.get(id)
  return ch && ch.state === 'connected' ? ch.adapter : null
}

// ───────── 配对 ─────────

const PAIR_TTL_MS = 10 * 60_000
const PAIR_MAX_FAILURES = 5
const pairing = new Map<ChannelId, { code: string; expiresAt: number; failures: number }>()

/** 生成一个新的 6 位邀请码（10 分钟有效，输错 5 次作废；新码生成即顶替旧码）。只在机器人面板显示。 */
export function issuePairCode(id: ChannelId): { code: string; expiresAt: number } {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
  const expiresAt = Date.now() + PAIR_TTL_MS
  pairing.set(id, { code, expiresAt, failures: 0 })
  return { code, expiresAt }
}

/** 取消邀请：当前邀请码立即作废。 */
export function cancelPairCode(id: ChannelId): void {
  pairing.delete(id)
}

export function removePairedUser(id: ChannelId, userId: string): void {
  updateChannelConfig(id, (c) => {
    const gone = c.users.find((u) => u.id === userId)
    const bindings = { ...c.bindings }
    if (gone) delete bindings[gone.chatId]
    return { ...c, users: c.users.filter((u) => u.id !== userId), bindings }
  })
  notifyState()
}

function isAuthorized(id: ChannelId, userId: string): boolean {
  return getChannelConfig(id).users.some((u) => u.id === userId)
}

/**
 * 用配对码把一个平台用户加入白名单（chatId = 与其私聊的会话 id）。IM 上由 /pair 指令触发（tryPair），
 * 手机网页端在扫码页里直接调用。失败给出可直接展示给用户的原因。
 */
export function redeemPairCode(
  id: ChannelId,
  user: RemoteUser,
  chatId: string,
  code: string
): { ok: true } | { ok: false; message: string } {
  const p = pairing.get(id)
  if (!p || p.expiresAt < Date.now()) {
    pairing.delete(id)
    return { ok: false, message: '配对码已过期或尚未生成。请在电脑端 Deva 的「手机」面板里生成新的配对码。' }
  }
  if (code !== p.code) {
    p.failures++
    if (p.failures >= PAIR_MAX_FAILURES) pairing.delete(id)
    return {
      ok: false,
      message:
        p.failures >= PAIR_MAX_FAILURES ? '配对码错误次数过多，已作废。请在电脑端重新生成。' : '配对码不正确，请核对后重发。'
    }
  }
  pairing.delete(id)
  updateChannelConfig(id, (c) => ({
    ...c,
    users: [...c.users.filter((u) => u.id !== user.id), { id: user.id, name: user.name, chatId, pairedAt: Date.now() }]
  }))
  notifyState()
  return { ok: true }
}

async function tryPair(msg: InboundMessage, code: string): Promise<void> {
  const r = redeemPairCode(msg.chat.channel, msg.user, msg.chat.chatId, code)
  if (!r.ok) return notice(msg.chat, { tone: r.message.includes('不正确') ? 'error' : 'warning', text: r.message })
  await notice(msg.chat, { tone: 'success', title: '配对成功', text: `现在可以直接给我发消息了。\n\n${HELP}` })
}

// ───────── 绑定 ─────────

function chatKey(c: ChatAddress): string {
  return `${c.channel}:${c.chatId}`
}

function boundSession(chat: ChatAddress): string | null {
  const sid = getChannelConfig(chat.channel).bindings[chat.chatId]
  // 绑着的对话后来被移出了回复范围：当作没绑定（下条消息另起一个范围内的对话）。
  return sid && getSession(sid) && inScope(chat.channel, sid) ? sid : null
}

function bind(chat: ChatAddress, sessionId: string): void {
  updateChannelConfig(chat.channel, (c) => ({
    ...c,
    bindings: { ...c.bindings, [chat.chatId]: sessionId }
  }))
}

/** 当前跟随某对话的全部 IM 私聊（只算已连接、且回复范围包含该对话的通道）。 */
function watchersOf(sessionId: string): ChatAddress[] {
  const out: ChatAddress[] = []
  for (const id of channels.keys()) {
    if (!liveAdapter(id) || !inScope(id, sessionId)) continue
    for (const [chatId, sid] of Object.entries(getChannelConfig(id).bindings))
      if (sid === sessionId) out.push({ channel: id, chatId })
  }
  return out
}

/** 已配对用户的私聊（通知 / 无人跟随时的交互卡推到这里）；给了对话则只取回复范围包含它的通道。 */
function homeChats(sessionId?: string): ChatAddress[] {
  const out: ChatAddress[] = []
  const seen = new Set<string>()
  for (const id of channels.keys()) {
    if (!liveAdapter(id) || (sessionId && !inScope(id, sessionId))) continue
    for (const u of getChannelConfig(id).users) {
      if (!u.chatId) continue
      const c = { channel: id, chatId: u.chatId }
      if (seen.has(chatKey(c))) continue
      seen.add(chatKey(c))
      out.push(c)
    }
  }
  return out
}

// ───────── 回复范围 ─────────

/** 对话是否落在机器人的回复范围内（见 store.ts ReplyScope）；没绑定角色、或角色已不存在的对话算默认角色。 */
export function allows(channel: ChannelId, s: { id: string; personaId?: string }): boolean {
  const { scope } = getChannelConfig(channel)
  if (scope.mode === 'personas') return scope.personas.includes(resolvePersonaId(s.personaId))
  if (scope.mode === 'sessions') return scope.sessions.includes(s.id)
  return true
}

/** 同 allows，按 id 查对话。「全部」不看对话在不在（任务首跑前就失败时，对话还没建出来，通知照样要推）。 */
export function inScope(channel: ChannelId, sessionId: string): boolean {
  if (getChannelConfig(channel).scope.mode === 'all') return true
  const s = getSession(sessionId)
  return !!s && allows(channel, s)
}

/** 本机器人能用的已启用角色（回复范围限定了角色时只含选中的）。 */
export function allowedPersonas(channel: ChannelId): PersonaRecord[] {
  const { scope } = getChannelConfig(channel)
  const all = listPersonas().filter((p) => p.enabled)
  return scope.mode === 'personas' ? all.filter((p) => scope.personas.includes(p.id)) : all
}

/** 回复范围限定了角色、却没有一个可用（选中的都删了 / 停用了）：新建不了对话。 */
const NO_PERSONA = '回复范围内没有可用的角色，请在电脑端「手机」面板里调整回复范围。'

function sessionTitle(sessionId: string): string {
  return getSession(sessionId)?.title || '新对话'
}

function personaName(sessionId: string): string {
  const pid = getSession(sessionId)?.personaId
  return (pid && getPersona(resolvePersonaId(pid))?.name) || 'Deva'
}

// ───────── 出站：回合视图 ─────────

/**
 * 一轮在某个私聊里的投递状态。流式卡片：每页一条平台消息，逐页记句柄与上次渲染签名（未变不重发）；
 * 聊天式回复的几项见 ChatReplyPost。
 */
interface Post extends ChatReplyPost {
  handles: (MessageHandle | undefined)[]
  rendered: string[]
  timer?: ReturnType<typeof setTimeout>
  lastFlush: number
}

interface TurnTrack {
  turnId: string
  sessionId: string
  startedAt: number
  blocks: TurnBlock[]
  status: TurnStatus
  statusText?: string
  /** 最近一次工具调用时的块数：之后的正文另起一段；stream_reset 只丢这之后的残缺正文。 */
  mark: number
  /** 远程发起的回合：立刻出一张「进行中」卡，让发消息的人知道已收到。桌面发起的有内容才发。 */
  eager: boolean
  posts: Map<string, Post>
  finished: boolean
}

const turns = new Map<string, TurnTrack>()
/** 对话 → 正在跑的回合（/stop 用）。 */
const sessionTurn = new Map<string, string>()

/** 某对话正在跑的回合 id（手机网页端停止回复用）。 */
export function runningTurnOf(sessionId: string): string | undefined {
  return sessionTurn.get(sessionId)
}

/** 某对话是否停在交互卡上（提问 / 计划 / 挂载）等你决定。 */
export function sessionWaiting(sessionId: string): boolean {
  for (const p of prompts.values()) if (p.sessionId === sessionId && p.view.state === 'open' && !isCard(p.view)) return true
  return false
}

function ensureTrack(turnId: string, sessionId: string, eager: boolean): TurnTrack {
  let t = turns.get(turnId)
  if (!t) {
    t = {
      turnId,
      sessionId,
      startedAt: Date.now(),
      blocks: [],
      status: 'running',
      mark: 0,
      eager,
      posts: new Map(),
      finished: false
    }
    turns.set(turnId, t)
    sessionTurn.set(sessionId, turnId)
    for (const chat of watchersOf(sessionId)) addPost(t, chat)
  }
  if (eager && !t.eager) t.eager = true
  return t
}

function addPost(t: TurnTrack, chat: ChatAddress): Post {
  const k = chatKey(chat)
  let post = t.posts.get(k)
  if (!post) {
    post = {
      chat,
      handles: [],
      rendered: [],
      lastFlush: 0,
      chain: Promise.resolve(),
      anchors: [],
      typing: false,
      asked: false,
      replied: false
    }
    t.posts.set(k, post)
  }
  return post
}

/** 手机端在进行中的回合里说了话（插入 / 作答 / 停止）：聊天式回复的私聊记为参与者，挂上「正在输入」。 */
function joinTurn(chat: ChatAddress, sessionId: string, anchor?: MessageHandle, typing = true): void {
  const turnId = sessionTurn.get(sessionId)
  const t = turnId ? turns.get(turnId) : undefined
  const adapter = liveAdapter(chat.channel)
  if (!t || t.finished || !adapter || !chatStyle(chat.channel)) return
  const post = addPost(t, chat)
  if (typing) followTurn(adapter, post, anchor)
  else post.asked = true
}

/** 聊天式回复的私聊：停下来等你决定时收起「正在输入」，作答后再挂上。 */
function setTurnTyping(t: TurnTrack, on: boolean): void {
  for (const post of t.posts.values()) {
    const adapter = liveAdapter(post.chat.channel)
    if (!adapter || !chatStyle(post.chat.channel)) continue
    if (on) resumeTyping(adapter, post)
    else hideTyping(adapter, post)
  }
}

/** 工具调用在 IM 上只化作一句「正在…」状态提示（不展示参数与结果）。 */
export const TOOL_HINTS: Record<string, string> = {
  read_file: '正在读取文件',
  list_dir: '正在查看目录',
  glob: '正在查找文件',
  grep: '正在搜索',
  web_fetch: '正在读取网页',
  write_file: '正在写入文件',
  edit_file: '正在编辑文件',
  run_command: '正在运行命令',
  create_skill: '正在创建技能',
  memory_read: '正在读取记忆',
  memory_write: '正在写入记忆',
  memory_delete: '正在删除记忆',
  create_mcp: '正在配置 MCP',
  todo_write: '正在更新待办清单',
  present_files: '正在交付文件',
  tool_search: '正在查看工具用法',
  run_subagent: '正在交给子助手处理',
  send_to_subagent: '正在交给子助手处理'
}

export const RETRY_TEXT: Record<string, string> = {
  truncated: '回复被截断，正在续写',
  empty: '上一步没有输出，正在追问',
  context: '上下文超限，压缩后重试',
  output_limit: '输出预算超限，降档重试',
  effort: '模型不支持所选思考等级，按默认重试',
  repetition: '回复陷入重复，正在重试',
  output_fit: '输出预留超出上下文窗口，已调小输出上限重发'
}

/** 把一个流事件并入回合视图。返回是否有可见变化。 */
function reduce(t: TurnTrack, ev: ChatStreamEvent): boolean {
  const b = t.blocks
  const last = b[b.length - 1]
  const content = (): void => {
    if (t.status === 'retrying' || t.status === 'waiting') t.status = 'running'
    t.statusText = undefined
  }
  switch (ev.type) {
    case 'text_delta':
      content()
      // 工具调用前后的正文分段显示（工具本身不展示，中间留个段落间隔）。
      if (last?.kind === 'text' && b.length > t.mark) last.text += ev.text
      else b.push({ kind: 'text', text: ev.text })
      return true
    case 'thinking_delta':
      // 思考不单独提示（状态行的「进行中」已足够）；只把上一步留下的「正在…」工具提示收回。
      if (t.status !== 'running' || !t.statusText) return false
      t.statusText = undefined
      return true
    case 'tool_call': {
      // 子助手内部的步骤不单独提示，状态行停在「正在交给子助手处理」。
      if (ev.depth && ev.depth > 0) return false
      if (ev.name === 'propose_agent') {
        content()
        b.push({ kind: 'notice', text: '提议了一个新角色，请在下方名片上确认。' })
      } else if (ev.name === 'create_task') {
        content()
        b.push({ kind: 'notice', text: '提议了一个定时任务，请在下方名片上核对并创建。' })
      } else {
        if (t.status === 'retrying' || t.status === 'waiting') t.status = 'running'
        const hint = `${TOOL_HINTS[ev.name] ?? '正在调用工具'}…`
        if (t.mark === b.length && t.statusText === hint) return false
        t.statusText = hint
      }
      t.mark = b.length
      return true
    }
    case 'stream_reset': {
      // 与渲染层 dropStepPartial 同理：丢掉最近一次工具调用之后的残缺正文，主进程会重跑该步。
      let i = b.length - 1
      while (i >= t.mark && b[i].kind === 'text') i--
      b.splice(i + 1)
      return true
    }
    case 'reconnecting':
      t.status = 'retrying'
      t.statusText = `连接中断，正在重连（${ev.attempt}/${ev.max}）`
      return true
    case 'auto_retry':
      t.status = 'retrying'
      t.statusText = `${RETRY_TEXT[ev.reason] ?? '正在重试'}（${ev.attempt}/${ev.max}）`
      return true
    case 'error':
      b.push({ kind: 'error', text: ev.message })
      return true
    case 'todo_done': {
      // 清单进度不逐条推（桌面靠胶囊看）；全部完成时留一句，对应桌面对话流里那张「已完成清单」卡。
      content()
      const name = ev.title ? `「${ev.title}」` : ''
      b.push({ kind: 'notice', text: `已完成待办清单${name}（${ev.items.length} 项）。` })
      return true
    }
    case 'compacted':
      if (ev.status !== 'compacted') return false
      b.push({ kind: 'notice', text: '较早的对话已压缩为摘要。' })
      return true
    default:
      return false
  }
}

function hasVisible(t: TurnTrack): boolean {
  return t.blocks.length > 0
}

function scheduleFlush(t: TurnTrack, immediate = false): void {
  if (!t.eager && !hasVisible(t)) return
  for (const post of t.posts.values()) {
    const adapter = liveAdapter(post.chat.channel)
    if (!adapter) continue
    // 「仅最终结果」：不发回合卡片，回合结束时发聊天式回复（见 finishTurn）。
    if (chatStyle(post.chat.channel)) continue
    if (post.timer) {
      if (!immediate) continue
      clearTimeout(post.timer)
      post.timer = undefined
    }
    const wait = immediate ? 0 : Math.max(0, post.lastFlush + adapter.minUpdateMs - Date.now())
    post.timer = setTimeout(() => {
      post.timer = undefined
      flushPost(t, post, adapter)
    }, wait)
  }
}

function flushPost(t: TurnTrack, post: Post, adapter: RemoteAdapter): void {
  post.lastFlush = Date.now()
  post.chain = post.chain
    .then(async () => {
      const pages = paginate(t.blocks, adapter.pageChars)
      for (let i = 0; i < pages.length; i++) {
        const last = i === pages.length - 1
        const page: TurnPage = {
          turnId: t.turnId,
          sessionTitle: sessionTitle(t.sessionId),
          personaName: personaName(t.sessionId),
          index: i,
          last,
          blocks: pages[i],
          status: last ? t.status : 'done',
          statusText: last ? t.statusText : undefined,
          elapsedSec: Math.round((Date.now() - t.startedAt) / 1000)
        }
        // 签名不含耗时：仅内容 / 状态变化才重发（耗时只在终态显示，随终态那次一起更新）。
        const sig = JSON.stringify({ ...page, elapsedSec: 0 })
        if (post.rendered[i] === sig) continue
        const h = await adapter.renderTurn(post.chat, page, post.handles[i])
        if (h) post.handles[i] = h
        post.rendered[i] = sig
      }
    })
    .catch((e) => console.warn('[remote] 推送回合失败：', errText(e)))
}

function finishTurn(t: TurnTrack, stopReason: string): void {
  t.finished = true
  t.status =
    stopReason === 'aborted'
      ? 'aborted'
      : stopReason === 'error' || stopReason === 'degenerate'
        ? 'error'
        : 'done'
  t.statusText =
    stopReason === 'max_tokens'
      ? '回复达到长度上限被截断'
      : stopReason === 'refusal'
        ? '模型拒绝回答或被内容策略拦截'
        : stopReason === 'step_limit'
          ? '达到单次运行的步数上限，任务可能未完成'
          : stopReason === 'repeated'
            ? '相同的工具调用连续多次没有进展，已停止'
            : stopReason === 'degenerate'
              ? '模型输出陷入逐字重复，重试后仍如此，已停止'
              : undefined
  if (t.status === 'done' && !hasVisible(t) && t.eager) t.blocks.push({ kind: 'notice', text: '本轮没有产生回复。' })
  if (sessionTurn.get(t.sessionId) === t.turnId) sessionTurn.delete(t.sessionId)
  // 回合结束仍未决的交互卡：主进程已按取消解开，卡片收成「已结束」。
  // 名片（定时任务 / 角色）不随回合结束：回合早已收尾，名片仍待用户决议。
  for (const [key, p] of prompts)
    if (p.turnId === t.turnId && !isCard(p.view)) {
      cancelPrompt(p.view)
      renderPrompt(p)
      prompts.delete(key)
    }
  for (const post of t.posts.values()) {
    const adapter = liveAdapter(post.chat.channel)
    if (!adapter) continue
    // 回合中途改了回复方式的：「正在输入」照样收起。
    if (chatStyle(post.chat.channel)) deliverReply(adapter, post, t)
    else hideTyping(adapter, post)
  }
  scheduleFlush(t, true)
  // 终态那次投递还在排队（posts 的 chain / timer 持有 t），稍后再释放跟踪表项即可。
  setTimeout(() => turns.delete(t.turnId), 60_000)
}

// ───────── 出站：交互卡 ─────────

interface PromptPost {
  chat: ChatAddress
  handle?: MessageHandle
  chain: Promise<void>
}

interface PromptTrack {
  view: PromptView
  turnId: string
  sessionId: string
  posts: PromptPost[]
}

const prompts = new Map<string, PromptTrack>()

/** 名片类（定时任务 / 角色）：不阻塞对话、不随回合结束作废。其余是暂停回合等答复的交互卡。 */
function isCard(v: PromptView): v is Extract<PromptView, { kind: 'autotask' | 'agent' }> {
  return v.kind === 'autotask' || v.kind === 'agent'
}

/** 从会话历史里取某次工具调用的原始参数（名片草稿）。 */
function toolInput(sessionId: string, toolUseId: string): Record<string, unknown> | null {
  const session = getSession(sessionId)
  if (session?.forkedCards?.includes(toolUseId)) return null
  for (const m of session?.messages ?? []) {
    if (typeof m.content === 'string') continue
    for (const p of m.content)
      if (p.type === 'tool_use' && p.id === toolUseId)
        return p.input && typeof p.input === 'object' ? (p.input as Record<string, unknown>) : {}
  }
  return null
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** create_task 草稿 → 建任务入参（与桌面名片默认值一致：身份 / 模型取本对话绑定，时区缺省取本机）。 */
function autotaskInput(sessionId: string, raw: Record<string, unknown>): TaskCreateInput {
  const sched = (raw.schedule && typeof raw.schedule === 'object' ? raw.schedule : {}) as Record<string, unknown>
  const s = getSession(sessionId)
  return {
    title: str(raw.title),
    prompt: str(raw.prompt),
    schedule: {
      kind: sched.kind === 'once' ? 'once' : 'recurring',
      at: str(sched.at) || undefined,
      cron: str(sched.cron) || undefined,
      tz: str(sched.tz) || Intl.DateTimeFormat().resolvedOptions().timeZone
    },
    auth: { personaId: s?.personaId ?? null, modelRef: s?.model || null }
  }
}

function autotaskView(sessionId: string, toolUseId: string, raw: Record<string, unknown>): PromptView {
  const input = autotaskInput(sessionId, raw)
  const pv = previewSchedule(input.schedule, 'zh-CN')
  const prior = getSession(sessionId)?.autotasks?.[toolUseId]
  const ref = input.auth.modelRef ?? ''
  return {
    kind: 'autotask',
    key: toolUseId,
    sessionId,
    sessionTitle: sessionTitle(sessionId),
    title: input.title || '定时任务',
    prompt: input.prompt,
    schedule: pv.ok ? pv.description : null,
    nextRunAt: pv.ok ? pv.nextRunAt : null,
    personaName: personaName(sessionId),
    modelName: ref ? ref.slice(ref.indexOf(':') + 1) : '跟随默认',
    state: prior?.status ?? 'open',
    error: pv.ok ? undefined : TASK_ERRORS[pv.error] ?? pv.error
  }
}

function agentView(sessionId: string, toolUseId: string, raw: Record<string, unknown>): PromptView {
  return {
    kind: 'agent',
    key: toolUseId,
    sessionId,
    sessionTitle: sessionTitle(sessionId),
    name: str(raw.name) || '新角色',
    desc: str(raw.description),
    prompt: str(raw.prompt),
    state: getSession(sessionId)?.proposals?.[toolUseId] ?? 'open'
  }
}

const TASK_ERRORS: Record<string, string> = {
  'invalid-input': '任务内容不完整',
  'invalid-tz': '时区无效',
  'invalid-cron': '周期日程无效',
  'invalid-once': '执行时间无效或已过去',
  expired: '执行时间已过去',
  'no-session': '对话已不存在',
  'no-input': '任务内容不完整'
}

function openPrompt(turnId: string, sessionId: string, view: PromptView): void {
  const watchers = watchersOf(sessionId)
  const chats = watchers.length ? watchers : homeChats(sessionId)
  const p: PromptTrack = {
    view,
    turnId,
    sessionId,
    posts: chats.map((chat) => ({ chat, chain: Promise.resolve() }))
  }
  prompts.set(view.key, p)
  renderPrompt(p)
}

function renderPrompt(p: PromptTrack): void {
  const view = { ...p.view } as PromptView
  for (const post of p.posts) {
    const adapter = liveAdapter(post.chat.channel)
    if (!adapter) continue
    post.chain = post.chain
      .then(async () => {
        const h = await adapter.renderPrompt(post.chat, view, post.handle)
        if (h) post.handle = h
      })
      .catch((e) => console.warn('[remote] 推送交互卡失败：', errText(e)))
  }
}

function cancelPrompt(v: PromptView): void {
  if (v.state === 'open') v.state = 'cancelled'
}

/** 名片在某一端（桌面 / 手机）被决议：同步收起各处的同一张名片。 */
function applyCardResolution(
  sessionId: string,
  ev: Extract<ChatStreamEvent, { type: 'card_resolved' }>
): void {
  const p = prompts.get(ev.toolUseId)
  if (!p || p.sessionId !== sessionId) return
  const v = p.view
  if (v.kind === 'autotask' && (ev.status === 'created' || ev.status === 'dismissed')) {
    v.state = ev.status
    v.error = undefined
  } else if (v.kind === 'agent' && (ev.status === 'accepted' || ev.status === 'rejected')) v.state = ev.status
  else return
  renderPrompt(p)
  prompts.delete(ev.toolUseId)
}

function applyResolution(ev: Extract<ChatStreamEvent, { type: 'interaction_resolved' }>): void {
  const p = prompts.get(ev.key)
  if (!p) return
  const v = p.view
  if (v.kind === 'ask') {
    v.state = ev.answers ? 'answered' : 'cancelled'
    v.answers = ev.answers ?? undefined
  } else if (v.kind === 'plan') {
    v.state = ev.decision ?? 'cancelled'
  } else if (v.kind === 'mount') {
    v.state = ev.path ? 'mounted' : 'skipped'
    v.root = ev.path ?? undefined
  } else return
  renderPrompt(p)
  prompts.delete(ev.key)
  const t = turns.get(p.turnId)
  if (t && t.status === 'waiting') {
    t.status = 'running'
    t.statusText = undefined
    scheduleFlush(t)
    setTurnTyping(t, true)
  }
}

// ───────── 总线订阅 ─────────

function onBusEvent({ turnId, sessionId, event }: ChatEventPayload): void {
  if (channels.size === 0) return
  if (event.type === 'interaction_resolved') return applyResolution(event)
  if (event.type === 'card_resolved') return applyCardResolution(sessionId, event)
  // 回合开始只为桌面窗口补用户气泡；手机端的回合视图在首个内容事件时建立。
  // 待办清单状态是会话级的胶囊数据（可能不属于任何回合），手机端不展示；「正在压缩」只驱动桌面的状态行。
  // 插入消息只在桌面的执行步骤与输入框上方显示：手机端插入时已回过一句「已插入」，送达与退回都不推。
  if (
    event.type === 'usage' ||
    event.type === 'turn_start' ||
    event.type === 'todos' ||
    event.type === 'compacting' ||
    event.type === 'insert' ||
    event.type === 'inserts' ||
    event.type === 'inserts_returned'
  )
    return
  // 后台子智能体的过程不属于任何回合（turnId 为空串），手机端不展示；它结束后的那一轮照常推送。
  if ((event.type === 'tool_call' || event.type === 'tool_result') && event.bg) return
  // 桌面手动 /compact 也走回合事件，但不是一轮对话：不推。
  if (event.type === 'compacted' && event.scope === 'manual') return

  if (event.type === 'done') {
    const t = turns.get(turnId)
    if (t) finishTurn(t, event.stopReason)
    return
  }

  const t = ensureTrack(turnId, sessionId, false)
  // 名片：模型提议定时任务 / 新角色 → 另发一张可在手机上决议的名片（回合照常继续）。
  if (
    event.type === 'tool_call' &&
    !event.depth &&
    (event.name === 'create_task' || event.name === 'propose_agent')
  ) {
    const raw = (event.args && typeof event.args === 'object' ? event.args : {}) as Record<string, unknown>
    openPrompt(
      turnId,
      sessionId,
      event.name === 'create_task' ? autotaskView(sessionId, event.id, raw) : agentView(sessionId, event.id, raw)
    )
  }
  if (event.type === 'ask_user' || event.type === 'plan_review' || event.type === 'mount_request') {
    t.status = 'waiting'
    t.statusText = '等待你的决定'
    const title = sessionTitle(sessionId)
    openPrompt(
      turnId,
      sessionId,
      event.type === 'ask_user'
        ? { kind: 'ask', key: event.key, sessionId, sessionTitle: title, questions: event.questions, state: 'open' }
        : event.type === 'plan_review'
          ? { kind: 'plan', key: event.key, sessionId, sessionTitle: title, plan: event.plan, state: 'open' }
          : {
              kind: 'mount',
              key: event.key,
              sessionId,
              sessionTitle: title,
              ...(event.question ? { question: event.question } : {}),
              state: 'open',
              ...(event.member ? { member: event.member } : {})
            }
    )
    scheduleFlush(t, true)
    setTurnTyping(t, false)
    return
  }
  if (reduce(t, event)) scheduleFlush(t)
}

/** 该对话最近一轮是否已作为正常回复推到了这个私聊（回合结束后跟踪表项还保留一分钟）。 */
function replied(sessionId: string, chat: ChatAddress): boolean {
  let last: TurnTrack | undefined
  for (const t of turns.values()) if (t.sessionId === sessionId) last = t
  const post = last?.posts.get(chatKey(chat))
  if (!last || !last.finished || !post) return false
  return chatStyle(chat.channel) ? post.replied : hasVisible(last)
}

function onNotice(n: AppNotice): void {
  if (channels.size === 0) return
  const sid = n.sessionId
  for (const chat of homeChats(sid)) {
    // 已在该对话里：那轮回复已按正常回复推到这里，摘要不再重复推；其余通知（如自动暂停）照发，只是不带「切换」按钮。
    const here = !!sid && boundSession(chat) === sid
    if (sid && here && n.echoesReply && replied(sid, chat)) continue
    void notice(chat, {
      title: n.title,
      text: n.body,
      sessionId: sid,
      buttons: sid && !here ? [{ label: '切换到此对话', value: { k: 'use', sid } }] : undefined
    })
  }
}

let wired = false
/** 挂上总线订阅（幂等）。 */
export function initHub(): void {
  if (wired) return
  wired = true
  onChatEvent(onBusEvent)
  onAppNotice(onNotice)
}

// ───────── 入站：消息与指令 ─────────

const HELP = [
  '直接发消息 = 在当前对话里继续聊（没有对话会自动新建）。',
  '',
  '/new [角色名] — 新建对话（不带角色名时点选角色）',
  '/list — 最近的对话（点一下即可切换）',
  '/stop — 停止正在进行的回复',
  '/status — 当前对话信息',
  '/help — 显示本帮助'
].join('\n')

/** /list 最多列出的对话数（每个一枚按钮；再多手机上要翻很久，按最近活跃截取）。 */
const LIST_MAX = 20

/**
 * 指令消息用完即删：一条指令（用户发的那条 + 机器人的回执）记成一条「痕迹」。
 * 在回执上点了按钮（如 /list 里选中对话），或者没用它、又发了新消息，整条痕迹一起删掉，聊天里只留对话本身。
 * 每个私聊同时只有一条痕迹；平台不允许删的（飞书里用户发的消息）不记。
 */
interface Trail {
  chat: ChatAddress
  handles: MessageHandle[]
  /** 已清理：之后才发出去的回执也立刻删掉。 */
  closed: boolean
}

const trails = new Map<string, Trail>()

function clearTrail(chat: ChatAddress): void {
  const k = chatKey(chat)
  const trail = trails.get(k)
  if (!trail) return
  trails.delete(k)
  trail.closed = true
  for (const h of trail.handles.splice(0)) void dropMessage(chat, h)
}

async function dropMessage(chat: ChatAddress, handle: MessageHandle): Promise<void> {
  try {
    await liveAdapter(chat.channel)?.deleteMessage(chat, handle)
  } catch (e) {
    // 超出平台的删除时限等：留着也无妨。
    console.warn('[remote] 删除指令消息失败：', errText(e))
  }
}

async function notice(chat: ChatAddress, view: NoticeView, trail?: Trail): Promise<void> {
  const adapter = liveAdapter(chat.channel)
  if (!adapter) return
  try {
    const h = await adapter.sendNotice(chat, view)
    if (!h || !trail) return
    if (trail.closed) void dropMessage(chat, h)
    else trail.handles.push(h)
  } catch (e) {
    console.warn('[remote] 发送通知失败：', errText(e))
  }
}

async function handleMessage(msg: InboundMessage): Promise<void> {
  const text = msg.text.trim()
  if (!isAuthorized(msg.chat.channel, msg.user.id)) {
    const m = /^\/pair\s+(\d{6})$/.exec(text)
    if (m) return tryPair(msg, m[1])
    return notice(msg.chat, {
      tone: 'warning',
      title: '尚未配对',
      text: '请让机器人的主人在电脑端 Deva 的「手机」面板里生成邀请码，然后在这里发送：\n/pair 邀请码'
    })
  }
  // 扫码创建时还不知道私聊 chatId（主动打招呼也可能失败）：用户第一次发消息时补上。
  const me = getChannelConfig(msg.chat.channel).users.find((u) => u.id === msg.user.id)
  if (me && !me.chatId) setUserChat(msg.chat.channel, msg.user.id, msg.chat.chatId)
  // 新消息到来：上一条指令没用上（如 /list 没点），连同回执一起删掉。
  clearTrail(msg.chat)
  if (msg.kind === 'unsupported' || !text)
    return notice(msg.chat, { tone: 'warning', text: '暂时只支持文字消息。' })

  const cmd = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(text)
  if (cmd) {
    const trail: Trail = { chat: msg.chat, handles: msg.messageId ? [msg.messageId] : [], closed: false }
    trails.set(chatKey(msg.chat), trail)
    if (await runCommand(msg.chat, cmd[1].toLowerCase(), (cmd[2] ?? '').trim(), trail)) return
    // 不是指令（/技能名 …）：这条是要发给对话的正常消息，不能删。
    if (trails.get(chatKey(msg.chat)) === trail) trails.delete(chatKey(msg.chat))
    trail.closed = true
  }
  // 其余斜杠开头的（/技能名 …）原样交给对话，与桌面输入框行为一致。
  await sendToSession(msg.chat, text, msg.ref)
}

async function runCommand(chat: ChatAddress, name: string, arg: string, trail: Trail): Promise<boolean> {
  const say = (view: NoticeView): Promise<void> => notice(chat, view, trail)
  switch (name) {
    case 'help':
    case 'start':
      await say({ title: 'Deva 使用说明', text: HELP })
      return true
    case 'pair':
      await say({ text: '你已经配对过了。' })
      return true
    case 'new': {
      // 不带角色名、可选角色不止一个：出角色卡让用户点选（点了才建对话）。
      const choices = arg ? [] : allowedPersonas(chat.channel)
      if (choices.length > 1) {
        const def = pickPersona(chat.channel, '')?.id
        await say({
          title: '新建对话',
          text: '选择这个对话的角色：',
          buttonLayout: 'column',
          buttons: choices.map((p) => ({
            label: `${p.name}${p.description ? ` · ${truncate(p.description, 60)}` : ''}`,
            value: { k: 'new', pid: p.id },
            primary: p.id === def
          }))
        })
        return true
      }
      const persona = pickPersona(chat.channel, arg)
      if (arg && !persona) {
        const names = allowedPersonas(chat.channel).map((p) => p.name)
        await say({
          tone: 'warning',
          text: `没有找到角色「${arg}」。可用角色：${names.join('、') || '（无）'}`
        })
        return true
      }
      if (!persona && getChannelConfig(chat.channel).scope.mode === 'personas') {
        await say({ tone: 'warning', text: NO_PERSONA })
        return true
      }
      createSession(chat, persona?.id)
      await say(newSessionNotice(persona?.name))
      return true
    }
    case 'list': {
      // 同桌面左侧列表：已归档的对话、成员会话（只从主对话的成员头像打开）不列出。
      const all = listSessions()
        .filter((s) => !s.archived && !s.parentId && allows(chat.channel, s))
        .sort((a, b) => b.updatedAt - a.updatedAt)
      const list = all.slice(0, LIST_MAX)
      if (!list.length) {
        const scoped = getChannelConfig(chat.channel).scope.mode !== 'all'
        await say({ text: `${scoped ? '回复范围内' : ''}还没有任何对话，直接发消息即可新建。` })
        return true
      }
      const cur = boundSession(chat)
      const more = all.length > list.length ? `，下面是最近的 ${list.length} 个` : ''
      await say({
        title: '对话列表',
        text: `共 ${all.length} 个对话${more}。点一下即可切换。`,
        buttonLayout: 'column',
        buttons: list.map((s, i) => {
          const p = (s.personaId && getPersona(resolvePersonaId(s.personaId))?.name) || 'Deva'
          return {
            // 截断交给客户端按屏宽处理（单行省略），这里只防极端长标题撑大卡片。
            label: `${i + 1}. ${truncate(s.title || '新对话', 80)} · ${p}${s.id === cur ? '（当前）' : ''}`,
            value: { k: 'use', sid: s.id },
            primary: s.id === cur
          }
        })
      })
      return true
    }
    case 'stop': {
      const sid = boundSession(chat)
      const turnId = sid ? sessionTurn.get(sid) : undefined
      const rt = getChatRuntime()
      if (!sid || !turnId || !rt || !rt.isBusy(sid)) {
        await say({ text: '当前没有进行中的回复。' })
        return true
      }
      // 聊天式回复：停止的回执（「已停止。」）随回合结束发到这里。
      joinTurn(chat, sid, undefined, false)
      rt.abort(turnId)
      return true
    }
    case 'status': {
      const sid = boundSession(chat)
      if (!sid) {
        await say({ text: '当前没有绑定对话，直接发消息会自动新建。' })
        return true
      }
      const s = getSession(sid)
      const model = s?.model ? s.model.slice(s.model.indexOf(':') + 1) : '跟随默认'
      const busy = getChatRuntime()?.isBusy(sid) ? '进行中' : '空闲'
      await say({
        title: '当前对话',
        text: `${sessionTitle(sid)}\n角色：${personaName(sid)}\n模型：${model}\n状态：${busy}${
          s?.focusRoot ? `\n工作区：${s.focusRoot}` : ''
        }`
      })
      return true
    }
    default:
      return false
  }
}

/**
 * 按名称 / id 找本机器人能用的角色。未指定角色（空名）固定用默认角色 Deva，不挑列表里的第一个——
 * 除非回复范围限定了角色且不含 Deva，才取范围内的第一个。
 */
export function pickPersona(channel: ChannelId, name: string): { id: string; name: string } | null {
  if (!name) {
    const { scope } = getChannelConfig(channel)
    if (scope.mode !== 'personas' || scope.personas.includes(DEFAULT_PERSONA_ID))
      return getPersona(DEFAULT_PERSONA_ID)
    return allowedPersonas(channel)[0] ?? null
  }
  const lower = name.toLowerCase()
  return allowedPersonas(channel).find((p) => p.name.toLowerCase() === lower || p.id === name) ?? null
}

function genSessionId(): string {
  return `sess_${Date.now().toString(36)}_${randomInt(0, 36 ** 4).toString(36)}`
}

/**
 * 按角色新建一个对话（不绑定到任何私聊；手机网页端直接用，IM 的 createSession 再绑定）。
 * sid：手机网页端先定好的 id（调用方已校验格式、确认不存在）；缺省现生成。
 */
export function createSessionFor(channel: ChannelId, personaId?: string, sid = genSessionId()): string {
  const persona = personaId ? getPersona(personaId) : null
  // 与桌面「新建对话」同形：立即建档（左侧列表可见），模型快照角色偏好（空 = 跟随默认）。
  // 角色设了工作区就一开始挂载它（同桌面新建对话，见 role-home.ts personaWorkspace）。
  ensureSession(sid, { personaId, focusRoot: personaWorkspace(personaId), model: persona?.model || undefined })
  saveSession(sid)
  // 桌面左侧列表只在回合开始时刷新，/new 建的空对话不发消息就一直看不到：单独通知一次。
  publishSessionsChanged()
  // 回复范围限定了对话：在手机上新建的对话自动纳入，否则一建好就落在范围外、收不到回复。
  if (getChannelConfig(channel).scope.mode === 'sessions') {
    updateChannelConfig(channel, (c) => ({
      ...c,
      scope: { ...c.scope, sessions: [...c.scope.sessions, sid] }
    }))
    notifyState()
  }
  return sid
}

function createSession(chat: ChatAddress, personaId?: string): string {
  const sid = createSessionFor(chat.channel, personaId)
  bind(chat, sid)
  return sid
}

function newSessionNotice(personaName?: string): NoticeView {
  return {
    tone: 'success',
    text: `已新建对话${personaName ? `（角色：${personaName}）` : ''}，直接发消息开始吧。`
  }
}

async function useSession(chat: ChatAddress, sid: string): Promise<void> {
  bind(chat, sid)
  const tail = lastAssistantText(sid)
  const busy = getChatRuntime()?.isBusy(sid)
  await notice(chat, {
    tone: 'success',
    title: `已切换到「${sessionTitle(sid)}」`,
    text: [
      `角色：${personaName(sid)}${busy ? '　·　正在进行中' : ''}`,
      tail ? `\n最近一条回复：\n${truncate(tail, 1500)}` : ''
    ].join('')
  })
  // 切到一个正停在交互卡上的对话：把卡补发到这个私聊。
  for (const p of prompts.values())
    if (p.sessionId === sid && !p.posts.some((x) => chatKey(x.chat) === chatKey(chat))) {
      const post: PromptPost = { chat, chain: Promise.resolve() }
      p.posts.push(post)
      renderPrompt(p)
    }
  const turnId = sessionTurn.get(sid)
  const t = turnId ? turns.get(turnId) : undefined
  if (t && !t.finished) {
    addPost(t, chat)
    scheduleFlush(t, true)
  }
}

function lastAssistantText(sid: string): string {
  const msgs = getSession(sid)?.messages ?? []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m.role !== 'assistant') continue
    const text =
      typeof m.content === 'string'
        ? m.content
        : m.content
            .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
            .map((p) => p.text)
            .join('\n')
    if (text.trim()) return text.trim()
  }
  return ''
}

/** anchor = 这条手机消息的平台 id（聊天式回复把「正在输入」挂在上面）。 */
async function sendToSession(chat: ChatAddress, text: string, anchor?: MessageHandle): Promise<void> {
  const rt = getChatRuntime()
  if (!rt) return notice(chat, { tone: 'error', text: 'Deva 还没准备好，请稍后再试。' })
  let sid = boundSession(chat)
  if (!sid) {
    const persona = pickPersona(chat.channel, '')
    if (!persona && getChannelConfig(chat.channel).scope.mode === 'personas')
      return notice(chat, { tone: 'warning', text: NO_PERSONA })
    sid = createSession(chat, persona?.id)
  }

  // 对话正停在交互卡上：单题问答直接把这条消息当答案；其余情况引导去卡片上操作。
  for (const p of prompts.values()) {
    if (p.sessionId !== sid || p.view.state !== 'open' || isCard(p.view)) continue
    if (p.view.kind === 'ask' && p.view.questions.length === 1) {
      if (rt.answerAsk({ key: p.view.key, answers: [text] })) joinTurn(chat, sid, anchor)
      else await notice(chat, { tone: 'warning', text: '这个问题已经结束了。' })
      return
    }
    return notice(chat, {
      tone: 'warning',
      text:
        p.view.kind === 'plan'
          ? '对话正在等你审阅计划，请在计划卡片上选择「批准并执行」或「继续完善」。'
          : p.view.kind === 'ask'
            ? '对话正在等你回答几个问题，请在卡片里逐题作答后提交。'
            : '对话正在等你处理工作区挂载请求，请在卡片上操作。'
    })
  }

  const session = getSession(sid)
  const persona = session?.personaId ? getPersona(session.personaId) : null
  const model =
    resolveModelRefOrNull(session?.model) ?? resolveModelRefOrNull(persona?.model) ?? resolveDefaultModel()
  if (!model)
    return notice(chat, { tone: 'error', text: '还没有可用的模型，请先在电脑端的设置里配置并选定模型。' })

  // 对话正在进行：与桌面一样插入当前这一轮，当前步骤结束后交给模型（刚好结束了就照常发送）。
  if (rt.isBusy(sid)) {
    const r = rt.insert({ sessionId: sid, text, model })
    // 聊天式回复不回「已插入」：这条消息同样挂上「正在输入」，本轮结束时的回复一并回答。
    if (r.ok && chatStyle(chat.channel)) return joinTurn(chat, sid, anchor)
    if (r.ok) return notice(chat, { tone: 'info', text: '已插入进行中的任务，当前步骤结束后送达。' })
    if (r.reason === 'busy')
      return notice(chat, { tone: 'warning', text: '上一轮还在进行中。发送 /stop 可以停止它。' })
  }

  try {
    const { turnId } = await rt.send({
      sessionId: sid,
      text,
      model,
      workspaceRoot: null,
      // 与桌面同：记下这一轮实际使用的模型与思考等级，此后本对话固定用它们。
      modelRef: `${model.providerId}:${model.model}`,
      effort: session?.effort ?? resolveDefaultEffort()
    })
    const t = ensureTrack(turnId, sid, true)
    const post = addPost(t, chat)
    const adapter = liveAdapter(chat.channel)
    if (adapter && chatStyle(chat.channel)) {
      if (!t.finished) followTurn(adapter, post, anchor)
      // 一开跑就结束了（如立即出错）：结束时还不知道是手机发起的，这里补发回执。
      else if (!post.replied) {
        post.asked = true
        deliverReply(adapter, post, t)
      }
    }
    scheduleFlush(t, true)
  } catch (e) {
    await notice(chat, { tone: 'error', text: errText(e) })
  }
}

// ───────── 入站：卡片动作 ─────────

async function handleAction(a: InboundAction): Promise<ActionResult> {
  if (!isAuthorized(a.chat.channel, a.user.id)) return { ok: false, message: '未配对的用户无法操作。' }
  const rt = getChatRuntime()
  if (!rt) return { ok: false, message: 'Deva 还没准备好。' }
  const v = a.value
  switch (v.k) {
    case 'ask': {
      const p = prompts.get(v.key)
      if (!p || p.view.kind !== 'ask' || p.view.state !== 'open')
        return { ok: false, message: '这个问题已经结束了。' }
      const answers: string[] = []
      const form = a.form ?? {}
      for (let i = 0; i < p.view.questions.length; i++) {
        const sel = form[`q${i}`]
        const picks = Array.isArray(sel) ? sel : sel ? [sel] : []
        const custom = typeof form[`q${i}_text`] === 'string' ? (form[`q${i}_text`] as string).trim() : ''
        const answer = [...picks, ...(custom ? [custom] : [])].join('、')
        if (!answer && p.view.questions[i].required !== false)
          return { ok: false, message: `第 ${i + 1} 题还没有回答。` }
        answers.push(answer)
      }
      return rt.answerAsk({ key: v.key, answers })
        ? { ok: true, message: '已提交' }
        : { ok: false, message: '这个问题已经结束了。' }
    }
    case 'plan':
      return rt.decidePlan({ key: v.key, decision: v.d })
        ? {
            ok: true,
            message:
              v.d === 'approve' ? '已批准，开始执行' : v.d === 'ignore' ? '已忽略这份计划' : '好的，继续完善计划'
          }
        : { ok: false, message: '这份计划已经结束了。' }
    case 'mount':
      return rt.answerMount({ key: v.key, path: null })
        ? { ok: true, message: '已跳过挂载' }
        : { ok: false, message: '这个请求已经结束了。' }
    case 'use':
      if (!getSession(v.sid)) return { ok: false, message: '这个对话已经不存在了。' }
      if (!inScope(a.chat.channel, v.sid)) return { ok: false, message: '这个对话不在机器人的回复范围内。' }
      // 从 /list 里点选的：/list 指令与列表用完即删。
      if (a.messageId && trails.get(chatKey(a.chat))?.handles.includes(a.messageId)) clearTrail(a.chat)
      void useSession(a.chat, v.sid)
      return { ok: true, message: '已切换' }
    case 'new': {
      const persona = allowedPersonas(a.chat.channel).find((p) => p.id === v.pid)
      if (!persona) return { ok: false, message: '这个角色已不可用，请重新发送 /new。' }
      // 从角色卡点选的：/new 指令与角色卡用完即删，只留新建成功的提示。
      if (a.messageId && trails.get(chatKey(a.chat))?.handles.includes(a.messageId)) clearTrail(a.chat)
      createSession(a.chat, persona.id)
      void notice(a.chat, newSessionNotice(persona.name))
      return { ok: true, message: '已新建对话' }
    }
    case 'stop':
      rt.abort(v.turn)
      return { ok: true, message: '已停止' }
    case 'autotask': {
      const raw = toolInput(v.sid, v.tool)
      if (!raw) return { ok: false, message: '找不到这张名片对应的对话。' }
      if (getSession(v.sid)?.autotasks?.[v.tool]) return { ok: false, message: '这张名片已经处理过了。' }
      const r = rt.resolveAutotask(v.sid, v.tool, v.a, v.a === 'create' ? autotaskInput(v.sid, raw) : undefined)
      if (!r.ok) return { ok: false, message: `创建失败：${TASK_ERRORS[r.error] ?? r.error}` }
      return { ok: true, message: r.status === 'created' ? '定时任务已创建' : '已忽略' }
    }
    case 'agent': {
      const raw = toolInput(v.sid, v.tool)
      if (!raw) return { ok: false, message: '找不到这张名片对应的对话。' }
      if (getSession(v.sid)?.proposals?.[v.tool]) return { ok: false, message: '这张名片已经处理过了。' }
      if (v.a === 'accept') {
        // 与桌面「接受」同：建角色并启用（头像部件与配色由 id 确定性生成，之后可在电脑上改）。
        // 新角色形状此刻挑定并存成具体值，此后固定；按名字挑，与电脑上对话里的名片预览一致。
        const name = str(raw.name) || '新角色'
        upsertPersona({
          name,
          description: str(raw.description),
          prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
          avatar: JSON.stringify({ shape: seededShape(name) }),
          model: '',
          enabled: true
        })
      }
      rt.resolveProposal(v.sid, v.tool, v.a === 'accept' ? 'accepted' : 'rejected')
      return { ok: true, message: v.a === 'accept' ? '角色已添加' : '已拒绝' }
    }
  }
}

// ───────── 小工具 ─────────

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s
}

function errText(e: unknown): string {
  return (e as Error)?.message ?? String(e)
}
