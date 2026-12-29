import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { EffortLevel } from '../shared/effort'
import type { UpdateState } from '../shared/update'
import type { DeliverableInfo } from '../shared/deliverables'
import type { PhoneLinkResult, PhonePairedEvent, PhoneQrResult, PhoneState, PhoneVia } from '../shared/phone'
import type { AssocLabel, AssocLogPayload, InsightOverview, InsightTallies } from '../shared/insight'
import type { AgentDraft, AutotaskDraft } from '../shared/drafts'
import type { BrowserLiveFrame, BrowserUiState } from '../shared/browser'
import type { SponsorResolution } from '../shared/sponsor'
import type {
  ChatModelConfig,
  ChatSendRequest,
  ChatInsertRequest,
  ChatInsertResult,
  TakenInserts,
  ChatCompactRequest,
  ChatCreateSessionRequest,
  ChatSetModelRequest,
  ChatSetEffortRequest,
  ChatSetFocusRequest,
  ChatRenameSessionRequest,
  ChatRemoteChange,
  AttachmentChip,
  HandoffInfo,
  MemberTask,
  DisplayBlock,
  DisplayMessage,
  AskOption,
  AskQuestion,
  AskResponse,
  PlanResponse,
  TodoItem,
  TodoList,
  TodoState,
  MountResponse,
  ResolveAutotaskResult,
  ChatStreamEvent,
  ContextUsage,
  ContextBreakdown,
  MemberProgressGroup
} from '../shared/chat-protocol'

/** 聊天 IPC 协议类型：与主进程共用 shared/chat-protocol.ts。 */
export type {
  ChatModelConfig,
  ChatSendRequest,
  ChatInsertRequest,
  ChatInsertResult,
  TakenInserts,
  ChatCompactRequest,
  ChatCreateSessionRequest,
  ChatSetModelRequest,
  ChatSetEffortRequest,
  ChatSetFocusRequest,
  ChatRenameSessionRequest,
  ChatRemoteChange,
  AttachmentChip,
  HandoffInfo,
  MemberTask,
  DisplayBlock,
  DisplayMessage,
  AskOption,
  AskQuestion,
  AskResponse,
  PlanResponse,
  TodoItem,
  TodoList,
  TodoState,
  MountResponse,
  ResolveAutotaskResult,
  ChatStreamEvent,
  ContextUsage,
  ContextBreakdown,
  MemberProgressGroup
}

/** 目录项（单层）。 */
export interface DirEntry {
  name: string
  path: string
  type: 'dir' | 'file'
}

/** 打开文件夹结果。 */
export interface OpenFolderResult {
  path: string
  name: string
}

/** 读取文件结果（可能因过大 / 二进制而不含正文）。 */
export interface ReadFileResult {
  path: string
  content: string
  tooLarge?: boolean
  binary?: boolean
}

/** 思考等级：定义在主进程 / 渲染层共用模块（含模型能力表），此处转出供渲染层按既有方式取用。 */
export type { EffortLevel }

/** 附件类型（与 services/attachments.ts 对齐）。 */
/** file = 只把位置交给模型的文件（Word 等读不进消息的格式、超过体积上限的）。 */
export type AttachmentKind = 'image' | 'document' | 'text' | 'file' | 'unsupported'

/** 一次挑选返回的附件描述（不含正文/base64）。 */
export interface PickedAttachment {
  path: string
  name: string
  ext: string
  size: number
  kind: AttachmentKind
  supported: boolean
  reason?: string
}

/** 拖入 / 粘贴的条目里认出的文件夹（与 services/attachments.ts 对齐）。 */
export interface DroppedFolder {
  path: string
  name: string
}

/** 拖入 / 粘贴的一项：文件夹，或带真实路径的文件（与 services/attachments.ts 对齐）。 */
export type DroppedEntry = { folder: DroppedFolder } | { file: PickedAttachment }

/** 会话元信息（左侧列表用，与 chat-store.ts 对齐）。 */
export interface ChatSessionMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 绑定的 persona id（对话优先外壳：驱动列表头像/主题色）。旧壳会话缺省。 */
  personaId?: string
  /** 聚焦工作区绝对路径；null = 全机通用助手。 */
  focusRoot?: string | null
  /** 本对话模型引用 `"providerId:modelId"`；空串/缺省 = 跟随全局默认。见 ChatSendRequest.modelRef。 */
  model?: string
  /** 本对话思考等级；缺省 = 尚未定格（渲染层打开时定格为「最近使用」）。 */
  effort?: EffortLevel
  /** 已归档（不在左侧对话列表里显示）；缺省 = 未归档。 */
  archived?: boolean
  /** 项目成员名单（主对话；含已移除的，见 MemberMeta.removed）。 */
  members?: MemberMeta[]
  /** 成员会话所属的主对话 id（成员会话不进左侧列表，故列表里的对话恒无此字段）。 */
  parentId?: string
}

/** 项目成员（与 services/members.ts 的 MemberRef 对齐）。 */
export interface MemberMeta {
  /** 成员会话 id（也是生成头像的种子）。 */
  sessionId: string
  name: string
  /** created = 主智能体创建（用主对话角色的设定）；mention = 用户 @ 加入的角色。 */
  origin: 'created' | 'mention'
  /** 设定来源角色 id。 */
  personaId: string
  /** 负责的文件夹（绝对路径）；null = 没有文件夹（不跟随主对话）。以成员会话的 focusRoot 为准。 */
  root: string | null
  duty: string
  /** 头像形状（主智能体建的成员创建时存下；@ 加入的与老成员没有）。 */
  shape?: string
  addedAt: number
  removed?: boolean
  /** 最近一次派来的任务标题。 */
  task?: string
  /** 最近一次结论（截断）与结局。 */
  last?: { text: string; at: number; status: 'done' | 'failed' | 'stopped'; task?: string }
  /** 用户在成员会话里亲自选过模型 / 思考等级（此后不再跟随主对话）。 */
  modelSet?: boolean
  effortSet?: boolean
}

/** 名片草稿（角色 / 定时任务）：主进程与渲染层共用 shared/drafts.ts。 */
export type { AgentDraft, AutotaskDraft }

/** 回滚列表里每轮自身的改动量（与 services/checkpoints.ts 的 RewindTurnStat 对齐）。 */
export interface RewindTurnStat {
  turn: number
  fileCount: number
  added: number
  removed: number
  /** 含近似 / 二进制 / 过大等无法精确计数的文件。 */
  approx: boolean
  hasExec: boolean
}

/** 回滚对单个文件的动作：写回 / 删除（目标是不存在）/ 重建（现已不存在）/ 无需改动。 */
export type RewindAction = 'restore' | 'delete' | 'create' | 'none'
/** ok=可回滚；conflict=回滚点之后被外部改过；link=链接文件跳过。 */
export type RewindStatus = 'ok' | 'conflict' | 'link' | 'blob_missing' | 'too_large'

/** 回滚预览里的一个文件（只有摘要，不含内容；与 services/checkpoints.ts 的 RewindFile 对齐）。 */
export interface RewindFile {
  path: string
  rel: string
  action: RewindAction
  status: RewindStatus
  added?: number
  removed?: number
  approx?: boolean
  binary?: boolean
}

export interface RewindPreview {
  files: RewindFile[]
  /** 目标轮起跑过的命令：其影响无法撤销，面板只提示条数不逐条列出。 */
  commands: string[]
}

/** 回滚模式：both=代码与对话 / conversation=仅对话 / code=仅代码。 */
export type RewindMode = 'both' | 'conversation' | 'code'

export interface RewindApplyRequest {
  sessionId: string
  turn: number
  mode: RewindMode
  /** 勾选「仍然覆盖」的冲突文件路径（RewindFile.path）。 */
  force?: string[]
}

export type RewindApplyResult =
  | {
      ok: true
      messages: DisplayMessage[]
      restored: string[]
      skipped: { rel: string; reason: RewindStatus | 'error' }[]
    }
  | { ok: false; error: 'no-session' | 'busy' | 'bad-turn' }

export type RewindUndoResult =
  | { ok: true; messages: DisplayMessage[]; restored: string[]; skipped: string[] }
  | { ok: false; error: 'no-undo' | 'busy' }

/** 技能记录（与 services/skills.ts 的 SkillRecord 对齐）。 */
export interface SkillRecord {
  id: string
  name: string
  description: string
  trigger: string
  allowedTools: string[]
  license: string
  compatibility: string
  metadata: Record<string, string>
  instructions: string
  enabled: boolean
  /** 可用角色（角色 id）；null = 全部角色。内置技能恒为 null。 */
  roles: string[] | null
  /** 来源：`builtin` = 应用内置（不可删/编辑、恒启用）；`custom` = 用户创建/导入。 */
  source: 'builtin' | 'custom'
}

/** 技能导入结果（skills:import 回传；error 为稳定错误码，渲染层据此本地化）。 */
export interface SkillImportResult {
  ok: boolean
  id?: string
  name?: string
  error?: string
}

/** Agent 提示词记录（与 services/personas.ts 的 PersonaRecord 对齐）。 */
export interface PersonaRecord {
  id: string
  name: string
  /** 专长，一句话（frontmatter description）。 */
  description: string
  /** 头像 spec（Humation AvatarSpec 的 JSON 字符串；空 → 由 id 确定性生成）。 */
  avatar: string
  /**
   * 自定义头像图片（data URI；空串 = 无，回落生成头像）。**只读派生字段**：真源是主进程磁盘上的
   * 图片文件，不入 upsert 入参——改图走 setAvatarImage / clearAvatarImage。
   */
  avatarImage: string
  /** 偏好模型引用 `"providerId:modelId"`；空串 = 跟随主对话默认。 */
  model: string
  /** 工作区（绝对路径；空串 = 用角色的默认工作区）。设了则绑定此角色的新对话一开始就挂载它。 */
  workspace: string
  /** 正文 = 追加进主智能体系统提示词的内容。 */
  prompt: string
  enabled: boolean
}

/** 本机用户资料（与 services/profile.ts 对齐）。 */
export interface UserProfile {
  /** 头像 spec（Humation AvatarSpec 的 JSON 字符串；空 → 固定 seed 默认头像）。 */
  avatar: string
  /** 自定义头像图片（data URI；空串 = 无）。只读派生字段，改图走 profile.setAvatarImage。 */
  avatarImage: string
}

/** 记忆类型：user 用户 / feedback 做事方式 / project 进展 / reference 资料（与 services/memory.ts 对齐）。 */
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference'
/** 记忆条目（全局 / 角色 / 项目共用，与 services/memory.ts 对齐）。 */
export interface MemoryEntry {
  id: string
  type: MemoryType
  /** 一句话标题（进索引）。 */
  title: string
  /** 正文，可为空。 */
  body: string
  createdAt: number
  updatedAt: number
}
export interface MemorySnapshot {
  entries: MemoryEntry[]
  /** 当前索引总字数（与随消息下发同一口径）。 */
  used: number
  /** 索引总字数上限：写入后超出即拒写。 */
  budget: number
  maxEntries: number
  maxTitle: number
  maxBody: number
}
/** 记忆作用域：省略 = 全局；字符串 = 该工作区的项目记忆；`{ personaId }` = 该角色的记忆。 */
export type MemoryScopeArg = string | { personaId: string }
export type MemoryErrorCode = 'empty' | 'tooLong' | 'full' | 'budget' | 'notFound' | 'duplicate' | 'badType'
export type MemoryIpcResult = { ok: true; snapshot: MemorySnapshot } | { ok: false; code: MemoryErrorCode }

/** Agent 提示词新建/更新入参（有 id 覆盖，无 id 新建）。 */
export interface PersonaUpsertInput {
  id?: string
  name: string
  description?: string
  avatar?: string
  model?: string
  /** 工作区（空串 = 改回默认工作区；缺省 = 保持原值）。 */
  workspace?: string
  prompt?: string
  enabled?: boolean
}

/** MCP「线缆类型」（与 services/mcp.ts + mcp-config.ts 对齐，按既定模式在 preload 内复述）。 */
export type McpTransport = 'stdio' | 'sse' | 'http'
export type McpStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error'
  | 'needs_config'
  | 'needs_secret'
/** env / header 值：明文字符串，或指向加密库的引用（真实值在主进程 `mcp:<id>:<secretRef>`）。 */
export type McpValue = string | { secretRef: string }

/** MCP 服务配置（不含运行期状态；`mcp:get` 返回此形状）。 */
export interface McpServerConfig {
  id: string
  name: string
  description: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, McpValue>
  url?: string
  headers?: Record<string, McpValue>
}

/** MCP 新建/更新入参（有 id 覆盖，无 id 新建）。 */
export interface McpServerInput {
  id?: string
  name: string
  description?: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, McpValue>
  url?: string
  headers?: Record<string, McpValue>
  enabled?: boolean
}

/** 回渲染层的合并视图（配置 + 启用态 + 运行期状态）。 */
export interface McpServerView extends McpServerConfig {
  enabled: boolean
  /** 可用角色（角色 id）；null = 全部角色。 */
  roles: string[] | null
  scope: 'global'
  source: 'custom'
  status: McpStatus
  toolCount: number
  lastError: string | null
  /** status=needs_secret 时尚未填写的密钥字段名。 */
  missingSecrets: string[]
  /** 已发现工具的展示清单（原始名 + 命名空间化名 + 描述）。 */
  tools: { name: string; fqName: string; description: string }[]
}

/** 定时任务类型（与 services/tasks-types.ts 对齐，按既定模式在 preload 内复述）。 */
export type TaskStatus = 'active' | 'paused' | 'completed' | 'error'
export interface TaskSchedule {
  kind: 'once' | 'recurring'
  at?: string
  cron?: string
  tz: string
}
export interface TaskAuthorization {
  personaId: string | null
  modelRef: string | null
}
export interface TaskRun {
  firedAt: number
  finishedAt?: number
  status: 'ok' | 'error' | 'skipped' | 'aborted'
  summary?: string
  error?: string
  /** 绑定任务这次交给主角色的结果（见 services/handoff.ts）；没交接则缺省。 */
  handoff?: { summary: string; needsAction: boolean }
}
export interface TaskRecord {
  id: string
  title: string
  prompt: string
  schedule: TaskSchedule
  auth: TaskAuthorization
  sessionId: string
  /** 运行方式「在会话中运行」所在的会话 id（见 services/tasks-types.ts）；缺省 = 独立运行。 */
  ownerSessionId?: string
  /** 在哪个对话里创建的（对话里的确认名片）。 */
  originSessionId?: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  lastRunAt: number | null
  nextRunAt: number | null
  consecutiveErrors: number
  runs: TaskRun[]
}
export interface TaskCreateInput {
  title: string
  prompt: string
  schedule: TaskSchedule
  auth: TaskAuthorization
  /** 在哪个对话里创建的（由主进程 resolveAutotask 填，渲染层不传）。 */
  originSessionId?: string
  /** 运行方式：在这个会话中运行；缺省 = 独立运行。 */
  ownerSessionId?: string
}
export interface TaskUpdateInput {
  id: string
  title?: string
  prompt?: string
  schedule?: TaskSchedule
  auth?: Partial<TaskAuthorization>
  /** 运行方式：会话 id = 在该会话中运行，null = 独立运行，缺省 = 不改。 */
  ownerSessionId?: string | null
}
/** 创建结果：成功带记录，失败带稳定错误码（渲染层据此本地化）。 */
export type CreateTaskResult =
  | { ok: true; task: TaskRecord }
  | { ok: false; error: 'invalid-input' | 'invalid-tz' | 'invalid-cron' | 'invalid-once' | 'expired' }

/** 日程预览结果（确认名片实时校验，与 services/tasks.ts 的 PreviewScheduleResult 对齐）。 */
export type PreviewScheduleResult =
  | { ok: true; description: string; nextRunAt: number | null }
  | { ok: false; error: 'invalid-input' | 'invalid-tz' | 'invalid-cron' | 'invalid-once' }

/** 终端「线缆类型」（与 services/terminal.ts 对齐，按既定模式在 preload 内复述）。 */
export interface TerminalCreateOptions {
  cols: number
  rows: number
  cwd: string | null
  /** 选定的 shell 配置 id（来自 listShells）；空则用主进程默认。 */
  shellId?: string | null
}
/** 可选 shell 配置（渲染层只见 id/label/isDefault；path/args 留在主进程）。 */
export interface ShellProfile {
  id: string
  label: string
  isDefault?: boolean
}
export interface TerminalDataPayload {
  id: string
  data: string
}
export interface TerminalExitPayload {
  id: string
  exitCode: number
}

/** Git「线缆类型」（与 services/git.ts 对齐，按既定模式在 preload 内复述）。 */
export type GitStatusLetter = 'M' | 'A' | 'D' | 'U' | 'R' | 'C' | 'T'
export interface GitFileStatus {
  path: string
  rel: string
  name: string
  dir: string
  letter: GitStatusLetter
  staged: boolean
  unstaged: boolean
  conflicted: boolean
  untracked: boolean
}
export interface GitStatus {
  isRepo: boolean
  root: string
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  remotes: string[]
  mergeInProgress: boolean
  staged: GitFileStatus[]
  unstaged: GitFileStatus[]
  conflicts: GitFileStatus[]
}
export interface GitDiffLine {
  type: 'ctx' | 'add' | 'del' | 'hunk'
  oldNo?: number
  newNo?: number
  text: string
}
export interface GitCommit {
  oid: string
  short: string
  author: string
  email: string
  timestamp: number
  subject: string
}
export interface GitBranch {
  /** 本地分支为短名；远程分支含远程名前缀（origin/x） */
  name: string
  current: boolean
  /** 远程分支所属远程名；本地分支为 null */
  remote: string | null
  /** 本地分支的上游；无则 null */
  upstream: string | null
}
export type GitFailReason =
  | 'auth'
  | 'network'
  | 'rejected'
  | 'conflict'
  | 'dirty'
  | 'identity-needed'
  | 'empty'
  | 'unmerged'
  | 'no-git'
  | 'canceled'
  | 'error'
export type GitAvailable = { available: false } | { available: true; version: string; path: string }
export interface GitOpResult {
  ok: boolean
  reason?: GitFailReason
  message?: string
  /** delete-branch 回 unmerged 时：未合并到当前 HEAD 的提交数 */
  count?: number
}

/** AI 生成提交信息所用的模型配置（与 chat 的模型形状一致；密钥仍在主进程按 providerId 解密）。 */
export interface GitGenModel {
  adapter: 'anthropic' | 'openai' | 'responses'
  providerId: string
  baseURL: string
  model: string
}
/** 生成语言：跟随界面语言；主进程只区分 en 与其余（回退简体中文）。 */
export type GitGenLocale = 'zh-CN' | 'en'
/** 生成结果：成功时 text 为提交信息；失败时 reason/message 说明原因。 */
export interface GitGenerateResult {
  ok: boolean
  text?: string
  /** 被用户中断：text 为已生成的部分（可能为空串）。 */
  aborted?: boolean
  reason?: GitFailReason
  message?: string
}

/** 服务商探针「线缆类型」（与 services/provider.ts 对齐）。 */
export interface ProbeConfig {
  adapter: 'anthropic' | 'openai' | 'responses'
  providerId: string
  baseURL: string
}

export interface ProviderListModelsResult {
  ok: boolean
  models?: string[]
  kind?: string
  message?: string
}

/** IM 机器人（远程通道）状态，与 services/remote/index.ts 的 BotView / ScanEvent 对齐。 */
export type BotPlatform = 'feishu' | 'telegram' | 'web'
export type BotReplyMode = 'stream' | 'final'
/** 回复范围：all 全部 / personas 选中角色的对话 / sessions 选中的对话（两份清单都保留，切模式不丢）。 */
export interface BotReplyScope {
  mode: 'all' | 'personas' | 'sessions'
  personas: string[]
  sessions: string[]
}
export interface BotView {
  id: string
  platform: BotPlatform
  name: string
  region?: 'cn' | 'intl'
  username?: string
  enabled: boolean
  state: 'off' | 'connecting' | 'connected' | 'error'
  error?: string
  replyMode: BotReplyMode
  scope: BotReplyScope
  users: { id: string; name?: string; pairedAt: number }[]
}
export interface RemoteState {
  bots: BotView[]
}
export type BotScanEvent =
  | { scanId: string; status: 'done'; botId: string }
  | { scanId: string; status: 'denied' | 'expired' | 'cancelled' }
  | { scanId: string; status: 'error'; error: string }

export interface ChatEventPayload {
  turnId: string
  sessionId: string
  event: ChatStreamEvent
}

/**
 * 白名单 API：只向渲染层暴露明确、受控的能力。
 * 绝不暴露原始 ipcRenderer 或任何 Node 模块。
 * 详见 docs/architecture/security.md。
 */
const api = {
  platform: process.platform,
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<void> => ipcRenderer.invoke('window:toggle-maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    /** 窗口是否全屏（macOS 全屏时红绿灯隐藏，图标栏不再为它让位） */
    isFullScreen: (): Promise<boolean> => ipcRenderer.invoke('window:is-fullscreen'),
    onFullScreen: (cb: (on: boolean) => void): (() => void) => {
      const listener = (_e: unknown, on: boolean): void => cb(on)
      ipcRenderer.on('window:fullscreen', listener)
      return () => ipcRenderer.removeListener('window:fullscreen', listener)
    },
    /** 主题切换时同步原生标题栏控件（min/max/close）的图标配色 */
    setOverlaySymbolColor: (color: string): Promise<void> =>
      ipcRenderer.invoke('window:set-overlay', color)
  },
  /** 工作区文件系统：打开文件夹、读目录、读写文件、挑选附件。 */
  fs: {
    openFolder: (): Promise<OpenFolderResult | null> => ipcRenderer.invoke('fs:open-folder'),
    /** 在系统文件管理器中打开目录（仅限受信根内的目录，文件一律拒绝） */
    revealFolder: (path: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('fs:reveal-folder', path),
    readDir: (path: string): Promise<DirEntry[]> => ipcRenderer.invoke('fs:read-dir', path),
    readFile: (path: string): Promise<ReadFileResult> => ipcRenderer.invoke('fs:read-file', path),
    writeFile: (path: string, content: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('fs:write-file', path, content),
    /** 原生多选对话框挑选附件；返回描述（含是否受支持），base64 留在主进程 */
    pickAttachments: (): Promise<PickedAttachment[]> => ipcRenderer.invoke('fs:pick-attachments'),
    /** 粘贴的文件（截图 / 复制的文件）：交字节由主进程落临时目录并授权；data=null 表示过大不读，仅报体积 */
    pasteAttachment: (file: {
      name: string
      mime: string
      size: number
      data: Uint8Array | null
    }): Promise<PickedAttachment> => ipcRenderer.invoke('fs:paste-attachment', file),
    /** 已选为附件的图片：缩略图，full 为 true 时取原图（data URI）；不是本次选中的图片或读不到为 null */
    attachmentImage: (path: string, full = false): Promise<string | null> =>
      ipcRenderer.invoke('fs:attachment-image', path, full),
    /**
     * 拖入 / 粘贴的条目：按下标返回文件夹的位置，或带真实路径的文件（已判定并授权，同选择框）；取不到路径的
     * （截图等）为 null，由调用方照旧交字节。路径在这里从 File 对象取出、直接交主进程——页面只能递 File，
     * 递不了路径，伪造不出「用户拖入的文件 / 文件夹」。
     */
    droppedEntries: (files: File[]): Promise<(DroppedEntry | null)[]> => {
      const paths = files.map((f) => {
        try {
          return webUtils.getPathForFile(f)
        } catch {
          return ''
        }
      })
      return ipcRenderer.invoke('fs:dropped-entries', paths)
    }
  },
  /** 应用配置（~/.deva/config.json 非敏感项）：同步读（首帧防闪烁）+ 异步读/写。 */
  config: {
    /** 同步取整份配置，供首帧读取主题/语言，避免闪烁 */
    getSync: (): Record<string, unknown> => ipcRenderer.sendSync('config:get-sync'),
    get: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('config:get'),
    /** 顶层浅合并补丁（值为 undefined 删除该键） */
    set: (patch: Record<string, unknown>): Promise<{ ok: true }> =>
      ipcRenderer.invoke('config:set', patch)
  },
  /** 赞助商内置中转站启动验证结果（内置默认配置随包集成；每次启动向官方中转验证一次）。 */
  sponsor: {
    getConfig: (): Promise<SponsorResolution> => ipcRenderer.invoke('sponsor:get-config'),
    onChanged: (cb: (resolution: SponsorResolution) => void): (() => void) => {
      const listener = (_e: unknown, resolution: SponsorResolution): void => cb(resolution)
      ipcRenderer.on('sponsor:changed', listener)
      return () => ipcRenderer.removeListener('sponsor:changed', listener)
    }
  },
  /** 技能（全局 ~/.deva/skills）：列出 / 读取 / 上传导入 / 删除 / 启停。渲染层不写技能文件——创建经上传，或经对话（create_skill 工具 / 主智能体直接写技能目录）。 */
  skills: {
    list: (): Promise<SkillRecord[]> => ipcRenderer.invoke('skills:list'),
    get: (id: string): Promise<SkillRecord | null> => ipcRenderer.invoke('skills:get', id),
    import: (): Promise<SkillImportResult> => ipcRenderer.invoke('skills:import'),
    /** 删除 = 技能文件夹移到系统回收站；ok:false 表示未能移入，技能原样保留。 */
    remove: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('skills:remove', id),
    setEnabled: (id: string, enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('skills:set-enabled', id, enabled),
    /** 设置可用角色（角色 id 数组；null = 全部角色）。内置技能不可设置。 */
    setRoles: (id: string, roles: string[] | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('skills:set-roles', id, roles),
    /** 订阅 skills:changed（技能目录变化后推送的全表），返回取消订阅函数（仿 tasks.onChanged）。 */
    onChanged: (cb: (skills: SkillRecord[]) => void): (() => void) => {
      const listener = (_e: unknown, skills: SkillRecord[]): void => cb(skills)
      ipcRenderer.on('skills:changed', listener)
      return () => ipcRenderer.removeListener('skills:changed', listener)
    }
  },
  /** 本机用户资料（个人资料面板）：头像 spec 存 config.json，图片另存 ~/.deva/profile/。 */
  profile: {
    get: (): Promise<UserProfile> => ipcRenderer.invoke('profile:get'),
    setAvatar: (spec: string): Promise<{ ok: true }> => ipcRenderer.invoke('profile:set-avatar', spec),
    /** 写入头像图片（data URI）；空串 = 清除。返回读回的 data URI（失败 / 清除为空串）。 */
    setAvatarImage: (dataUri: string): Promise<string> =>
      ipcRenderer.invoke('profile:set-avatar-image', dataUri)
  },
  /**
   * 记忆：查看 / 增改删 / 清空，与模型的 memory_* 工具同一套校验。
   * 末位可选 scope：省略 = 全局记忆（~/.deva/memory.json）；字符串 = 该工作区的项目记忆（~/.deva/projects/<key>/）；
   * `{ personaId }` = 该角色的记忆（~/.deva/personas/memory/<id>.json）。
   */
  memory: {
    list: (scope?: MemoryScopeArg): Promise<MemorySnapshot> => ipcRenderer.invoke('memory:list', scope),
    /** 无 id 新增（type、title 必填），有 id 更新（省略的字段保持原值）。 */
    write: (
      input: { type?: MemoryType; title?: string; body?: string },
      id?: string,
      scope?: MemoryScopeArg
    ): Promise<MemoryIpcResult> => ipcRenderer.invoke('memory:write', input, id, scope),
    remove: (id: string, scope?: MemoryScopeArg): Promise<MemoryIpcResult> =>
      ipcRenderer.invoke('memory:delete', id, scope),
    clear: (scope?: MemoryScopeArg): Promise<MemoryIpcResult> => ipcRenderer.invoke('memory:clear', scope)
  },
  /** Agent 提示词（全局 ~/.deva/personas）：列出 / 读取 / 新建更新 / 删除 / 启停。 */
  personas: {
    list: (): Promise<PersonaRecord[]> => ipcRenderer.invoke('personas:list'),
    get: (id: string): Promise<PersonaRecord | null> => ipcRenderer.invoke('personas:get', id),
    upsert: (input: PersonaUpsertInput): Promise<PersonaRecord> =>
      ipcRenderer.invoke('personas:upsert', input),
    remove: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('personas:remove', id),
    setEnabled: (id: string, enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('personas:set-enabled', id, enabled),
    /** 覆盖手动排序：整表按传入 id 顺序落盘（花名册拖拽 / 置顶）。 */
    reorder: (ids: string[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke('personas:reorder', ids),
    /**
     * 写入自定义头像（data URI，png/jpeg/webp）。返回落盘后读回的 data URI；参数非法 / 写失败返回空串。
     * 同一 id 重复上传即覆盖。新建角色须**先 upsert 拿到 id** 再调用。
     */
    setAvatarImage: (id: string, dataUri: string): Promise<string> =>
      ipcRenderer.invoke('personas:set-avatar-image', id, dataUri),
    /** 清除自定义头像（回落 Humation 生成头像）。 */
    clearAvatarImage: (id: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('personas:clear-avatar-image', id)
  },
  /**
   * MCP 服务（全局 ~/.deva/mcp.json）：列出 / 读取 / 增改删 / 启停 / 重试 / 密钥。
   * 启用即连接：连接由主进程按启用态、配置、密钥自动对账，渲染层不直接连 / 断。
   * 连接、子进程 spawn、密钥解密全部在主进程；渲染层只见配置与运行期状态，明文密钥永不回传。
   */
  mcp: {
    list: (): Promise<McpServerView[]> => ipcRenderer.invoke('mcp:list'),
    get: (id: string): Promise<McpServerConfig | null> => ipcRenderer.invoke('mcp:get', id),
    upsert: (input: McpServerInput): Promise<McpServerConfig> =>
      ipcRenderer.invoke('mcp:upsert', input),
    remove: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('mcp:remove', id),
    setEnabled: (id: string, enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('mcp:set-enabled', id, enabled),
    /** 设置可用角色（角色 id 数组；null = 全部角色）。只影响哪些角色的对话里能用，不重连。 */
    setRoles: (id: string, roles: string[] | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('mcp:set-roles', id, roles),
    /** 连接失败后手动重试（按当前配置重新对账），返回最新视图。 */
    retry: (id: string): Promise<McpServerView | null> => ipcRenderer.invoke('mcp:retry', id),
    /** 写入某服务的某密钥字段（空串即删除；明文永不回渲染层）。 */
    setSecret: (
      id: string,
      field: string,
      value: string
    ): Promise<{ ok: boolean; available: boolean }> =>
      ipcRenderer.invoke('mcp:set-secret', id, field, value),
    /** 是否已配置某密钥字段（布尔，不回显明文）。 */
    hasSecret: (id: string, field: string): Promise<boolean> =>
      ipcRenderer.invoke('mcp:has-secret', id, field),
    /** 订阅 mcp:status 状态广播，返回取消订阅函数（仿 chat.onEvent）。 */
    onStatus: (cb: (view: McpServerView) => void): (() => void) => {
      const listener = (_e: unknown, view: McpServerView): void => cb(view)
      ipcRenderer.on('mcp:status', listener)
      return () => ipcRenderer.removeListener('mcp:status', listener)
    }
  },
  /** 密钥安全存储：只写不读明文（set 空串即删除）。 */
  secrets: {
    set: (providerId: string, key: string): Promise<{ ok: boolean; available: boolean }> =>
      ipcRenderer.invoke('secrets:set', providerId, key),
    has: (providerId: string): Promise<boolean> => ipcRenderer.invoke('secrets:has', providerId),
    delete: (providerId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('secrets:delete', providerId),
    list: (): Promise<string[]> => ipcRenderer.invoke('secrets:list'),
    available: (): Promise<boolean> => ipcRenderer.invoke('secrets:available')
  },
  /** 服务商探针：拉取模型清单（在主进程发起，密钥不出主进程）。 */
  provider: {
    listModels: (cfg: ProbeConfig): Promise<ProviderListModelsResult> =>
      ipcRenderer.invoke('provider:list-models', cfg)
  },
  /** 会话：发送、中止、重置、列表/载入/删除、回应权限、订阅流式事件。 */
  chat: {
    send: (req: ChatSendRequest): Promise<{ turnId: string }> =>
      ipcRenderer.invoke('chat:send', req),
    /** 回合进行中插入一条消息（见 ChatInsertRequest）。 */
    insert: (req: ChatInsertRequest): Promise<ChatInsertResult> => ipcRenderer.invoke('chat:insert', req),
    /** 撤回某对话全部待送达的插入消息，返回合并后的原文（没有则为空串）与附件。 */
    withdrawInserts: (sessionId: string): Promise<TakenInserts> =>
      ipcRenderer.invoke('chat:withdraw-inserts', sessionId),
    /** 手动压缩历史（/compact）：无后续模型轮，只回发 compacted + done 事件。 */
    compact: (req: ChatCompactRequest): Promise<{ turnId: string }> =>
      ipcRenderer.invoke('chat:compact', req),
    /** 立即建档一条空对话（对话优先外壳）：首发前即落盘，重启仍在。 */
    createSession: (req: ChatCreateSessionRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke('chat:create-session', req),
    /** 切换本对话模型并立即落库（不等下一次发送）。 */
    setModel: (req: ChatSetModelRequest): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:set-model', req),
    /** 切换本对话思考等级并立即落库（不等下一次发送）。 */
    setEffort: (req: ChatSetEffortRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke('chat:set-effort', req),
    /** 挂载 / 卸载本对话的聚焦工作区并立即落库（不等下一次发送）。 */
    setFocus: (req: ChatSetFocusRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke('chat:set-focus', req),
    /** 重命名对话并立即落库，回传最终标题（清空即恢复自动标题）；尚未建档的会话回 null。 */
    renameSession: (req: ChatRenameSessionRequest): Promise<{ title: string } | null> =>
      ipcRenderer.invoke('chat:rename-session', req),
    /** 归档 / 取消归档并立即落库（不改顺序）；尚未建档的会话回 ok:false。 */
    setArchived: (req: { sessionId: string; archived: boolean }): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:set-archived', req),
    abort: (turnId: string): Promise<{ ok: true }> => ipcRenderer.invoke('chat:abort', turnId),
    /** 停止一个后台运行的子智能体（toolUseId = 其 Task 卡 id）；已结束 / 不存在回 ok:false。 */
    stopSubagent: (sessionId: string, toolUseId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:stop-subagent', sessionId, toolUseId),
    /** 某项目下的会话清单（按 updatedAt 倒序） */
    listSessions: (workspaceRoot: string | null): Promise<ChatSessionMeta[]> =>
      ipcRenderer.invoke('chat:list-sessions', workspaceRoot),
    /** 载入某会话历史，重建展示气泡 */
    loadSession: (sessionId: string, workspaceRoot: string | null): Promise<DisplayMessage[]> =>
      ipcRenderer.invoke('chat:load-session', sessionId, workspaceRoot),
    /** 对话记录里的图片附件（ref 见 AttachmentChip）：缩略图，full 为 true 时取原图（data URI）；对不上为 null */
    attachmentImage: (sessionId: string, ref: string, full = false): Promise<string | null> =>
      ipcRenderer.invoke('chat:attachment-image', sessionId, ref, full),
    /** 载入历史 + 进行中回合的 turnId（同一时刻取出，用于接上别处发起、仍在跑的一轮） */
    /** 接上某会话：历史 + 进行中的回合（turnId 与开始时刻 startedAt，空闲时都为 null）。 */
    attachSession: (
      sessionId: string
    ): Promise<{ messages: DisplayMessage[]; turnId: string | null; startedAt: number | null }> =>
      ipcRenderer.invoke('chat:attach-session', sessionId),
    /** 删除某会话（主对话连同它的成员会话一并删除） */
    deleteSession: (sessionId: string, workspaceRoot: string | null): Promise<{ ok: true }> =>
      ipcRenderer.invoke('chat:delete-session', sessionId, workspaceRoot),
    /** 移除主对话的一个成员（不再派任务，进行中的任务中止，成员会话保留）。 */
    removeMember: (sessionId: string, memberSessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:remove-member', sessionId, memberSessionId),
    /**
     * 按「轮」删除对话（同步删上下文）：turnIndices 为 0 基轮下标集合，
     * 返回删除后重建的展示气泡（供渲染层就地替换，保证展示与落盘一致、重启不变）；
     * 对话正在进行 / 压缩 / 回滚时不删，回 null。
     */
    deleteTurns: (
      sessionId: string,
      workspaceRoot: string | null,
      turnIndices: number[]
    ): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:delete-turns', sessionId, workspaceRoot, turnIndices),
    /**
     * 清空上下文：在记录末尾插一条边界标记（不删消息），模型之后的请求只看到标记之后的内容。
     * 返回重建后的展示气泡；对话正在进行 / 压缩 / 回滚时不改，回 null。
     */
    clearContext: (sessionId: string): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:clear-context', sessionId),
    /** 撤销最后一次清空（摘掉那条标记，模型视图退回清理前）。返回重建后的展示气泡；没有可撤的标记时回 null。 */
    undoClear: (sessionId: string): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:undo-clear', sessionId),
    /**
     * 从某一条清空处分出新会话（继承那次清空之前的全部历史），返回新会话 id；没有清空标记时回 null。
     * `at` = 清空标记在记录里的绝对下标（cleared 块的 count）；省略 = 最后一条清空。
     */
    branchFromClear: (sessionId: string, at?: number): Promise<{ id: string } | null> =>
      ipcRenderer.invoke('chat:branch-from-clear', sessionId, at),
    /**
     * 归档清空前的记录：另存为一条已归档的新对话，并从当前对话移除清空前的全部消息（含清空标记）。
     * 不切换当前对话。返回新对话 id 与当前对话重建后的展示气泡；无法操作（无清空 / 历史正被改写）回 null。
     */
    archiveBeforeClear: (sessionId: string): Promise<{ id: string; messages: DisplayMessage[] } | null> =>
      ipcRenderer.invoke('chat:archive-before-clear', sessionId),
    /**
     * 删除清空前的记录：永久移除最后一次清空之前的全部消息与该清空标记。返回重建后的展示气泡；
     * 无法操作（无清空 / 历史正被改写）回 null。
     */
    deleteBeforeClear: (sessionId: string): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:delete-before-clear', sessionId),
    /**
     * 全部清除：清空这段对话的全部上下文（消息、待办、边车、检查点），对话本身保留、标题回到自动标题。
     * 返回清空后重建的展示气泡（此时为空数组）；对话正忙（进行中 / 压缩 / 回滚）时不执行，回 null。
     */
    clearAllContext: (sessionId: string, workspaceRoot: string | null): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:clear-all-context', sessionId, workspaceRoot),
    /** 待办清单：某会话的当前状态（切到该会话时拉取，此后的变化走 todos 事件）。 */
    todos: (sessionId: string): Promise<TodoState> => ipcRenderer.invoke('chat:todos', sessionId),
    /**
     * 上下文占用快照（输入框的用量胶囊 + 上下文透视面板）：本轮真实输入 token / 生效窗口 / 自动压缩线 /
     * 提示词构成 / 逐请求记录 / 时间账 / 压缩记录。会话尚未落库（草稿会话）或模型解析不了回 null。
     * modelRef（本对话生效模型 `"providerId:modelId"`）可省：不传则按会话落库的模型。
     */
    contextUsage: (sessionId: string, modelRef?: string): Promise<ContextUsage | null> =>
      ipcRenderer.invoke('chat:context-usage', sessionId, modelRef),
    /**
     * 「内容明细」的原文，按需取：系统提示词原文与每个工具的 spec 各约 45 KB，从前常驻在快照里、
     * 每轮都下推。现在只在用户点开面板里的「系统提示词」或某个工具时取一次。
     * 新会话返回空对象（面板显示「这一轮没记下原文」，不假装有）。
     */
    contextDetail: (sessionId: string): Promise<{ systemText?: string; toolSpecText?: Record<string, string> }> =>
      ipcRenderer.invoke('chat:context-detail', sessionId),
    /**
     * 「推理」原文：thinking 文本只落盘不发模型，也不在展示块里 —— 浏览器点开「推理」时按需取
     * （返回全集预览与 token，不传几 MB 全文）；传 wantIndex 则取该条的全文。
     */
    contextReasoning: (
      sessionId: string,
      wantIndex?: number
    ): Promise<{ items: { label: string; chars: number; tokens: number }[] } | { text: string }> =>
      ipcRenderer.invoke('chat:context-reasoning', sessionId, wantIndex),
    /** 「思考随步骤的增添」：每步的思考 token（按轮分组，带 at/output 尽量对齐 requestLog）。 */
    contextReasoningSteps: (
      sessionId: string
    ): Promise<{ steps: { turn: number; step: number; tokens: number; at?: number; output?: number }[] }> =>
      ipcRenderer.invoke('chat:context-reasoning-steps', sessionId),
    /**
     * 设置本对话的自动压缩触发比例（0～1）；null = 恢复默认（跟随全局 / 按窗口算）。
     * 立即落库并对下一轮生效（不必重启，也不必等一次压缩）。
     */
    setCompactRatio: (req: {
      sessionId: string
      ratio: number | null
    }): Promise<Extract<ChatStreamEvent, { type: 'context_usage' }> | null> =>
      ipcRenderer.invoke('chat:set-compact-ratio', req),
    /** 手动取消当前清单（回合进行中不受理）：胶囊收起，下一条消息告知模型。返回取消后的状态。 */
    cancelTodoList: (sessionId: string): Promise<TodoState> =>
      ipcRenderer.invoke('chat:todo-cancel', sessionId),
    /** 检查点回滚·列表：每轮的改动量 + 能否撤销上次回滚。 */
    rewindList: (sessionId: string): Promise<{ turns: RewindTurnStat[]; canUndo: boolean }> =>
      ipcRenderer.invoke('chat:rewind-list', sessionId),
    /** 检查点回滚·预览：回到第 turn 轮之前要动的文件与撤不回的命令；会话或轮不存在回 null。 */
    rewindPreview: (sessionId: string, turn: number): Promise<RewindPreview | null> =>
      ipcRenderer.invoke('chat:rewind-preview', sessionId, turn),
    /** 检查点回滚·执行（主进程重算计划，不信任渲染层预览）；返回重建的展示气泡。 */
    rewindApply: (req: RewindApplyRequest): Promise<RewindApplyResult> =>
      ipcRenderer.invoke('chat:rewind-apply', req),
    /** 撤销上次回滚（仅当其后没有新消息 / 压缩 / 删轮）。 */
    rewindUndo: (sessionId: string): Promise<RewindUndoResult> =>
      ipcRenderer.invoke('chat:rewind-undo', sessionId),
    /** 落定角色名片终态（接受/拒绝）：持久化 proposals 边车，防重开退回 pending / 重复建角色。 */
    resolveProposal: (
      sessionId: string,
      toolUseId: string,
      status: 'accepted' | 'rejected'
    ): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:resolve-proposal', sessionId, toolUseId, status),
    /**
     * 落定定时任务确认名片——**唯一的授权时刻**：
     * create（带完整信封 taskInput）即在主进程建任务本体 + 独占会话，成功回 taskId；dismiss 记忽略。
     * 创建后触发零交互，故一切授权须在此 taskInput 里议定完毕。
     */
    resolveAutotask: (
      sessionId: string,
      toolUseId: string,
      action: 'create' | 'dismiss',
      taskInput?: TaskCreateInput
    ): Promise<ResolveAutotaskResult> =>
      ipcRenderer.invoke('chat:resolve-autotask', sessionId, toolUseId, action, taskInput),
    /** 回应 ask_user 询问（每题的选中项标签或自由输入；answers 为 null 表示取消） */
    respondAsk: (payload: AskResponse): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:ask-response', payload),
    /** 回应 exit_plan 计划审阅（approve=批准并执行 / keep=继续完善） */
    respondPlan: (payload: PlanResponse): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:plan-response', payload),
    /** 回应「请求挂载工作区」（path=已选目录 / null=暂不挂载） */
    respondMount: (payload: MountResponse): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:mount-response', payload),
    /** 订阅 chat:event，返回取消订阅函数 */
    onEvent: (cb: (payload: ChatEventPayload) => void): (() => void) => {
      const listener = (_e: unknown, payload: ChatEventPayload): void => cb(payload)
      ipcRenderer.on('chat:event', listener)
      return () => ipcRenderer.removeListener('chat:event', listener)
    },
    /** 对话清单在别处变了（手机上新建的空对话），需重新 listSessions；返回取消订阅函数 */
    onSessionsChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('chat:sessions-changed', listener)
      return () => ipcRenderer.removeListener('chat:sessions-changed', listener)
    },
    /** 正在看这个对话：记为已读（与手机共用，手机上的红点随之消掉）。 */
    markRead: (sessionId: string): Promise<{ ok: true }> => ipcRenderer.invoke('chat:mark-read', sessionId),
    /** 手机等别的设备改了对话（看过 / 删除 / 归档 / 改模型）；返回取消订阅函数 */
    onRemoteChange: (cb: (c: ChatRemoteChange) => void): (() => void) => {
      const listener = (_e: unknown, c: ChatRemoteChange): void => cb(c)
      ipcRenderer.on('chat:remote-change', listener)
      return () => ipcRenderer.removeListener('chat:remote-change', listener)
    }
  },
  /** 集成终端：列出已装 shell、建 PTY、写输入、改尺寸、销毁；订阅数据/退出事件。 */
  terminal: {
    /** 本机可用 shell 清单（PowerShell / cmd / Git Bash / pwsh 等，按平台探测） */
    listShells: (): Promise<ShellProfile[]> => ipcRenderer.invoke('terminal:list-shells'),
    create: (opts: TerminalCreateOptions): Promise<{ id: string }> =>
      ipcRenderer.invoke('terminal:create', opts),
    write: (id: string, data: string): void => ipcRenderer.send('terminal:input', id, data),
    resize: (id: string, cols: number, rows: number): void =>
      ipcRenderer.send('terminal:resize', id, cols, rows),
    dispose: (id: string): void => ipcRenderer.send('terminal:dispose', id),
    /** 订阅 terminal:data，返回取消订阅函数 */
    onData: (cb: (payload: TerminalDataPayload) => void): (() => void) => {
      const listener = (_e: unknown, payload: TerminalDataPayload): void => cb(payload)
      ipcRenderer.on('terminal:data', listener)
      return () => ipcRenderer.removeListener('terminal:data', listener)
    },
    /** 订阅 terminal:exit，返回取消订阅函数 */
    onExit: (cb: (payload: TerminalExitPayload) => void): (() => void) => {
      const listener = (_e: unknown, payload: TerminalExitPayload): void => cb(payload)
      ipcRenderer.on('terminal:exit', listener)
      return () => ipcRenderer.removeListener('terminal:exit', listener)
    }
  },
  /**
   * Git 源代码管理（调用系统 git，对标 VS Code）。
   * 凭据全交系统 git / 凭据管理器——此处**无任何凭据相关方法**。
   * 所有涉及仓库的方法都收 `dir`（受信项目根），主进程先 assertInside 校验。
   */
  git: {
    /** git 是否可用（定位成功 + --version 跑通） */
    available: (): Promise<GitAvailable> => ipcRenderer.invoke('git:available'),
    /** 完整状态（分支 / upstream / ahead-behind / 分组文件） */
    status: (dir: string): Promise<GitStatus> => ipcRenderer.invoke('git:status', dir),
    /** 文件级 diff（staged=index↔HEAD；否则 worktree↔index；untracked=读全文件当新增） */
    diff: (
      dir: string,
      path: string,
      opts: { staged?: boolean; untracked?: boolean }
    ): Promise<GitDiffLine[]> => ipcRenderer.invoke('git:diff', dir, path, opts),
    stage: (dir: string, paths: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:stage', dir, paths),
    unstage: (dir: string, paths: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:unstage', dir, paths),
    /** 丢弃（破坏性，UI 先确认）：tracked→checkout HEAD 还原；untracked→删文件 */
    discard: (dir: string, tracked: string[], untracked: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:discard', dir, tracked, untracked),
    commit: (dir: string, message: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:commit', dir, message),
    /** 设置身份（identity-needed 后回写；global 决定 --global/--local） */
    setConfig: (dir: string, name: string, email: string, global: boolean): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:set-config', dir, name, email, global),
    branches: (dir: string): Promise<GitBranch[]> => ipcRenderer.invoke('git:branches', dir),
    checkout: (dir: string, ref: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:checkout', dir, ref),
    createBranch: (dir: string, name: string, checkout: boolean): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:create-branch', dir, name, checkout),
    /** 检出远程分支为本地跟踪分支（checkout --track origin/x） */
    checkoutRemote: (dir: string, remoteRef: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:checkout-remote', dir, remoteRef),
    /** 合并 ref 到当前分支；冲突回 reason=conflict */
    merge: (dir: string, ref: string): Promise<GitOpResult> => ipcRenderer.invoke('git:merge', dir, ref),
    mergeAbort: (dir: string): Promise<GitOpResult> => ipcRenderer.invoke('git:merge-abort', dir),
    /** 删除本地分支；未合并时回 reason=unmerged + count，UI 确认后 force=true 强删 */
    deleteBranch: (dir: string, name: string, force: boolean): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:delete-branch', dir, name, force),
    renameBranch: (dir: string, oldName: string, newName: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:rename-branch', dir, oldName, newName),
    /** 删除远程分支（破坏性，UI 先确认） */
    deleteRemoteBranch: (dir: string, remote: string, branch: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:delete-remote-branch', dir, remote, branch),
    log: (dir: string, depth?: number): Promise<GitCommit[]> =>
      ipcRenderer.invoke('git:log', dir, depth),
    init: (dir: string): Promise<GitOpResult> => ipcRenderer.invoke('git:init', dir),
    fetch: (dir: string): Promise<GitOpResult> => ipcRenderer.invoke('git:fetch', dir),
    pull: (dir: string): Promise<GitOpResult> => ipcRenderer.invoke('git:pull', dir),
    /** 推送（无 upstream 时传 branch 触发 -u origin <branch> 首推，否则传 null） */
    push: (dir: string, setUpstreamBranch: string | null): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:push', dir, setUpstreamBranch),
    /**
     * AI 生成提交信息：把「将要提交」的 diff 交模型生成（密钥在主进程解密，不经渲染层）；locale 跟随界面语言。
     * 带 reqId 时边生成边经 onCommitMessageDelta 推送原始片段，并可用 cancelCommitMessage 中断。
     */
    generateCommitMessage: (
      dir: string,
      model: GitGenModel,
      locale: GitGenLocale,
      reqId?: string
    ): Promise<GitGenerateResult> =>
      ipcRenderer.invoke('git:generate-commit-message', dir, model, locale, reqId),
    /** 中断 reqId 对应的生成（已结束则无操作） */
    cancelCommitMessage: (reqId: string): Promise<boolean> =>
      ipcRenderer.invoke('git:cancel-commit-message', reqId),
    /** 订阅生成中的原始文本片段，返回取消订阅函数 */
    onCommitMessageDelta: (cb: (reqId: string, text: string) => void): (() => void) => {
      const listener = (_e: unknown, reqId: string, text: string): void => cb(reqId, text)
      ipcRenderer.on('git:commit-gen-delta', listener)
      return () => ipcRenderer.removeListener('git:commit-gen-delta', listener)
    }
  },
  /**
   * 定时任务 / 自动任务（全局 ~/.deva/tasks.json）：列出 / 读取 / 创建 / 更新 / 删除 / 启停 / 立即运行。
   * 创建时批准、执行时零交互——授权信封在任务创建时议定，触发执行不再弹任何确认。
   */
  tasks: {
    list: (): Promise<TaskRecord[]> => ipcRenderer.invoke('tasks:list'),
    get: (id: string): Promise<TaskRecord | null> => ipcRenderer.invoke('tasks:get', id),
    create: (input: TaskCreateInput): Promise<CreateTaskResult> =>
      ipcRenderer.invoke('tasks:create', input),
    update: (input: TaskUpdateInput): Promise<TaskRecord | null> =>
      ipcRenderer.invoke('tasks:update', input),
    remove: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('tasks:delete', id),
    setStatus: (id: string, status: TaskStatus): Promise<TaskRecord | null> =>
      ipcRenderer.invoke('tasks:set-status', id, status),
    /** 「完成后通知本对话」开关：开 = 绑定创建它的对话，关 = 独立运行。 */
    /**
     * 立即运行（委托调度器串行队列；调度器未就绪则 ok:false）。
     * 同一任务已在运行 / 排队时不重复入队，返回 ok:true + already。
     */
    runNow: (
      id: string
    ): Promise<{ ok: boolean; reason?: string; already?: 'running' | 'queued' }> =>
      ipcRenderer.invoke('tasks:run-now', id),
    /**
     * 校验日程并返回人读摘要 + 下次触发（确认名片实时预览，只读不建任务）。
     * `allowPast`：任务列表/详情展示已创建任务时传 true——一次性时间虽已过但日程合法则回落人读摘要，
     * 不把「已完成」误标为「日程无效」（名片编辑态省略，默认严格：过期即报错）。
     */
    preview: (
      schedule: TaskSchedule,
      locale: 'zh-CN' | 'en',
      allowPast?: boolean
    ): Promise<PreviewScheduleResult> =>
      ipcRenderer.invoke('tasks:preview', schedule, locale, allowPast === true),
    /** 订阅 tasks:changed 全量广播，返回取消订阅函数（仿 mcp.onStatus）。 */
    onChanged: (cb: (tasks: TaskRecord[]) => void): (() => void) => {
      const listener = (_e: unknown, tasks: TaskRecord[]): void => cb(tasks)
      ipcRenderer.on('tasks:changed', listener)
      return () => ipcRenderer.removeListener('tasks:changed', listener)
    },
    /**
     * 订阅 tasks:navigate 导航意图，返回取消订阅函数。
     * 主进程发起：通知点击带 `{sessionId}`（打开定时任务独占会话 / 刚回复完的对话）；托盘「定时任务概览」带 `{pane:'tasks'}`（切到 Tasks 标签）。
     */
    onNavigate: (cb: (payload: { sessionId?: string; pane?: 'tasks' }) => void): (() => void) => {
      const listener = (_e: unknown, payload: { sessionId?: string; pane?: 'tasks' }): void =>
        cb(payload)
      ipcRenderer.on('tasks:navigate', listener)
      return () => ipcRenderer.removeListener('tasks:navigate', listener)
    }
  },
  /**
   * 系统剪贴板纯文本读写（走主进程原生 clipboard）。
   * sandbox 下 navigator.clipboard.readText 不可靠，故读/写统一走这里。
   */
  clipboard: {
    readText: (): Promise<string> => ipcRenderer.invoke('clipboard:read-text'),
    writeText: (text: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('clipboard:write-text', text)
  },
  /**
   * 交付卡（present_files）。只传对话 id + 调用 id + 序号：路径由主进程从该对话历史里那次调用取，
   * 只能作用于模型交付给用户的文件。
   */
  deliverables: {
    inspect: (sessionId: string, toolUseId: string): Promise<DeliverableInfo[]> =>
      ipcRenderer.invoke('deliverables:inspect', sessionId, toolUseId),
    /** 系统缩略图（取不到回落文件图标）的 data URL；文件不存在等返回 null。 */
    thumbnail: (sessionId: string, toolUseId: string, index: number): Promise<string | null> =>
      ipcRenderer.invoke('deliverables:thumbnail', sessionId, toolUseId, index),
    /** 用默认应用打开（仅成品类扩展名，见 DeliverableInfo.openable）。 */
    open: (sessionId: string, toolUseId: string, index: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('deliverables:open', sessionId, toolUseId, index),
    /** 在系统文件管理器中显示并选中该文件。 */
    reveal: (sessionId: string, toolUseId: string, index: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('deliverables:reveal', sessionId, toolUseId, index)
  },
  /** 角色的默认工作区（没挂载工作区时的落点，见 main/services/role-home.ts）：角色编辑页用。 */
  workspace: {
    /** 角色的默认工作区路径（还没写过文件时 exists 为 false）。 */
    roleHome: (personaId: string): Promise<{ path: string; exists: boolean }> =>
      ipcRenderer.invoke('workspace:role-home', personaId)
  },
  /**
   * 检查更新（设置 → 关于）。状态由主进程持有，经 onState 推送；check / download / install 只负责触发。
   * download：Windows exe 安装的在应用内下载，其余在浏览器里打开安装包直链。
   */
  /**
   * 内置浏览器（Deva 操作网页用）。主窗口输入框上方的胶囊与「Deva 浏览器」窗口的外框共用：状态经 onState 推送；
   * 窗口收起时网页在屏幕外继续运行。
   */
  browser: {
    getState: (): Promise<BrowserUiState> => ipcRenderer.invoke('browser:state'),
    /** 外框界面载入完成，拉一次状态。 */
    ready: (): Promise<BrowserUiState> => ipcRenderer.invoke('browser:ready'),
    onState: (cb: (state: BrowserUiState) => void): (() => void) => {
      const listener = (_e: unknown, state: BrowserUiState): void => cb(state)
      ipcRenderer.on('browser:state', listener)
      return () => ipcRenderer.removeListener('browser:state', listener)
    },
    /** 展开窗口：切到指定标签，或某个对话的当前标签。 */
    open: (opts: { tab?: string; sessionId?: string } = {}): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:open', opts),
    /** 收起到胶囊（网页继续在后台运行）。 */
    dock: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:dock'),
    /** 关闭某对话打开的全部网页（正等用户操作时不关，返回 ok:false）。 */
    closeSession: (sessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:close-session', sessionId),
    /** 胶囊预览卡「固定」着看哪个标签（null = 没固定）：用户正在看，Deva 关不掉、闲置也不回收。 */
    setPreviewPinned: (tab: string | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:preview-pinned', tab),
    /** 预览卡开始显示某个标签的实时画面（同一时间只推一个标签）；帧经 onLiveFrame 到达。 */
    liveStart: (tab: string): Promise<boolean> => ipcRenderer.invoke('browser:live-start', tab),
    liveStop: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:live-stop'),
    onLiveFrame: (cb: (frame: BrowserLiveFrame) => void): (() => void) => {
      const listener = (_e: unknown, frame: BrowserLiveFrame): void => cb(frame)
      ipcRenderer.on('browser:live-frame', listener)
      return () => ipcRenderer.removeListener('browser:live-frame', listener)
    },
    pin: (on: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:pin', on),
    activate: (tab: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:activate', tab),
    closeTab: (tab: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:close-tab', tab),
    nav: (tab: string, what: 'back' | 'forward' | 'reload' | 'stop'): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:nav', tab, what),
    /**
     * 标签条「⋯」的系统菜单（前进 / 刷新 / 复制链接 / 在系统浏览器中打开），弹在窗口内坐标 at；菜单关闭后才返回。
     * labels 是各项文案（forward、reload、stopLoading、copyLink、openExternal），由外框按界面语言传入。
     */
    menu: (tab: string, labels: Record<string, string>, at: { x: number; y: number }): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:menu', tab, labels, at),
    /** 网页当前画面的缩略图（data URL，宽 480）；取不到返回 null。 */
    thumbnail: (tab: string): Promise<string | null> => ipcRenderer.invoke('browser:thumbnail', tab),
    /** 等用户操作时的「完成，继续」/「跳过」。 */
    handoff: (sessionId: string, answer: 'done' | 'skip'): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:handoff', sessionId, answer),
    /** 停止该对话正在进行的回合。 */
    stop: (sessionId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:stop', sessionId)
  },
  update: {
    getState: (): Promise<UpdateState> => ipcRenderer.invoke('update:get-state'),
    check: (): Promise<void> => ipcRenderer.invoke('update:check'),
    download: (): Promise<void> => ipcRenderer.invoke('update:download'),
    install: (): Promise<void> => ipcRenderer.invoke('update:install'),
    onState: (cb: (state: UpdateState) => void): (() => void) => {
      const listener = (_e: unknown, state: UpdateState): void => cb(state)
      ipcRenderer.on('update:state', listener)
      return () => ipcRenderer.removeListener('update:state', listener)
    }
  },
  /** 远程通道 / 手机端（飞书、Telegram 等 IM 机器人）。密钥只写不读。 */
  remote: {
    getState: (): Promise<RemoteState> => ipcRenderer.invoke('remote:get-state'),
    /** 开始扫码创建机器人：返回二维码（data URL）；结果经 onScan 推回。Telegram 需带 @BotFather 给的 Token。 */
    scanStart: (
      platform: BotPlatform,
      opts?: { token?: string }
    ): Promise<
      | { ok: true; scanId: string; qr: string; link?: string; userCode?: string; expiresAt: number }
      | { ok: false; error: string }
    > => ipcRenderer.invoke('remote:scan-start', platform, opts),
    scanCancel: (scanId: string): Promise<{ ok: true }> => ipcRenderer.invoke('remote:scan-cancel', scanId),
    setEnabled: (id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('remote:set-enabled', id, enabled),
    setReplyMode: (id: string, mode: BotReplyMode): Promise<{ ok: true }> =>
      ipcRenderer.invoke('remote:set-reply-mode', id, mode),
    setScope: (id: string, scope: BotReplyScope): Promise<{ ok: true }> =>
      ipcRenderer.invoke('remote:set-scope', id, scope),
    deleteBot: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('remote:delete-bot', id),
    pairCode: (id: string): Promise<{ code: string; expiresAt: number }> =>
      ipcRenderer.invoke('remote:pair-code', id),
    pairCancel: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('remote:pair-cancel', id),
    removeUser: (id: string, userId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('remote:remove-user', id, userId),
    onChanged: (cb: (state: RemoteState) => void): (() => void) => {
      const listener = (_e: unknown, state: RemoteState): void => cb(state)
      ipcRenderer.on('remote:changed', listener)
      return () => ipcRenderer.removeListener('remote:changed', listener)
    },
    onScan: (cb: (ev: BotScanEvent) => void): (() => void) => {
      const listener = (_e: unknown, ev: BotScanEvent): void => cb(ev)
      ipcRenderer.on('remote:scan', listener)
      return () => ipcRenderer.removeListener('remote:scan', listener)
    }
  },
  /**
   * 跨会话洞察页（左栏「洞察」tab）。
   * 两条分开：首屏要的（会话列表 / KPI / 7 天柱 / 8 周热力图 / 工具排行）走 overview；
   * 要额外读 messages 与压缩分片的技能 / 命令统计走 tallies，滚到那块再拉。
   */
  insight: {
    overview: (): Promise<InsightOverview> => ipcRenderer.invoke('insight:overview'),
    tallies: (): Promise<InsightTallies> => ipcRenderer.invoke('insight:tallies'),
    /** 记忆联想日志（洞察页 → 记忆联想页签）：读 <DEVA_HOME>/data/memory-assoc.jsonl 最近 limit 行。 */
    assocLog: (limit?: number): Promise<AssocLogPayload> => ipcRenderer.invoke('insight:assocLog', limit),
    /** 写一条人工标注（准 / 不准）到 memory-assoc-labels.jsonl。 */
    assocLabel: (label: Omit<AssocLabel, 'ts'> & { ts?: number }): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('insight:assocLabel', label)
  },
  /** Deva 手机版（「手机」面板里，用户添加后才有，最多一个）。 */
  phone: {
    getState: (): Promise<PhoneState> => ipcRenderer.invoke('phone:get-state'),
    /** 添加 Deva 手机版（默认没有，最多一个；已有就返回现状）。 */
    add: (): Promise<PhoneState> => ipcRenderer.invoke('phone:add'),
    /** 删除 Deva 手机版：已连接的手机全部断开。 */
    remove: (): Promise<PhoneState> => ipcRenderer.invoke('phone:remove'),
    setEnabled: (enabled: boolean): Promise<PhoneState> => ipcRenderer.invoke('phone:set-enabled', enabled),
    /** 重连出错的通道（不等自动重试）。 */
    retry: (): Promise<{ ok: true }> => ipcRenderer.invoke('phone:retry'),
    /** 新的配对二维码（一次性票据，2 分钟有效）：via = 扫码后手机走哪条路，对应的通道随之开启。 */
    qr: (via: PhoneVia): Promise<PhoneQrResult> => ipcRenderer.invoke('phone:qr', via),
    /** 网页版的一次性链接（复制链接；10 分钟内有效）。 */
    link: (via: PhoneVia): Promise<PhoneLinkResult> => ipcRenderer.invoke('phone:link', via),
    /** 二维码收起：作废还挂着的配对票据。 */
    qrCancel: (): Promise<{ ok: true }> => ipcRenderer.invoke('phone:qr-cancel'),
    removeDevice: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('phone:remove-device', id),
    onChanged: (cb: (state: PhoneState) => void): (() => void) => {
      const listener = (_e: unknown, state: PhoneState): void => cb(state)
      ipcRenderer.on('phone:changed', listener)
      return () => ipcRenderer.removeListener('phone:changed', listener)
    },
    onPaired: (cb: (ev: PhonePairedEvent) => void): (() => void) => {
      const listener = (_e: unknown, ev: PhonePairedEvent): void => cb(ev)
      ipcRenderer.on('phone:paired', listener)
      return () => ipcRenderer.removeListener('phone:paired', listener)
    }
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('deva', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (仅在未启用隔离的回退场景)
  window.deva = api
}

export type DevaApi = typeof api
