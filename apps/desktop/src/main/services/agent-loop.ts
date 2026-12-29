/**
 * agent 循环：调模型、执行工具、回灌结果，直到模型收尾；中途的提问 / 计划审阅 / 挂载请求在这里等用户回应。
 */
import type { AskQuestion, ChatModelConfig } from '../../shared/chat-protocol'
import { randomUUID } from 'node:crypto'
import { streamChat } from '../providers'
import {
  type BrokenCallCause,
  type ContentPart,
  type EffortLevel,
  type Message,
  type StopReason,
  type ToolSpec
} from '../providers/types'
import { OUTPUT_BUDGET_SAFE, OUTPUT_BUDGET_WIDE, type ContextOverflow } from '../../shared/context'
import { REPEAT_STOP, REPEAT_WARN } from '../../shared/limits'
import {
  executeTool,
  isMcpTool,
  toolCategory,
  type ToolContext,
  type ToolResult
} from './tools'
import { enabledSkillSummaries, loadSkillInstructionsByName } from './skills'
import {
  attachListing,
  memberListingPart,
  memoryListingPart,
  skillListingPart,
  type MemberListingItem
} from './listing'
import {
  TOOL_SEARCH,
  USAGE_SUMMARY,
  runToolSearch,
  searchedNames,
  skillToolUsages,
  unknownUsages,
  usageGateResult,
  usageListingPart
} from './tool-search'
import { DEFERRED_MEMBER_TOOLS, MAIN_MEMBER_TOOLS, MEMBER_SIDE_TOOLS } from './members'
import {
  PARALLEL_READ_TOOLS,
  SUBAGENT_EXCLUDED
} from './tool-catalog'
import { getSubagentMeta } from './subagent-store'
import { runSubagentCall, runsInBackground } from './subagent-run'
import {
  modelOverrides
} from './model-resolve'
import { sealedDecision } from './sealed'
import { HANDOFF_TOOL, stubLongInforms } from './handoff'
import { dispatchMcpTool } from './mcp'
import { getConfig } from './config'
import {
  getSession
} from './chat-store'
import { trimHistoryImages } from './image-trim'
import { isEn } from '../locale'
import { type Recorder, type WriteSnap } from './checkpoints'
import {
  compactionWorthRetry,
  insertText,
  modelMessages,
  needsCompactionMidTurn,
  rememberContextLimit,
  rememberOutputBudget,
  stripThinkingBeforeLap
} from './compaction'
import { trailingRepetition, watchRepetition } from './repetition'
import { parseAskQuestions } from './ask-questions'
import {
  MAX_RECONNECT,
  RECONNECT_MAX_DELAY_MS,
  outputBudgetRejected,
  wantedOutputBudget,
  outputBudgetKey,
  outputBudget,
  effortRejected,
  effortKey,
  sentEffort,
  truncatedNudge,
  stepLimitNudge,
  repeatReminder,
  repeatStopNudge,
  degenerateMessage,
  callFingerprint,
  EMPTY_NUDGE,
  MAX_TRUNCATED_STREAK,
  truncatedCallInput,
  BROKEN_CALL_LABEL,
  truncatedCallResult,
  delay
} from './loop-support'
import {
  type PlanVerdict,
  pendingAsk,
  pendingPlan,
  pendingMount,
  timedWait,
  genId,
  emit,
  notifyPending
} from './chat-state'
import { insertAttachmentChips, plainTaskText, subagentDisplayArgs } from './chat-display'
import type { InsertDelivery } from './chat-inserts'
import { skillDirNote } from './chat-prompts'
import { assocPartFor } from './memory-assoc'
import { type MemberToolResult } from './chat-members'
import { baseDir } from './role-home'
import { MOUNT_TOOL, runMountTool } from './workspace-mount'

/** 一次模型用量的附加上下文（见 onUsage 的第四个参数）。**纯观测，不参与任何判定**。 */
export interface UsageMeta {
  /** 本次请求在回合内的步号（1 起）。 */
  step: number
  /** 本次生成 token。 */
  output: number
  /** 本步解码速度（token/秒）；短跨度时退化成整步平均，仍算不出则缺省。 */
  tps?: number
  /** 首字延迟（毫秒）；本步没有内容增量时缺省。 */
  ttft?: number
  /** 本步耗时（发出请求 → 收到用量）。 */
  stepMs: number
}

/** runAgentLoop 的入参：主轮与子智能体共用同一套编排逻辑，仅参数不同。 */
interface AgentLoopArgs {
  turnId: string
  sessionId: string
  /** 对话历史（原地追加 assistant / tool_result）。 */
  history: Message[]
  /** 系统提示词（本轮定格，逐步复用同一字符串）。 */
  system: string
  /** 本轮可用工具表（内置 + 动态 skill / MCP / run_subagent）。 */
  tools: ToolSpec[]
  /**
   * 本对话的角色（未绑定 = 默认角色）：技能清单、skill 工具与新派子智能体的 MCP 工具表都只取对该角色开放的
   * （见 ext-roles.ts）。子智能体跟随父轮。
   */
  personaId: string
  /** 模型配置（adapter / provider / baseURL / model）。 */
  model: ChatModelConfig
  /** 思考等级（缺省 = 'default'，不发思考参数）。子智能体跟随父轮。 */
  effort?: EffortLevel
  /** 工具执行上下文（workspaceRoot + 取消信号）。 */
  ctx: ToolContext
  /** 取消控制器：其 signal 贯穿流式与工具执行。 */
  controller: AbortController
  /**
   * 步数上限（缺省 = 不设上限）。只有定时任务传（TASK_MAX_STEPS）：走满这么多步后再给一次收尾请求——
   * 注入 stepLimitNudge、本步的工具调用一律不执行，随即以 'step_limit' 结束。
   */
  maxSteps?: number
  /** 递归深度：0=主轮，1=子智能体（限制再派生；Phase 4 用）。 */
  depth: number
  /**
   * 是否交互式执行。true=常规对话（走权限闸门，可弹确认 / ask_user / exit_plan）；
   * false=定时任务密封无头执行（改走 sealedDecision 纯策略，全程零弹窗、绝不挂起）。
   * 既有调用方一律传 true；仅 runScheduledTurn 传 false。
   */
  interactive: boolean
  /** 是否允许 ask_user 单选问询（主轮 true；子轮 false）。 */
  allowAskUser: boolean
  /** 是否允许派生子智能体（主轮 true；子轮 false，杜绝子派生子；Phase 4 用）。 */
  allowSubagents: boolean
  /** 子智能体显示名（depth>0 时随事件下发，供渲染层折叠 Task 卡；主轮 undefined）。 */
  agentName?: string
  /**
   * 派生本子智能体的那次 run_subagent 调用 id（depth>0 时随事件下发）。
   * 渲染层据此把嵌套事件归入**正确的那张** Task 卡——并行派发时这是唯一可靠依据。
   */
  parentToolId?: string
  /**
   * 后台运行的子智能体（见 subagent-run.ts 的 runsInBackground）：其事件盖上 bg 戳、以空 turnId 发出——它不属于任何回合，
   * 渲染层据此按 parent 在全部消息里找那张 Task 卡，而不是拼进当前流式的那条气泡。
   */
  background?: boolean
  /**
   * 取走本会话待投递的后台任务通知（见 pendingNotices）：每步工具结果回灌前调用，有则作为一段文本附在
   * 工具结果之后，模型下一步即可看到。仅主轮传入。
   */
  takeNotices?: () => string | null
  /**
   * 取走本会话待送达的插入消息（见 pendingInserts），返回合并后的原文与附件内容块（没有则 null，见
   * chat-inserts.ts）：每步工具结果回灌前、取完通知之后调用，有则附在最后（附件在前、原文在后），并发 insert 事件。
   * 仅主轮传入。
   */
  takeInserts?: () => Promise<InsertDelivery | null>
  /**
   * 本轮次起点在 `history` 里的下标（给「轮次内保留思考」划边界，见 model-view.ts 的 lapStartOf）。
   * 传函数而不是数字：轮中压缩会往 history 中间插摘要、下标会变，每步现算才准。
   * 缺省 = 不划边界（整个视图都算轮次内）。
   */
  lapStart?: () => number
  /**
   * 每收到一次真实用量即回调（主轮据此持久化 lastInputTokens 作压缩触发依据，并追加逐请求记录）。
   * input 为**总提示 token**（含缓存命中/写入）；cacheRead/cacheWrite 仅供观测，不参与任何判定。
   *
   * 第四个参数是本步的附加上下文（**可选、只为观测**）：步号、输出量、tps/ttft、本步耗时。
   * 为什么不在别处算：tps/ttft/stepMs 只有这里能同时拿到（首字时刻、步起点、用量到达时刻都在本作用域），
   * 出去之后就只能凭猜测，那正是「tok/s 算成 93143」那类事故的来源。
   */
  onUsage?: (input: number, cacheRead: number, cacheWrite: number, meta?: UsageMeta) => void
  /**
   * ask_user 得到答复即回调（主轮据此把答案存入 StoredSession.asks 边车，供重开还原问答卡）。
   * answers=null 表示取消/中止。仅主轮传入；子轮无 ask_user，且不得污染父轮边车。
   */
  onAskAnswered?: (toolUseId: string, answers: string[] | null) => void
  /**
   * 工具执行产出一行摘要即回调（主轮据此把摘要存入 StoredSession.summaries 边车，供重开还原工具卡摘要）。
   * 仅主轮传入；子轮工具不得写入父轮边车。
   */
  onToolSummary?: (toolUseId: string, summary: string) => void
  /**
   * exit_plan 得到用户决定即回调（主轮据此把决定存入 StoredSession.plans 边车，供重开还原计划卡）。
   * decision=null 表示取消/中止；feedback = 继续完善时附的回复。仅主轮传入。
   */
  onPlanDecided?: (
    toolUseId: string,
    decision: 'approve' | 'keep' | 'ignore' | null,
    feedback?: string
  ) => void
  /**
   * todo_write 执行：写入会话的待办清单边车并推送进度，返回回灌给模型的结果。仅主轮传入；
   * 缺省（子智能体 / 定时任务，工具集本就不含它）时按幻觉调用回指导性错误。
   */
  onTodoWrite?: (toolUseId: string, input: unknown) => { content: string; isError: boolean }
  /**
   * 文件检查点记录器（供回滚）：写入类工具执行前后、run_command 执行后调用。主轮创建、透传给子轮
   * （子轮的写入归到父级 run_subagent 的 id，随父轮一起回滚）；定时任务不传（v1 不记录）。
   */
  recorder?: Recorder
  /**
   * 每落地一步（助手消息 / 工具结果）即回调：调用方据此逐步落盘，而不是等整轮结束才写一次——
   * 一轮可能跑很久（长命令、多步工具），期间崩溃 / 强退会让这一轮已产出的内容全部丢失。
   * 仅主轮与定时任务传入；子轮历史是隔离的临时数组，不落盘。
   */
  onStep?: () => void
  /**
   * 一轮进行中的上下文压缩（对标 Claude Code：每次请求模型前都检查，长任务跑到一半也会自动压，
   * 不必等到下一轮开头——一轮里连跑几十步工具，那时早已撑爆窗口）。循环从第 2 步起、每步请求前
   * 判定接近窗口即调用；实现方须**就地**改写 history（不得重新赋值），返回是否真的压缩了。
   * 仅主轮与定时任务传入；子轮历史是隔离的临时数组，不做压缩（上下文撑满时以出错收场，结论照常交回）。
   */
  compact?: () => Promise<boolean>
  /**
   * 本对话的项目成员名单（见 members.ts）：每步请求前与历史里已告知的比对，有变化即随消息下发（同技能清单）。
   * 仅主对话的主轮传入（工具表带着 member_send 时）。
   */
  listMembers?: () => MemberListingItem[]
  /**
   * 成员相关工具的执行（主对话：create_member / member_send / member_stop；成员会话：read_main / report_to_main / reply_task）。
   * 不过权限闸门——它们只改会话属性、起后台回合或读主对话正文。未传则按不可用处理。
   */
  memberTool?: (tc: { id: string; name: string; args: unknown }) => Promise<MemberToolResult>
  /**
   * 本会话的自动压缩触发比例覆盖（0～1，见 StoredSession.compactRatio）。轮中判定的比例口径必须与轮前
   * （needsCompaction）一致，否则「面板显示 80% 却按 75% 压」；缺省 = 按全局 / 窗口算。
   */
  compactRatio?: number
}

/** 工具循环里一步中的一次调用（参数残缺的另带 truncated / cause，见 tool_call_truncated）。 */
type StepToolCall = {
  id: string
  name: string
  args: unknown
  truncated?: number
  cause?: BrokenCallCause
  /** 思考签名（见 providers/types.ts 的 ToolUsePart.signature）：随调用落进历史，回放时带回。 */
  signature?: string
}

/** 在闸门前就地处理的工具调用的结果（见 buildLoopTools 与 runStepTools 的 deliver）。 */
interface LoopToolOutcome {
  /** 回灌给模型的 tool_result 正文。 */
  content: string
  isError: boolean
  /** 随结果告知模型的清单记录（按需加载工具的用法、成员名单等，见 listing.ts）。 */
  listing?: Extract<ContentPart, { type: 'tool_result' }>['listing']
  /** 界面上这一步的摘要；name 缺省为本次调用的工具名。不给 = 不发 tool_result 事件。 */
  shown?: { summary: string; isError: boolean; name?: string }
}

/** runAgentLoop 的返回值（见其注释）。 */
type LoopResult = {
  text: string
  stopReason: StopReason
  errorMessage?: string
}

/**
 * runAgentLoop 一次运行的上下文：入参、由入参派生的定值与跨步累计的状态。循环的各阶段（streamModelStep /
 * commitStep / runStepTools 等）与子智能体派发（subagent-run.ts）共用它；跨步状态一律读写这里的字段。
 */
export interface LoopRun {
  args: AgentLoopArgs
  /** 子智能体事件的戳（主轮 undefined），见 runAgentLoop。 */
  evMeta: { depth: number; agent?: string; parent?: string; bg?: true } | undefined
  /** 是否子智能体（depth>0）：其流式噪声不进主对话流，见 runAgentLoop。 */
  isSub: boolean
  /** 是否随消息下发技能清单 / 记忆条目，见 runAgentLoop。 */
  listsSkills: boolean
  listsMemory: boolean
  /** 本轮工具表里的工具名。 */
  offeredTools: Set<string>
  hasTool: (n: string) => boolean
  // 最近一步的助手正文；作为子智能体回传父轮的「结论」（主轮不使用返回值）。
  finalText: string
  // 致命错误 / 重连耗尽时的错误文案：随返回值上交，供父轮子智能体结论回落与红框持久化。
  errorMessage: string | undefined
  // 最近一次请求的真实总输入 token，及该请求发出时的历史长度：供轮中压缩判定
  // （之后追加的助手输出 / 工具结果不在读数里，由判定函数另行估算补上）。
  usedInput: number
  usedAt: number
  // 连续被截断的步数（见 MAX_TRUNCATED_STREAK）：工具参数残缺与「只思考 / 半截正文」截断共用。
  truncatedStreak: number
  // 本轮已因上下文超限强制压缩重试过（每轮至多一次：压完仍超限说明单步就装不下，再试无益）。
  contextRetried: boolean
  // 本轮已因回复复读丢弃重试过一步（每轮至多一次：重试仍复读说明模型已退化，再试无益，见自愈⑤）。
  repetitionRetried: boolean
  // 本轮已追问过一次空回合（至多一次，仍为空才交还用户并显示「空回合」）。
  emptyNudged: boolean
  // 本次循环是否已产出过可见内容（正文或工具调用）：空回合追问只针对「从头到尾什么都没有」。
  producedVisible: boolean
  // 原地打转计数（见 shared/limits.ts）：最近一次调用的指纹及其连续次数，跨步累计，任一处不同即重来。
  repeat: { key: string; count: number; tool: string }
  // 已打转到 REPEAT_STOP 次的那次调用：非空即下一步改发收尾请求。
  stuckOn: { tool: string; count: number } | null
}

/** 一步模型请求的产出，见 streamModelStep。 */
interface ModelStep {
  assistantText: string
  /** 本步的思考过程原文（随 assistant 消息落盘在 text 块的 `thinking` 字段上，供「轮次内保留思考」回传）。 */
  thinkingText?: string
  toolCalls: StepToolCall[]
  stopReason: StopReason
  /** 本步被中止 / 出错打断（而非干净结束），见 commitStep。 */
  interrupted: 'aborted' | 'error' | 'degenerate' | null
  /** 发请求前定格的、用法还不在上下文里的按需加载工具。 */
  pendingUsage: Set<string>
  /** 这次调用是否因没查用法被拦下（发 tool_call 事件与工具循环里的拦截共用这一判定）。 */
  usageGated: (name: string) => boolean
}

/** 抛出一个或多个问题、暂停循环等用户一次性作答（不过权限闸门，恒放行执行）。 */
function askUser(
  turnId: string,
  sessionId: string,
  questions: AskQuestion[]
): Promise<string[] | null> {
  const key = genId('ask')
  emit(turnId, sessionId, { type: 'ask_user', key, questions })
  notifyPending(turnId, sessionId, { kind: 'ask', questions: questions.map((q) => q.question) })
  return timedWait(
    turnId,
    new Promise((resolve) => pendingAsk.set(key, { resolve, turnId, sessionId })),
    'ask_user'
  )
}

/**
 * 提交计划、暂停循环等用户批准（不过权限闸门）。返回 'approve'（批准，直接按计划执行）/
 * 'keep'（继续完善，可附回复）/ 'ignore'（忽略）/ null（取消/中止）。批准本身不授予任何能力——仅让循环继续。
 */
function reviewPlan(
  turnId: string,
  sessionId: string,
  plan: string
): Promise<PlanVerdict | null> {
  const key = genId('plan')
  emit(turnId, sessionId, { type: 'plan_review', key, plan })
  notifyPending(turnId, sessionId, { kind: 'plan' })
  return timedWait(
    turnId,
    new Promise((resolve) => pendingPlan.set(key, { resolve, turnId, sessionId })),
    'plan'
  )
}

/**
 * 请求用户挂载工作区（mount_workspace）或为成员选文件夹（create_member 的 pick_folder）、暂停循环等其处置。
 * 返回已选目录的绝对路径，或 null（暂不挂载/取消/中止）。路径**只可能**来自用户的选择（系统目录对话框，或
 * 卡片里列出的、用户自己挂过的文件夹）：这里既不接受模型给的目录、也不替用户预选，故它不是一条能被模型诱导的
 * 提权通道。question = 卡片上的问句（模型给的，可空）。
 */
export function requestMount(
  turnId: string,
  sessionId: string,
  question: string,
  member?: string
): Promise<string | null> {
  const key = genId('mount')
  emit(turnId, sessionId, {
    type: 'mount_request',
    key,
    ...(question ? { question } : {}),
    ...(member ? { member } : {})
  })
  notifyPending(turnId, sessionId, { kind: 'mount' })
  return timedWait(
    turnId,
    new Promise((resolve) => pendingMount.set(key, { resolve, turnId, sessionId })),
    'mount'
  )
}

/**
 * Agent 编排核心：单步流式 → 收集工具调用 → 过权限闸门 → 执行 → 结果回灌 → 继续。
 * 主轮与子智能体共用此逻辑；**不发终态 `done`**，仅返回 `{text, stopReason}` 交调用方处置
 * （主轮由 runTurn 发 done；子轮把 text 作结论回灌父轮）。流式内的 text/tool/usage/error/
 * reconnect 等中途事件照常发。抛异常则交调用方 catch。
 */
export async function runAgentLoop(args: AgentLoopArgs): Promise<LoopResult> {
  const { history, tools, model, controller, maxSteps, depth, agentName, parentToolId } = args
  // depth>0 时给 tool_call/tool_result 事件盖上「来自哪个子智能体、归属哪张卡」的戳（后台运行的再加 bg）；
  // 主轮（depth 0）为 undefined，事件形状与既有完全一致（向后兼容）。
  const evMeta: { depth: number; agent?: string; parent?: string; bg?: true } | undefined =
    depth > 0
      ? { depth, agent: agentName, parent: parentToolId, ...(args.background ? { bg: true as const } : {}) }
      : undefined
  // 子智能体运行在隔离上下文里，其正文/思考/用量/重连等**流式噪声一律不进主对话流**
  // （对标 Claude Code：Task 卡之外看不到子智能体的过程），只有工具调用（盖了 evMeta 戳，
  // 折叠进卡）与最终结论回到父轮。并行派发后这更是必须的——否则多个子智能体的正文会互相交织。
  const isSub = depth > 0
  // 技能清单与记忆条目随消息下发（见 listing.ts）：只给主轮与定时任务（depth 0），技能另须带着 skill 工具。
  // fork 虽共享主对话的历史与工具表，但 depth>0，且它的历史里已带着主对话附过的清单；普通子智能体本就不看记忆。
  const listsSkills = depth === 0 && tools.some((t) => t.name === 'skill')
  const listsMemory = depth === 0
  const offeredTools = new Set(tools.map((t) => t.name))
  // 技能清单与加载按本轮工具表筛：创建角色 / 技能 / MCP 的内置技能，在没有对应工具的对话里（成员会话、定时任务、
  // 子智能体）不列出也不加载，免得模型以为自己能做。
  const hasTool = (n: string): boolean => offeredTools.has(n)
  const run: LoopRun = {
    args,
    evMeta,
    isSub,
    listsSkills,
    listsMemory,
    offeredTools,
    hasTool,
    finalText: '',
    errorMessage: undefined,
    usedInput: 0,
    usedAt: 0,
    truncatedStreak: 0,
    contextRetried: false,
    repetitionRetried: false,
    emptyNudged: false,
    producedVisible: false,
    repeat: { key: '', count: 0, tool: '' },
    stuckOn: null
  }

  // 主对话与子智能体不设步数上限：一直循环到模型不再调用工具为止（对标 Claude Code 的 agentic loop）。
  // 天然刹车 = 用户随时可中止（停止键；后台子智能体在其 Task 卡上单独停止）+ 接近上下文上限时自动压缩 +
  // 连续截断收场 + 原地打转收场。定时任务无人值守，另设 maxSteps（见 AgentLoopArgs.maxSteps）。
  for (let step = 0; ; step++) {
    // 轮中压缩：第 2 步起每步请求前检查（第 1 步之前调用方已在轮开头查过）。此刻上一步的工具
    // 结果已全部回灌（并行子智能体也已等齐），历史里没有悬空的 tool_use，可以安全改写。
    if (
      step > 0 &&
      args.compact &&
      !controller.signal.aborted &&
      needsCompactionMidTurn(history, model, run.usedInput, run.usedAt, undefined, args.compactRatio) &&
      (await args.compact())
    )
      run.usedInput = 0 // 历史已改写，旧读数作废：回退估算，直到本步拿到新读数

    // 原地打转到上限 / 已走满 maxSteps 步：本步是收尾请求。引导以 AUTO_MARKER 开头（不成气泡、不算轮起点），
    // 紧跟在上一步的工具结果之后；工具表照常带上（历史里有 tool_use 时 Anthropic 要求必须带），本步的调用一律不执行。
    const wrapUp: 'repeated' | 'step_limit' | null = run.stuckOn
      ? 'repeated'
      : maxSteps !== undefined && step >= maxSteps
        ? 'step_limit'
        : null
    if (run.stuckOn) history.push({ role: 'user', content: repeatStopNudge(run.stuckOn.tool, run.stuckOn.count) })
    else if (wrapUp === 'step_limit')
      history.push({ role: 'user', content: stepLimitNudge(maxSteps as number) })

    // 单步请求模型（流式 + 自动重连 + 自愈重发），见 streamModelStep。
    const st = await streamModelStep(run, step)
    // 落地本步助手消息；被打断 / 收尾请求 / 没有工具调用时在这里定结局：结束本轮，或直接进入下一步。
    const settled = await commitStep(run, st, wrapUp)
    if (settled === 'next') continue
    if (settled) return settled
    // 执行本步的工具调用并回灌结果；中止或连续截断到上限时结束本轮。
    const ended = await runStepTools(run, st)
    if (ended) return ended
  }
}

/**
 * 单步请求模型：流式接收正文 / 思考 / 工具调用并发中途事件；遇可重试错误自动重连，几类错误（思考等级、输出预算、
 * 上下文超限、回复复读）先自愈重发本步，自愈不了才按中断收场（interrupted）。
 */
async function streamModelStep(run: LoopRun, step: number): Promise<ModelStep> {
  const { turnId, sessionId, history, system, tools, personaId, model, effort, ctx, controller, depth } = run.args
  const args = run.args
  const { evMeta, isSub, listsSkills, listsMemory, offeredTools, hasTool } = run
  let assistantText = ''
  // truncated = 参数残缺时已写出的字符数、cause = 残缺原因：这种调用只记录、不执行（见 runStepTools 的工具循环）。
  let toolCalls: StepToolCall[] = []
  let stopReason: StopReason = 'end_turn'
  // 本步被中止 / 出错打断（而非干净结束）：仍落地已收到的部分，见 commitStep。
  let interrupted: 'aborted' | 'error' | 'degenerate' | null = null
  // 本步思考全文：只用于复读检测与截断后重画（思考不回放给模型，不进历史）。
  let thinkingText = ''
  // 按需加载工具（见 tool-search.ts）里用法还不在上下文里的，在发请求前定格：发 tool_call 事件（画成
  // 「查看用法」）与工具循环里的拦截按同一份判定。子智能体禁用的工具照旧走「子智能体不可用」，不算在内。
  let pendingUsage = new Set<string>()
  const usageGated = (name: string): boolean =>
    pendingUsage.has(name) && !(depth > 0 && SUBAGENT_EXCLUDED.has(name))

  // 单步流式 + 自动重连：遇可重试网络错误（含空闲僵死）→ 丢弃残缺尾部、退避后重发本步。
  // 无状态中转不支持断点续流，只能整步重发；已完成的前序步骤（工具卡/文本）不受影响。
  // 最近一次可重试错误的原文：重连耗尽时随报错展示，否则用户只看到笼统的「连接中断」无从排查。
  let lastDropReason = ''
  // 服务端建议的等待（retry-after），仅对紧随其后的那次退避生效。
  let retryAfterMs: number | undefined
  reconnect: for (let attempt = 0; ; attempt++) {
    assistantText = ''
    thinkingText = ''
    toolCalls = []
    stopReason = 'end_turn'
    // 输出速度计时：从「已发出请求」到「首个内容增量到达」是首字延迟，之后到本步结束是解码时长。
    // 计数器放在 reconnect 循环里（每次重发各算一次）；真正上报只在走完一步且拿到 usage 时取本轮最后一次。
    const stepStartAt = Date.now()
    let firstTokenAt: number | null = null
    // 复读看守（见 repetition.ts）：正文与思考各一路，命中即掐断本步的流。toolMark = 最近一次收到工具调用时
    // 两路已有的长度：截断后重画只重画它之后的部分（之前的在工具卡前面，stream_reset 删不到）。
    const watchText = watchRepetition()
    const watchThinking = watchRepetition()
    let looped: { channel: 'text' | 'thinking'; period: number } | null = null
    let toolMark = { text: 0, thinking: 0 }
    let retryableDrop = false
    let fatal = false
    // 不可重试错误先扣下、不立即画红框：其中几类引擎能自愈（输出预算降档、上下文压缩后重发），
    // 流结束后再定夺；自愈不了才上报。
    let fatalErr: {
      kind: string
      message: string
      limit?: number
      overflow?: ContextOverflow
    } | null = null
    // 每次（含重发）现算：本步刚因不认思考等级被拒时，重发即不再带该参数。
    const stepEffort = sentEffort(model, effort)
    // 同理现算：本步刚因输出预算被拒时，重发即降回保守值。
    const stepBudget = outputBudget(model)
    // 技能或记忆有变化（含轮内刚装的技能、别的对话或面板改的记忆、轮中挂载带来的项目记忆）、或压缩 / 删轮
    // 抹掉了先前的告知 → 把差异附在本次请求才首发的末条消息上。每次（含重发）现算：已告知过即无事，故幂等；
    // 压缩自愈后的重发也能补上被摘要掉的清单。
    // 「已告知」按模型看到的部分判断（压缩过就从摘要起）；清单仍附到完整记录的末条（两者末条是同一条）。
    if (listsSkills)
      attachListing(history, (h) =>
        skillListingPart(modelMessages(h), enabledSkillSummaries(personaId, hasTool))
      )
    const memoryAccess = ctx.memoryAccess
    if (listsMemory && memoryAccess)
      attachListing(history, (h) => memoryListingPart(modelMessages(h), memoryAccess, ctx.workspaceRoot))
    // 记忆主动联想（见 memory-assoc.ts）：按模型刚写出来的内容去检索记忆，命中就递到它眼前。
    // 缺省 shadow 模式只算分写日志、返回 null（不注入）；config.memoryAssoc.mode = 'inject' 才真注入。
    // 放在记忆清单之后：本步刚附过的那批条目已计入 announced('memory')，联想会自动跳过它们、不重复送。
    if (listsMemory && memoryAccess)
      attachListing(history, (h) =>
        assocPartFor(modelMessages(h), {
          sessionId,
          workspaceRoot: ctx.workspaceRoot,
          personaId
        })
      )
    // 项目成员名单：主对话的主轮，名单有增减或更新时附上（同技能清单）。有成员（含本对话的定时任务）时
    // 派任务 / 查状态才用得上：这两个按需加载的工具，用法还不在上下文里就随名单一并附上，免得调用时被拦。
    const listMembers = args.listMembers
    if (listMembers)
      attachListing(history, (h) => {
        const seen = modelMessages(h)
        const members = listMembers()
        const guided = Object.keys(DEFERRED_MEMBER_TOOLS).filter((n) => offeredTools.has(n))
        return [memberListingPart(seen, members), members.length ? usageListingPart(seen, guided) : null]
      })
    // 本次请求实际发出的消息：清单附完之后再取，末条才带着清单。
    const sent = modelMessages(history)
    pendingUsage = unknownUsages(sent, offeredTools)
    // 「轮次内保留思考」（config.carryThinking）：开着时，把**轮次之外**的助手消息上的 thinking 剥掉
    // ——只对本次请求的视图剥，历史里的原文留着；轮次内的照旧留着，交给适配器写进 reasoning_content。
    // 开关缺省 / 关着 = 不剥不传（适配器只补空串，与改造前逐字节一致）。
    const carryThinking = getConfig().carryThinking === true && args.lapStart !== undefined
    const lapStart = carryThinking ? (args.lapStart as () => number)() : -1
    const sentForModel = carryThinking ? stripThinkingBeforeLap(sent, history, lapStart) : sent

    for await (const ev of streamChat(
      { adapter: model.adapter, providerId: model.providerId, baseURL: model.baseURL },
      {
        model: model.model,
        system,
        // 本对话 id：需要「每对话稳定会话 id」的网关据此固定路由与复用缓存（OpenCode Go 缺失即
        // 400 MissingSessionID，见 providers/opencode.ts）。子智能体与 fork 沿用父对话 id。
        sessionId,
        // 旧回合的工具图片换成文字说明、本回合超预算的较早图片也裁掉；定时任务只是告知的长内容只留标题
        // （见 handoff.ts stubLongInforms）。只影响本次请求，历史不动。
        messages: trimHistoryImages(stubLongInforms(sentForModel)),
        tools,
        signal: controller.signal,
        maxTokens: stepBudget,
        effort: stepEffort?.req,
        // 「轮次内保留思考」：适配器据此把轮次内的 thinking 写进 reasoning_content（见 providers/types.ts）。
        ...(carryThinking ? { reasoningCarry: true } : {}),
        // 工具循环每步都要把 system + tools + 全量历史整个重发一遍，是提示缓存最典型的受益者
        // （Anthropic 才需显式断点；OpenAI/DeepSeek 自动命中，此开关对它们无作用）。
        // 子智能体同样走这里：其 system/tools 与主轮不同，自成一套缓存条目，各缓各的。
        cache: true
      }
    )) {
      if (ev.type === 'text_delta') {
        firstTokenAt ??= Date.now()
        assistantText += ev.text
        if (!isSub) emit(turnId, sessionId, { type: 'text_delta', text: ev.text })
        const hit = watchText(ev.text)
        if (hit) {
          looped = { channel: 'text', period: hit.period }
          break // 跳出即取消底层请求（iterateSSE 的 finally）
        }
      } else if (ev.type === 'thinking_delta') {
        firstTokenAt ??= Date.now()
        thinkingText += ev.text
        if (!isSub) emit(turnId, sessionId, { type: 'thinking_delta', text: ev.text })
        const hit = watchThinking(ev.text)
        if (hit) {
          looped = { channel: 'thinking', period: hit.period }
          break
        }
      } else if (ev.type === 'tool_call') {
        toolMark = { text: assistantText.length, thinking: thinkingText.length }
        // 个别网关不给 id：补一个，且事件与消息共用同一个——按 toolUseId 归属的边车 / 检查点
        // 若遇空 id，会把不同轮的记录串到同一个键上。
        const id = ev.id || `call_${randomUUID()}`
        toolCalls.push({
          id,
          name: ev.name,
          args: ev.args,
          ...(ev.signature ? { signature: ev.signature } : {})
        })
        // 没查用法就调用的按需加载工具会被拦下、改为附上用法：画成一步「查看用法」，不画失败，
        // 名片类（create_task / propose_agent）也不铸名片——桌面与手机端都不会冒出一张作废的卡。
        if (usageGated(ev.name))
          emit(turnId, sessionId, {
            type: 'tool_call',
            id,
            name: TOOL_SEARCH,
            args: { names: [ev.name] },
            ...(evMeta ?? {})
          })
        // ask_user / exit_plan 不画通用工具卡：循环走到它们时再发专用 ask_user / plan_review 事件
        //（避免既有工具卡又有问答卡/计划卡）。todo_write 同理：进度走 todos 事件进胶囊，不进对话流。
        else if (ev.name !== 'ask_user' && ev.name !== 'exit_plan' && ev.name !== 'todo_write')
          emit(turnId, sessionId, {
            type: 'tool_call',
            id,
            name: ev.name,
            // Task 卡：续聊卡要显示原子智能体的类型与任务标题，后台运行的标上 background——都补进展示用参数
            //（不改入历史的原参数）。
            args:
              (ev.name === 'run_subagent' || ev.name === 'send_to_subagent') && !isSub
                ? subagentDisplayArgs(
                    ev.name,
                    ev.args,
                    (to) => getSubagentMeta(sessionId, to),
                    runsInBackground(run, ev.args)
                  )
                : ev.args,
            ...(evMeta ?? {})
          })
      } else if (ev.type === 'tool_call_truncated') {
        // 参数残缺（撞上输出上限 / 被内容拦截 / 坏 JSON）：记成一次调用（进历史、画普通工具卡——
        // 哪怕是 ask_user / exit_plan，它们也没法被答复），由工具循环直接回灌纠正提示，绝不执行。
        toolMark = { text: assistantText.length, thinking: thinkingText.length }
        const id = ev.id || `call_${randomUUID()}`
        const input = truncatedCallInput(ev.partialArgs)
        toolCalls.push({
          id,
          name: ev.name,
          args: input,
          truncated: ev.partialArgs.length,
          cause: ev.cause
        })
        emit(turnId, sessionId, {
          type: 'tool_call',
          id,
          name: ev.name,
          args: input,
          ...(evMeta ?? {})
        })
      } else if (ev.type === 'usage') {
        // 输出速度（每秒生成的 token 数）。
        //
        // 踩过的坑：最初只用「首字到达 → 本步结束」当分母，结果中转把多个 SSE 帧攒在一起 flush
        // （proxy_buffering）时，十几帧会在同一毫秒到达，分母趋近 0，147 个 token 被算成 93143 tok/s 这种荒谬值。
        // 现在改成两段式：
        //  · 解码跨度 ≥ 400ms → 报「解码速度」（首字→结束，不含排队与思考，最能反映模型本身快慢）
        //  · 跨度不足 → 说明这一路是攒流，改用「整步平均」（分母从请求发出算起，含首字延迟与思考），
        //    这个值只会偏低、永远不会爆表；实在连 200ms 都不到的极短一步就不给数字。
        const doneAt = Date.now()
        const spanMs = firstTokenAt !== null ? doneAt - firstTokenAt : 0
        const wholeMs = doneAt - stepStartAt
        const MIN_DECODE_SPAN_MS = 400
        let tps: number | undefined
        if (ev.output > 0 && firstTokenAt !== null) {
          if (spanMs >= MIN_DECODE_SPAN_MS) tps = Math.round((ev.output / spanMs) * 1000)
          else if (wholeMs >= 200) tps = Math.round((ev.output / wholeMs) * 1000)
        }
        // 首字延迟（毫秒）：从发出请求到首个内容增量。它在「模型很慢」的排查里比 tok/s 更有用。
        const ttft = firstTokenAt !== null ? firstTokenAt - stepStartAt : undefined
        // 子轮用量不代表主对话的上下文占用，不喂渲染层的上下文计量。
        if (!isSub)
          emit(turnId, sessionId, {
            type: 'usage',
            input: ev.input,
            output: ev.output,
            cacheRead: ev.cacheRead,
            cacheWrite: ev.cacheWrite
          })
        // 流式中本步助手消息尚未追加，history.length 即本次请求发出时的长度。
        if (ev.input > 0) {
          run.usedInput = ev.input
          run.usedAt = history.length
        }
        args.onUsage?.(ev.input, ev.cacheRead ?? 0, ev.cacheWrite ?? 0, {
          step: step + 1,
          output: ev.output,
          ...(tps !== undefined ? { tps } : {}),
          ...(ttft !== undefined ? { ttft } : {}),
          stepMs: doneAt - stepStartAt
        })
      } else if (ev.type === 'error') {
        // 可重试且非用户中止 → 暂不上报，走自动重连；否则作为致命错误立即上报。
        if (ev.error.retryable && !controller.signal.aborted) {
          retryableDrop = true
          lastDropReason = ev.error.message
          retryAfterMs = ev.error.retryAfterMs
        } else {
          fatal = true
          fatalErr = {
            kind: ev.error.kind,
            message: ev.error.message,
            limit: ev.error.limit,
            overflow: ev.error.overflow
          }
        }
      } else if (ev.type === 'done') {
        stopReason = ev.stopReason
      }
    }

    // 中止 / 致命错误：不再直接 return——那样本步已流出的正文（渲染层早已画出）不进历史，
    // 重开对话后这一轮凭空消失。跳出重连循环，交给 commitStep 落地已收到的部分。
    if (controller.signal.aborted) {
      interrupted = 'aborted'
      break reconnect
    }
    // 自愈⑤：回复陷入逐字复读（模型退化，常见于上下文过长）。流在检测到时已掐断，复读段不进历史，
    // 也不走截断续写——那会把复读放大成无限输出。每轮重试一次：丢弃本步，上下文长时先压缩（压短了再试
    // 才有意义），再重发。本步已收到工具调用的不重试（工具卡已画出，整步丢弃会留下孤卡）。
    if (looped && !run.repetitionRetried && toolCalls.length === 0) {
      run.repetitionRetried = true
      console.warn(`[chat] 回复复读（${looped.channel}，周期 ${looped.period} 字符），丢弃本步重试`)
      if (!isSub) {
        emit(turnId, sessionId, { type: 'auto_retry', reason: 'repetition', attempt: 1, max: 1 })
        emit(turnId, sessionId, { type: 'stream_reset' })
      }
      if (
        args.compact &&
        compactionWorthRetry(history, model, run.usedInput, run.usedAt) &&
        (await args.compact())
      )
        run.usedInput = 0
      attempt--
      continue reconnect
    }
    // 重试过仍复读：截到复读区域的第一份，按中断落地并结束本轮。不发收尾请求——退化的模型写总结多半
    // 也在复读。界面上先丢掉本步已画出的尾部，再按截断后的内容重画。
    if (looped) {
      const cutLoop = (t: string): string => {
        const hit = trailingRepetition(t)
        return hit ? t.slice(0, hit.start + hit.period) : t
      }
      if (looped.channel === 'text') assistantText = cutLoop(assistantText)
      else thinkingText = cutLoop(thinkingText)
      if (!isSub) {
        emit(turnId, sessionId, { type: 'stream_reset' })
        const thinkingTail = thinkingText.slice(toolMark.thinking)
        const textTail = assistantText.slice(toolMark.text)
        if (thinkingTail) emit(turnId, sessionId, { type: 'thinking_delta', text: thinkingTail })
        if (textTail) emit(turnId, sessionId, { type: 'text_delta', text: textTail })
      }
      run.errorMessage = degenerateMessage()
      interrupted = 'degenerate'
      break reconnect
    }
    if (fatal && fatalErr) {
      // 自愈⓪：模型 / 网关不认所选思考等级 → 记住，去掉该参数重发本步（不计入重连次数）。
      // 只认本步确实带了参数的情形（适配器据此才会归出该类），故不会空转。
      if (fatalErr.kind === 'effort_unsupported' && stepEffort) {
        effortRejected.add(effortKey(model, stepEffort.level))
        console.warn('[chat] 思考等级被拒，按默认重发：', fatalErr.message)
        if (!isSub) {
          emit(turnId, sessionId, { type: 'auto_retry', reason: 'effort', attempt: 1, max: 1 })
          emit(turnId, sessionId, { type: 'stream_reset' })
        }
        attempt--
        continue reconnect
      }
      // 报错里写着真实窗口（中转把上游窗口开小、或用户填大了）→ 记住，此后压缩按它来。
      const limitLearned =
        fatalErr.limit !== undefined && rememberContextLimit(model, fatalErr.limit)
      // 自愈⑥：输入 + 输出预留超窗，而本步没传 max_tokens——预留是服务商的默认值，常是模型的最大输出
      // （DeepSeek V4 为 384K，1M 窗口里输入过 65.5 万即被拒，issue #43）。记住改为显式发送 OUTPUT_BUDGET_WIDE
      // （不超过服务商的默认值），压缩线随之按它扣输出；输入装得下就直接重发，不为此压缩。报错里的输入常写
      // 「至少 N」，重发仍超窗时本步已带了预算、不会再进这里，交给下面的压缩自愈。
      const overflow = fatalErr.overflow
      let overflowCompact = false
      if (overflow && stepBudget === undefined) {
        const budget = Math.min(OUTPUT_BUDGET_WIDE, overflow.output)
        rememberOutputBudget(model, budget)
        console.warn(
          `[chat] 输出预留超窗（${overflow.input} + ${overflow.output} > ${overflow.limit}），改为显式发送 ${budget}`
        )
        if (overflow.input + budget <= overflow.limit) {
          if (!isSub) {
            emit(turnId, sessionId, { type: 'auto_retry', reason: 'output_fit', attempt: 1, max: 1 })
            emit(turnId, sessionId, { type: 'stream_reset' })
          }
          attempt--
          continue reconnect
        }
        overflowCompact = true // 输入本身已贴着窗口：降档无益，直接压缩
      }
      // 自愈①：输出预算超出该模型允许范围 → 记住并降回保守值，重发本步（不计入重连次数）。
      // 本步已是保守值（或更小）时降档无益，直接交给下面的压缩自愈。
      const wanted = wantedOutputBudget(model)
      const budgetKey = outputBudgetKey(model, wanted)
      if (
        fatalErr.kind === 'output_limit' &&
        !overflowCompact &&
        (stepBudget === undefined || stepBudget > OUTPUT_BUDGET_SAFE) &&
        !outputBudgetRejected.has(budgetKey)
      ) {
        outputBudgetRejected.add(budgetKey)
        console.warn('[chat] 输出预算被拒，降档重发：', fatalErr.message)
        if (!isSub) {
          // 被拒的是用户填的值：带上降档后的值，渲染层提示去模型设置里改。
          const userSet = modelOverrides(model.providerId, model.model).maxOutput !== undefined
          emit(turnId, sessionId, {
            type: 'auto_retry',
            reason: 'output_limit',
            attempt: 1,
            max: 1,
            ...(userSet ? { limit: OUTPUT_BUDGET_SAFE } : {})
          })
          emit(turnId, sessionId, { type: 'stream_reset' })
        }
        attempt--
        continue reconnect
      }
      // 自愈②：上下文超限 → 强制做一次轮中压缩（绕过阈值判定），成功则重发本步。
      // （Anthropic 的「input + max_tokens 超出上下文」也报 max_tokens：降档后仍被拒即归入此类。）
      if (
        (fatalErr.kind === 'context_length' || fatalErr.kind === 'output_limit') &&
        args.compact &&
        !run.contextRetried
      ) {
        run.contextRetried = true
        if (!isSub)
          emit(turnId, sessionId, {
            type: 'auto_retry',
            reason: 'context',
            attempt: 1,
            max: 1,
            ...(limitLearned ? { limit: fatalErr.limit } : {})
          })
        if (await args.compact()) {
          run.usedInput = 0
          if (!isSub) emit(turnId, sessionId, { type: 'stream_reset' })
          attempt--
          continue reconnect
        }
      }
      run.errorMessage = fatalErr.message
      // 子轮错误由父轮包装成 tool_result 结论回灌、并把 Task 卡定格为 error，
      // 不在主对话流里再画一个红框。
      if (!isSub) emit(turnId, sessionId, { type: 'error', kind: fatalErr.kind, message: fatalErr.message })
      interrupted = 'error'
      break reconnect
    }
    if (retryableDrop) {
      if (attempt >= MAX_RECONNECT) {
        run.errorMessage = isEn()
          ? `The connection kept dropping and ${MAX_RECONNECT} retries failed, so the reply was stopped.${lastDropReason ? ` Last error: ${lastDropReason}` : ''}`
          : `连接多次中断，已重试 ${MAX_RECONNECT} 次仍失败，已停止。${lastDropReason ? `最后一次错误：${lastDropReason}` : ''}`
        if (!isSub)
          emit(turnId, sessionId, {
            type: 'error',
            kind: 'network',
            message: run.errorMessage
          })
        interrupted = 'error'
        break reconnect
      }
      if (!isSub)
        emit(turnId, sessionId, {
          type: 'reconnecting',
          attempt: attempt + 1,
          max: MAX_RECONNECT
        })
      const backoff = retryAfterMs ?? 1000 * 2 ** attempt
      retryAfterMs = undefined
      const resumed = await delay(Math.min(backoff, RECONNECT_MAX_DELAY_MS), controller.signal)
      // 退避期间被中止：stream_reset 尚未发出，渲染层仍显示着这截残缺正文——照样落地，两侧一致。
      if (!resumed) {
        interrupted = 'aborted'
        break reconnect
      }
      // 通知渲染层丢弃本步已画出的残缺尾部，随后 continue 重发本步。
      // 子轮从未画出任何正文，若照发会误伤主对话里正在写的那段文本。
      if (!isSub) emit(turnId, sessionId, { type: 'stream_reset' })
      continue reconnect
    }
    break // 本步干净结束
  }
  return { assistantText, thinkingText, toolCalls, stopReason, interrupted, pendingUsage, usageGated }
}

/**
 * 落地本步助手消息（文本 + 工具调用），并处理不必执行工具的结局。返回 LoopResult = 结束本轮并返回它；'next' = 直接进入
 * 下一步（截断续写 / 空回合追问）；null = 本步有工具调用，接着交给 runStepTools。
 */
async function commitStep(
  run: LoopRun,
  st: ModelStep,
  wrapUp: 'repeated' | 'step_limit' | null
): Promise<LoopResult | 'next' | null> {
  const { turnId, sessionId, history } = run.args
  const args = run.args
  const { isSub } = run
  const { assistantText, toolCalls, stopReason, interrupted } = st
  // 落地本步助手消息（文本 + 工具调用）。被中止 / 出错打断时同样落地已收到的部分。
  const content: ContentPart[] = []
  if (assistantText)
    content.push({ type: 'text', text: assistantText, ...(st.thinkingText ? { thinking: st.thinkingText } : {}) })
  else if (st.thinkingText) content.push({ type: 'text', text: '', thinking: st.thinkingText })
  for (const tc of toolCalls)
    content.push({
      type: 'tool_use',
      id: tc.id,
      name: tc.name,
      input: tc.args,
      ...(tc.signature ? { signature: tc.signature } : {})
    })
  if (content.length) history.push({ role: 'assistant', content })
  if (assistantText) run.finalText = assistantText

  const cut: 'aborted' | 'error' | 'degenerate' | null =
    interrupted ?? (stopReason === 'aborted' || stopReason === 'error' ? stopReason : null)
  if (cut) {
    // 流里已收到完整的 tool_use 却来不及执行：补占位结果，否则历史里留下悬空 tool_use。
    if (toolCalls.length) {
      const parts: ContentPart[] = []
      await fillUnrun(run, toolCalls, parts, new Map(), cut)
      history.push({ role: 'user', content: parts })
    }
    args.onStep?.()
    return { text: run.finalText, stopReason: cut, errorMessage: run.errorMessage }
  }
  // 逐步落盘：此刻若带工具调用，tool_use 暂时悬空（结果还没跑出来）——期间崩溃也不怕，
  // 下次载入由 repairDanglingToolUses 自愈；换来的是长命令跑到一半强退时，正文不丢。
  const stepVisible = assistantText.trim() !== '' || toolCalls.length > 0
  if (stepVisible) run.producedVisible = true
  args.onStep?.()
  // 收尾请求答完即停：模型仍调了工具就补「未执行」结果（历史里不留悬空调用），也不再走截断续写 / 空回合追问。
  if (wrapUp) {
    if (toolCalls.length) {
      const parts: ContentPart[] = []
      await fillUnrun(run, toolCalls, parts, new Map(), wrapUp)
      history.push({ role: 'user', content: parts })
      args.onStep?.()
    }
    return { text: run.finalText, stopReason: wrapUp }
  }
  if (toolCalls.length === 0) {
    // 自愈③：输出撞上长度上限、本步却没有工具调用（只思考 / 正文写到一半）——不交还用户等
    // 「继续」，注入引导让模型续写或拆小，与工具参数截断共用连续计数，连续失败才兜底收场。
    if (stopReason === 'max_tokens') {
      run.truncatedStreak++
      if (run.truncatedStreak >= MAX_TRUNCATED_STREAK) return { text: run.finalText, stopReason }
      history.push({ role: 'user', content: truncatedNudge(assistantText.trim() !== '') })
      if (!isSub)
        emit(turnId, sessionId, {
          type: 'auto_retry',
          reason: 'truncated',
          attempt: run.truncatedStreak,
          max: MAX_TRUNCATED_STREAK - 1
        })
      args.onStep?.()
      return 'next'
    }
    // 自愈④：自然结束却从头到尾没有任何可见输出 → 追问一次；仍为空才交还用户（显示「空回合」）。
    if ((stopReason === 'end_turn' || stopReason === 'stop') && !run.producedVisible && !run.emptyNudged) {
      run.emptyNudged = true
      history.push({ role: 'user', content: EMPTY_NUDGE })
      if (!isSub) emit(turnId, sessionId, { type: 'auto_retry', reason: 'empty', attempt: 1, max: 1 })
      args.onStep?.()
      return 'next'
    }
    return { text: run.finalText, stopReason }
  }
  return null
}

/**
 * 执行本步的工具调用：子任务并行启动、全只读时并发预跑，其余按原序逐个过闸门执行，结果连同后台通知 / 插入消息
 * 回灌为一条 user 消息，并做原地打转计数。返回 LoopResult = 结束本轮（中止 / 连续截断到上限）；null = 继续下一步。
 */
async function runStepTools(run: LoopRun, st: ModelStep): Promise<LoopResult | null> {
  const { turnId, sessionId, history, ctx, controller, depth, allowSubagents } = run.args
  const args = run.args
  const { evMeta } = run
  const { toolCalls, pendingUsage, usageGated } = st
  run.truncatedStreak = toolCalls.some((tc) => tc.truncated !== undefined) ? run.truncatedStreak + 1 : 0

  // 并行派发子任务（对标 Claude Code：同一条消息里的多个子任务真正并发跑）：先把本步全部
  // run_subagent / send_to_subagent 一次性启动，其余工具仍按原序串行。每个子任务在**自己完成的
  // 那一刻**定格自己那张 Task 卡（tool_result 按调用 id 归属，与完成先后无关）；回灌给模型的结果
  // 则在下面按原序 await，顺序稳定。
  const subRuns = new Map<string, Promise<{ conclusion: string; isErr: boolean }>>()
  if (allowSubagents)
    for (const tc of toolCalls)
      if (
        (tc.name === 'run_subagent' || tc.name === 'send_to_subagent') &&
        tc.truncated === undefined
      )
        subRuns.set(tc.id, runSubagentCall(run, tc))

  // 并行只读（对标 Claude Code：同一条消息里的多个只读调用并发执行）：仅当本步**全部**调用都是
  // 无副作用的内置只读工具时才预先并发启动——混有写入/命令时一律保持原序串行，免得读到写入前的旧内容。
  // 读工具在闸门里恒放行，结果按原序回灌。
  const readRuns = new Map<string, Promise<ToolResult>>()
  if (
    toolCalls.length > 1 &&
    toolCalls.every((tc) => PARALLEL_READ_TOOLS.has(tc.name) && tc.truncated === undefined)
  )
    for (const tc of toolCalls) {
      const p = executeTool(tc.name, tc.args, ctx)
      p.catch(() => {}) // 中止时余下结果不再被 await：防未处理拒绝；被 await 的照常抛出
      readRuns.set(tc.id, p)
    }

  // 本步结果里已给出用法的按需加载工具（同一步的 tool_search、先被拦下的调用、加载的技能）：
  // 后面被拦下的同名调用只提示去看，不重复附用法。
  const usageGiven = new Set<string>()
  for (const tc of toolCalls)
    if (tc.name === TOOL_SEARCH && tc.truncated === undefined)
      for (const n of searchedNames(tc.args)) if (pendingUsage.has(n)) usageGiven.add(n)

  // 逐个执行工具（过权限闸门），结果回灌为一条 user 消息
  const resultParts: ContentPart[] = []
  /**
   * 记下一次在闸门前就地处理的调用结果：回灌给模型的内容进 resultParts；给了 shown 就同时把摘要记进边车、
   * 发 tool_result 事件，界面据此定格这一步（不给 = 结果由别的事件呈现：问答卡、计划卡、Task 卡、待办清单）。
   */
  const deliver = (tc: { id: string; name: string }, r: LoopToolOutcome): void => {
    if (r.shown) {
      args.onToolSummary?.(tc.id, r.shown.summary)
      emit(turnId, sessionId, {
        type: 'tool_result',
        id: tc.id,
        name: r.shown.name ?? tc.name,
        summary: r.shown.summary,
        isError: r.shown.isError,
        ...(evMeta ?? {})
      })
    }
    resultParts.push({
      type: 'tool_result',
      toolUseId: tc.id,
      content: r.content,
      isError: r.isError,
      ...(r.listing ? { listing: r.listing } : {})
    })
  }

  const loopTools = buildLoopTools(run, pendingUsage, usageGiven)

  for (const tc of toolCalls) {
    // 中止：跳出而非 return——已跑完的工具结果（含刚被中止的那条命令的输出）要随历史落盘，
    // 余下未执行的由循环后的 fillUnrun 补占位。直接 return 会把 resultParts 整个丢掉。
    if (controller.signal.aborted) break

    // 参数残缺的调用：不过闸门、不执行，回灌失败结果让模型分段重来。
    if (tc.truncated !== undefined) {
      const cause = tc.cause ?? 'max_tokens'
      const label = BROKEN_CALL_LABEL[cause]
      deliver(tc, {
        content: truncatedCallResult(tc.name, tc.truncated, cause, run.truncatedStreak),
        isError: true,
        shown: { summary: label, isError: true }
      })
      continue
    }

    // 子智能体禁用工具兜底：普通子智能体的工具表里本就没有它们，fork 沿用主对话的完整工具表
    //（为共享提示缓存），只能在这里拦下。
    if (depth > 0 && SUBAGENT_EXCLUDED.has(tc.name)) {
      deliver(tc, {
        content: `子智能体不能使用「${tc.name}」，请直接完成分配的任务。`,
        isError: true,
        shown: { summary: '子智能体不可用', isError: true }
      })
      continue
    }

    // 没查用法就调用按需加载工具：不执行，附上完整用法请模型照着重调。界面上这一步是「查看用法」（见 streamModelStep 里发
    // tool_call 处），不算失败；给模型的结果仍标为出错——这次调用确实没有执行。
    if (usageGated(tc.name)) {
      const r = usageGateResult(tc.name, usageGiven.has(tc.name))
      usageGiven.add(tc.name)
      deliver(tc, {
        content: r.content,
        isError: true,
        listing: r.listing,
        shown: { summary: USAGE_SUMMARY, isError: false, name: TOOL_SEARCH }
      })
      continue
    }

    // 闸门前就地处理的工具（见 loopTools）。只认自有属性：模型调用 toString 之类的名字不能落到原型链上。
    const loopTool = Object.prototype.hasOwnProperty.call(loopTools, tc.name) ? loopTools[tc.name] : undefined
    const handled = loopTool ? await loopTool(tc) : null
    if (handled) {
      deliver(tc, handled)
      continue
    }

    // run_subagent：本步的全部子任务已在进入本循环前**并行启动**（见上方 subRuns）；
    // 此处只按 toolCalls 原序等待各自结果并回灌，故模型看到的 tool_result 顺序稳定可预期。
    const pendingSub = subRuns.get(tc.id)
    if (pendingSub) {
      const sub = await pendingSub
      resultParts.push({
        type: 'tool_result',
        toolUseId: tc.id,
        content: sub.conclusion,
        isError: sub.isErr
      })
      continue
    }

    // 过权限闸门并执行（见 runGatedTool）。
    await runGatedTool(run, tc, readRuns, resultParts)
  }
  const abortedHere = controller.signal.aborted
  if (abortedHere) await fillUnrun(run, toolCalls, resultParts, subRuns, 'aborted')
  // 原地打转判定（见 shared/limits.ts）：按调用原序比对指纹，算在附提醒之前（提醒不进指纹）。到 REPEAT_STOP 次
  // 就不再附提醒——下一步开头 wrapUp 改发收尾请求。中止时不计（结果是「未执行」占位，不代表模型的选择）。
  if (!abortedHere)
    for (const tc of toolCalls) {
      const part = resultParts.find(
        (p): p is Extract<ContentPart, { type: 'tool_result' }> =>
          p.type === 'tool_result' && p.toolUseId === tc.id
      )
      if (!part) continue
      const key = callFingerprint(tc.name, tc.args, part)
      run.repeat = key === run.repeat.key ? { ...run.repeat, count: run.repeat.count + 1 } : { key, count: 1, tool: tc.name }
      // 记下而非现读 repeat：同一步里排在后面的不同调用会把计数清零。
      if (run.repeat.count >= REPEAT_STOP) run.stuckOn ??= { tool: tc.name, count: run.repeat.count }
      else if (run.repeat.count >= REPEAT_WARN) part.content += repeatReminder(tc.name, run.repeat.count)
    }
  // 期间结束的后台子智能体：通知附在本步工具结果之后（tool_result 在前），模型下一步即可看到。
  // 中止时不取，留给下一轮。
  const notices = abortedHere ? null : (args.takeNotices?.() ?? null)
  if (notices) resultParts.push({ type: 'text', text: notices })
  // 回合进行中用户插入的消息：同样附在本步工具结果之后（排在通知后面，离模型的下一步最近）。中止时不取，
  // 由回合收尾退回输入框。
  const inserted = abortedHere ? null : ((await args.takeInserts?.()) ?? null)
  if (inserted) {
    resultParts.push(...inserted.parts, { type: 'text', text: insertText(inserted.text, isEn()) })
    // 图片贴片的 ref 指向这条回灌消息即将落进历史的位置（见 imageRef）。
    const attachments = insertAttachmentChips(resultParts, history.length)
    emit(turnId, sessionId, {
      type: 'insert',
      text: plainTaskText(inserted.text),
      ...(attachments.length ? { attachments } : {})
    })
  }
  history.push({ role: 'user', content: resultParts })
  args.onStep?.()
  if (abortedHere) return { text: run.finalText, stopReason: 'aborted' }
  // 连续截断到上限：失败结果已回灌（历史里没有悬空调用），就此收场，渲染层照常显示「已截断」。
  if (run.truncatedStreak >= MAX_TRUNCATED_STREAK) return { text: run.finalText, stopReason: 'max_tokens' }
  return null
}

/**
 * 本步在闸门前就地处理的工具表（见 runStepTools 的工具循环）：tool_search / exit_plan / todo_write / ask_user / skill
 * 与成员工具。usageGiven 与 runStepTools 共用：skill 附过用法的工具记进去，后面被拦下的同名调用不再重复附。
 */
function buildLoopTools(
  run: LoopRun,
  pendingUsage: Set<string>,
  usageGiven: Set<string>
): Record<string, (tc: StepToolCall) => Promise<LoopToolOutcome | null>> {
  const { turnId, sessionId, personaId, depth, interactive, allowAskUser } = run.args
  const args = run.args
  const { offeredTools, hasTool } = run
  // 成员工具（create_member / member_send / member_stop / read_main / report_to_main / reply_task 与定时任务的交接工具）：
  // 只在工具表里有它时受理，不过权限闸门（只改会话属性、起后台回合、读主对话正文）。
  const memberCall = async (tc: StepToolCall): Promise<LoopToolOutcome> => {
    const r: MemberToolResult =
      args.memberTool && offeredTools.has(tc.name)
        ? await args.memberTool(tc).catch((e: unknown) => ({
            content: `执行失败：${(e as Error)?.message ?? String(e)}`,
            summary: '执行失败',
            isError: true
          }))
        : { content: `「${tc.name}」在当前对话中不可用，不要再调用。`, summary: '工具不可用', isError: true }
    return { content: r.content, isError: r.isError, listing: r.listing, shown: { summary: r.summary, isError: r.isError } }
  }

  /**
   * 在闸门前就地处理的工具：名字 → 处理函数。它们不过权限闸门，也不授予任何能力——此后每个真实工具调用
   * 仍照常过同一道闸门。返回 null = 本场景不受理，照常落到闸门（如定时任务里的 ask_user，由密封判定拒绝）。
   */
  const loopTools: Record<string, (tc: StepToolCall) => Promise<LoopToolOutcome | null>> = {
    // tool_search：给出按需加载工具的完整用法（见 tool-search.ts）。只读。
    [TOOL_SEARCH]: async (tc) => {
      const r = runToolSearch(tc.args, offeredTools)
      return { content: r.content, isError: r.isError, listing: r.listing, shown: { summary: r.summary, isError: r.isError } }
    },

    // exit_plan：模型提交计划、暂停循环等用户批准。批准仅让循环继续（工具集本就完整）。
    exit_plan: async (tc) => {
      if (depth > 0 || !interactive)
        // 子智能体 / 密封无头执行不参与计划审阅（无用户在场可批准；此为幻觉调用兜底）：指导性 no-op。
        return {
          content: interactive
            ? '子智能体无需 exit_plan；请直接完成分配的任务。'
            : '定时任务在自动执行中，无需也无法进行计划审阅；请直接完成本次任务。',
          isError: true
        }
      const pa = (tc.args ?? {}) as { plan?: unknown }
      const plan = typeof pa.plan === 'string' ? pa.plan : ''
      const verdict = await reviewPlan(turnId, sessionId, plan)
      const decision = verdict?.decision ?? null
      const feedback = verdict?.feedback
      // 决定存入 plans 边车（按 toolUseId），供重开还原计划卡；null=取消。仅主轮回调。
      args.onPlanDecided?.(tc.id, decision, feedback)
      if (decision === 'approve')
        return {
          content:
            '用户已批准计划。现在请按已批准的计划开始执行（写入/执行无需再征求授权）；计划含多个步骤时，先用 todo_write 列出待办清单再逐项推进。',
          isError: false
        }
      // 卡上直接写了回复 → 随结果回灌，循环不停、模型当轮回应（改计划重提 / 先答疑）；
      // 没写（远程通道只有按钮）→ 等用户下一条消息。
      if (decision === 'keep')
        return {
          content: feedback
            ? `用户暂不批准，对计划的回复如下：\n\n${feedback}\n\n请据此回应（暂不执行）：若是修改意见，调整计划后重新调用 exit_plan 提交；若是提问或想讨论，先直接回答，需要时再重新提交。回复中若有需要澄清的地方，先用 ask_user 问清。`
            : '用户希望继续完善计划（暂不执行）。请依据用户接下来的反馈调整计划；在收到新反馈前不要重复调用 exit_plan。',
          isError: false
        }
      if (decision === 'ignore')
        return {
          content: '用户忽略了这份计划：不要执行，也不要重新提交。请用一句话确认后结束本轮，等待用户的新指示。',
          isError: false
        }
      return { content: '用户取消了本次计划审阅。', isError: true }
    },

    // todo_write：只写会话边车（待办清单）、推送进度，无任何副作用。
    todo_write: async (tc) =>
      args.onTodoWrite
        ? args.onTodoWrite(tc.id, tc.args)
        : { content: '当前环境不提供待办清单；请直接完成任务。', isError: true },

    // ask_user：暂停循环等用户抉择，答复回灌为 tool_result（子轮与定时任务不受理）。
    ask_user: async (tc) => {
      if (!allowAskUser) return null
      const questions = parseAskQuestions(tc.args)
      const answers = await askUser(turnId, sessionId, questions)
      // 答案存入 asks 边车（按 toolUseId），供重开还原问答卡；null=取消。仅主轮回调。
      args.onAskAnswered?.(tc.id, answers)
      return {
        content:
          answers === null
            ? '用户取消了本次询问。'
            : '用户回答如下：\n' +
              questions
                .map((q, i) => {
                  const a = (answers[i] ?? '').trim()
                  // 空答（可跳过题被留空）→ 明确告知模型自行合理默认，别再追问同一件事。
                  return `${i + 1}. ${q.question} → ${a || '（用户未作答，请用合理默认继续，勿再追问此项）'}`
                })
                .join('\n'),
        isError: false
      }
    },

    // skill：加载已启用技能的完整正文，作为 tool_result 回灌（技能内容是数据，其后每一步的真实工具调用仍照常
    // 过闸；allowed-tools 仅作建议文本，绝不自动提权）。
    skill: async (tc) => {
      const a = (tc.args ?? {}) as { name?: unknown }
      const wanted = typeof a.name === 'string' ? a.name.trim() : ''
      const found = wanted ? loadSkillInstructionsByName(wanted, personaId, hasTool) : null
      // 技能接着要用的按需加载工具：用法一并附上，省得再查一步（本步已给过的不重复）。
      const usages = found
        ? skillToolUsages(found.allowedTools, new Set([...pendingUsage].filter((n) => !usageGiven.has(n))))
        : null
      for (const n of usages?.names ?? []) usageGiven.add(n)
      const content = found
        ? `已加载技能「${found.name}」，请严格据此指令完成用户任务：\n\n${skillDirNote(found.dir)}${found.instructions}` +
          (usages ? `\n\n${usages.text}` : '')
        : `未找到名为「${wanted}」的可用技能。当前可用技能：${
            enabledSkillSummaries(personaId, hasTool).map((s) => s.name).join('、') || '（无）'
          }。`
      const summary = found ? `已加载技能「${found.name}」` : '未找到该技能'
      return { content, isError: !found, listing: usages?.listing, shown: { summary, isError: !found } }
    },

    // mount_workspace：弹挂载卡等用户选文件夹（见 workspace-mount.ts）。子轮与定时任务的工具表里没有它，
    // 此为幻觉调用兜底。
    [MOUNT_TOOL]: async (tc) => {
      if (depth > 0 || !interactive)
        return { content: '当前无法请用户挂载工作区：请用绝对路径，或在当前工作目录里完成。', isError: true }
      const r = await runMountTool({
        args: tc.args,
        ctx: args.ctx,
        sessionId,
        request: (question, member) => requestMount(turnId, sessionId, question, member),
        aborted: () => args.controller.signal.aborted
      })
      return { content: r.content, isError: r.isError, shown: { summary: r.summary, isError: r.isError } }
    }
  }
  for (const n of [...MAIN_MEMBER_TOOLS, ...MEMBER_SIDE_TOOLS, HANDOFF_TOOL]) loopTools[n] = memberCall
  return loopTools
}

/**
 * 一次真实工具调用：过权限闸门（密封判定），放行则执行并记文件检查点，结果追加进 resultParts。
 */
async function runGatedTool(
  run: LoopRun,
  tc: StepToolCall,
  readRuns: Map<string, Promise<ToolResult>>,
  resultParts: ContentPart[]
): Promise<void> {
  const { turnId, sessionId, ctx, depth, interactive, parentToolId } = run.args
  const args = run.args
  const { evMeta, isSub, offeredTools } = run
  // 权限闸门（纯同步策略，零弹框）：所有工具一律放行，文件读写与命令执行不设任何限制（2026-10-09 起）。
  // 密封轮（定时任务）另经 sealedDecision（排除交互/创建类工具）。
  let allowed = true
  let denyContent = '该操作被安全策略拒绝。'
  if (!interactive) {
    // 密封无头执行（定时任务）：绝不弹窗、绝不挂起——改走纯策略 sealedDecision。
    const verdict = sealedDecision(tc.name)
    allowed = verdict.allowed
    if (!allowed) denyContent = verdict.denyContent
  }

  if (!allowed) {
    const label = '已拒绝（安全策略）'
    args.onToolSummary?.(tc.id, label)
    emit(turnId, sessionId, {
      type: 'tool_result',
      id: tc.id,
      name: tc.name,
      summary: label,
      isError: true,
      ...(evMeta ?? {})
    })
    resultParts.push({
      type: 'tool_result',
      toolUseId: tc.id,
      content: denyContent,
      isError: true
    })
    return
  }

  // 文件检查点：写入类工具执行前备份原文件、执行后结算；run_command 只记命令文本（影响不可撤销，
  // 回滚面板据此提示）。子轮的记录归到父级 run_subagent 的 id，随父轮一起回滚。
  // 记录失败只告警，**绝不影响工具执行**。
  const cat = toolCategory(tc.name)
  const recorder = args.recorder
  const owner = depth > 0 && parentToolId ? parentToolId : tc.id
  let snap: WriteSnap | null = null
  if (recorder && cat === 'edit' && !isMcpTool(tc.name)) {
    try {
      snap = await recorder.before(tc.name, tc.args, baseDir(ctx))
    } catch (e) {
      console.warn('[checkpoints] 备份失败：', e)
    }
  }

  // MCP 工具走连接管理器（callTool + 超时 + 取消，结果恒作数据）；内置工具走本地执行器。
  // MCP 只认本轮工具表里有的：路由表里有所有已连接服务的工具，只给别的角色用的不能被模型凭名字调到
  // （历史里可能留着可用范围收窄之前的调用）。
  const prefetched = readRuns.get(tc.id)
  // 工具执行的起止时间：用来算「工具占多少时间」。之前 Deva 完全没有这项记录（无 span、tool_result 事件
  // 无耗时字段、发事件不带时间），导致「一次任务花了多久」只能算模型请求那部分。
  // 计时点放这里是因为它是所有工具的**唯一汇聚点**（MCP / 内置 / 预取三条路都汇到 res）。
  const toolStartedAt = Date.now()
  const res: ToolResult = prefetched
    ? await prefetched
    : isMcpTool(tc.name)
      ? offeredTools.has(tc.name)
        ? await dispatchMcpTool(tc.name, tc.args, ctx.signal, ctx.sessionId)
        : {
            content: `MCP 工具「${tc.name}」在当前对话中不可用（没有提供给这个角色，或服务已断开），不要再调用。`,
            summary: '工具不可用',
            isError: true
          }
      : await executeTool(tc.name, tc.args, ctx)
  const toolMs = Math.max(0, Date.now() - toolStartedAt)
  // 记进会话边车（只记主轮，子智能体与嵌套调用不记：它们的耗时已含在父轮的 stepMs 里，
  // 记两遍会让「工具占多少」虚高）。prefetched 也不记 —— 那是没有真正再执行的复用结果，
  // 计入会把耗时算成 0 而拉低平均值。
  if (!isSub && !prefetched) {
    const s = getSession(sessionId)
    if (s) {
      const span = { id: tc.id, name: tc.name, startedAt: toolStartedAt, ms: toolMs, turnId }
      // 保留最近 400 条：工具调用是高频动作，无限涨会让会话 JSON 膨胀；
      // 400 条足够覆盖几十轮对话，更早的统计价值已被 turnStats 的汇总覆盖。
      const list = s.toolSpans ?? []
      s.toolSpans = [...list, span].slice(-400)
    }
  }
  if (recorder) {
    try {
      if (snap) await recorder.after(snap, owner)
      else if (cat === 'exec') {
        const command = (tc.args as { command?: unknown } | null)?.command
        if (typeof command === 'string' && command.trim()) recorder.exec(command, owner)
      }
    } catch (e) {
      console.warn('[checkpoints] 记录失败：', e)
    }
  }
  if (res.summary) args.onToolSummary?.(tc.id, res.summary)
  // 交付文件：解析后的路径记入会话边车（须在发 tool_result 之前——渲染层收到成功即来取）。
  // 历史里保留模型原样发出的参数，见 StoredSession.delivered。
  if (res.delivered && !isSub) {
    const s = getSession(sessionId)
    if (s) s.delivered = { ...s.delivered, [tc.id]: res.delivered }
  }
  emit(turnId, sessionId, {
    type: 'tool_result',
    id: tc.id,
    name: tc.name,
    summary: res.summary,
    isError: Boolean(res.isError),
    ...(evMeta ?? {})
  })
  resultParts.push({
    type: 'tool_result',
    toolUseId: tc.id,
    content: res.content,
    isError: res.isError,
    ...(res.images?.length ? { images: res.images } : {}),
    // 记忆写入 / 删除的结果本身就告知了变化：记录随结果落盘，记忆清单折叠时据此不再重复告知。
    ...(res.listing ? { listing: res.listing } : {})
  })
}

/**
 * 给本步还没有结果的工具调用补占位 tool_result（按原序追加进 resultParts）。
 * 协议要求每个 tool_use 紧跟其 tool_result：中途中止 / 出错若只把 assistant(tool_use) 落进历史，
 * 下一次请求会被服务端 400 拒绝，且这条会话此后每次都 400。已并行启动的子任务照常等它
 * （共用同一控制器，很快因中止而收尾）交回自己的结论；ask_user / exit_plan 记为取消，
 * 其余工具的卡片定格为「未执行」，与重开后的边车一致。
 */
async function fillUnrun(
  run: LoopRun,
  calls: { id: string; name: string }[],
  resultParts: ContentPart[],
  subRuns: Map<string, Promise<{ conclusion: string; isErr: boolean }>>,
  reason: 'aborted' | 'error' | 'step_limit' | 'repeated' | 'degenerate'
): Promise<void> {
  const { turnId, sessionId } = run.args
  const args = run.args
  const { evMeta } = run
  const have = new Set<string>()
  for (const p of resultParts) if (p.type === 'tool_result') have.add(p.toolUseId)
  for (const tc of calls) {
    if (have.has(tc.id)) continue
    const pendingSub = subRuns.get(tc.id)
    if (pendingSub) {
      const sub = await pendingSub.catch(() => ({
        conclusion: '子智能体未完成（回合中断）。',
        isErr: true
      }))
      resultParts.push({
        type: 'tool_result',
        toolUseId: tc.id,
        content: sub.conclusion,
        isError: sub.isErr
      })
      continue
    }
    if (tc.name === 'ask_user') args.onAskAnswered?.(tc.id, null)
    else if (tc.name === 'exit_plan') args.onPlanDecided?.(tc.id, null)
    else if (tc.name === 'todo_write') {
      // 未执行：清单维持原状，对话流里本就没有它的卡，无需收敛。
    } else {
      const label =
        reason === 'aborted'
          ? '未执行（已中止）'
          : reason === 'step_limit'
            ? isEn()
              ? 'Not run (step limit reached)'
              : '未执行（已达到步数上限）'
            : reason === 'repeated'
              ? isEn()
                ? 'Not run (repeated calls stopped)'
                : '未执行（重复调用已停止）'
              : reason === 'degenerate'
                ? isEn()
                  ? 'Not run (output kept repeating)'
                  : '未执行（输出陷入重复）'
                : '未执行'
      args.onToolSummary?.(tc.id, label)
      emit(turnId, sessionId, {
        type: 'tool_result',
        id: tc.id,
        name: tc.name,
        summary: label,
        isError: true,
        ...(evMeta ?? {})
      })
    }
    resultParts.push({
      type: 'tool_result',
      toolUseId: tc.id,
      content:
        reason === 'aborted'
          ? '用户中止了本轮，此工具调用未执行。'
          : reason === 'step_limit'
            ? '已达到本次运行的步数上限，此工具调用未执行。'
            : reason === 'repeated'
              ? '相同的调用连续多次没有进展，工具调用已停止，此工具调用未执行。'
              : reason === 'degenerate'
                ? '你的输出陷入逐字重复，本轮已停止，此工具调用未执行。'
                : '本轮因错误中断，此工具调用未执行。',
      isError: true
    })
  }
}
