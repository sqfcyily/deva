import { createHash } from 'node:crypto'
import { describeNetError } from '../http'
import { fetchModel } from './request'
import { iterateSSE, STREAM_IDLE_MS } from './sse'
import {
  httpError,
  inbandError,
  parseToolArgs,
  settleBrokenCalls,
  toolImagesNote,
  type AdapterConfig,
  type ContentPart,
  type GenerateRequest,
  type Message,
  type StopReason,
  type StreamEvent
} from './types'
import { isEn } from '../locale'

/**
 * OpenAI Responses API 适配器（POST {baseURL}/responses，stream:true）。
 * 与 Chat Completions（openai.ts）并列的第二套 OpenAI 协议：面向 OpenAI 官方新接口。
 *
 * 归一化要点（与本应用的 Anthropic 风味 Message[] 对接）：
 *  - system 默认作为 `input` 首条 `{role:'developer',content:[input_text]}` 发送（与 OpenAI Responses 规范一致，
 *    同时避免部分中转/网关未把顶层 `instructions` 纳入前缀缓存）；若严格网关拒收（400 要求顶层 `instructions`
 *    或不认 `developer` 角色），自动记住该端点并切回顶层 `instructions` 重试。
 *  - 消息拍平成 Responses 的 `input` 数组：assistant 文本→{role:'assistant',content:[output_text]}，
 *    tool_use→独立 {type:'function_call',call_id,name,arguments}；user 文本/图片/PDF→{role:'user',content:[...]}，
 *    tool_result→独立 {type:'function_call_output',call_id,output}。
 *  - 工具声明用 Responses 的**扁平**形状 {type:'function',name,description,parameters}（非 Chat 的 function 嵌套）。
 *  - `call_id` 是串联 function_call ↔ function_call_output 的键：流式时取自 output_item，作 tool_call.id 上抛，
 *    结果回灌时 tool_result.toolUseId 即以此匹配。
 *
 * 无状态设计（与 anthropic.ts / openai.ts 一致）：不使用 previous_response_id、每轮重发全量历史；
 * `store:false` 不在服务端留存（隐私一致）。刻意不回传 reasoning items（本应用不持久化思维链），
 * 非推理模型与文本/单步场景完全可用；推理模型多步工具链在极端情况下可能要求 reasoning 连续性——
 * 届时可改用 Chat Completions 适配器。收到 reasoning 摘要增量仍会作为 thinking 展示（但不主动请求）。
 */

/** Responses 富内容块（input 用）。图片/文件为输入块，assistant 文本回放为 output_text。 */
type ResponsesContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string }
  | { type: 'input_file'; filename: string; file_data: string }
  | { type: 'output_text'; text: string }

/** Responses input 顶层项：消息项，或独立的函数调用/调用结果项。 */
type ResponsesInputItem =
  | { role: 'developer' | 'user' | 'assistant'; content: ResponsesContentPart[] }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }

/** 把归一化消息展开成 Responses 的 input 序列（工具调用/结果各自成独立顶层项）。 */
function mapInput(messages: Message[], system?: string): ResponsesInputItem[] {
  const out: ResponsesInputItem[] = []
  if (system) out.push({ role: 'developer', content: [{ type: 'input_text', text: system }] })

  for (const m of messages) {
    if (typeof m.content === 'string') {
      if (m.content)
        out.push({
          role: m.role,
          content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.content }]
        })
      continue
    }

    if (m.role === 'assistant') {
      const text = m.content
        .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('')
      if (text) out.push({ role: 'assistant', content: [{ type: 'output_text', text }] })
      for (const p of m.content) {
        if (p.type === 'tool_use')
          out.push({
            type: 'function_call',
            call_id: p.id,
            name: p.name,
            arguments: JSON.stringify(p.input ?? {})
          })
      }
      continue
    }

    // user 消息：先落工具结果（独立项），再把文本/图片/PDF 并成一条 user 消息。
    const parts: ResponsesContentPart[] = []
    for (const p of m.content) {
      if (p.type === 'tool_result') {
        out.push({ type: 'function_call_output', call_id: p.toolUseId, output: p.content })
        // output 按字符串发（块数组形式并非所有网关都认）；工具返回的图片与 Chat 适配器同样挪进随后的 user 消息。
        if (p.images?.length) {
          parts.push({ type: 'input_text', text: toolImagesNote(p.images) })
          for (const img of p.images)
            parts.push({ type: 'input_image', image_url: `data:${img.mediaType};base64,${img.data}` })
        }
      } else if (p.type === 'text') parts.push({ type: 'input_text', text: p.text })
      else if (p.type === 'image')
        parts.push({ type: 'input_image', image_url: `data:${p.mediaType};base64,${p.data}` })
      else if (p.type === 'document')
        parts.push({
          type: 'input_file',
          filename: p.name ?? 'document.pdf',
          file_data: `data:${p.mediaType};base64,${p.data}`
        })
    }
    if (parts.length) out.push({ role: 'user', content: parts })
  }

  return out
}

/** 累积中的函数调用（键为 Responses 的 output item id，如 fc_...）。 */
interface PendingCall {
  callId: string
  name: string
  args: string
}

/**
 * 曾因不认 `prompt_cache_key` 返回 400 的端点（进程内记忆）：
 * 少数老旧第三方 Responses 兼容网关不接受该参数，首次被拒后记住并自动去掉重发，不影响正常端点。
 */
const cacheKeyRejected = new Set<string>()

/**
 * 要求系统提示词走顶层 `instructions` 的端点（进程内记忆）：
 * 少数 Codex 反代强制校验顶层 `instructions` 必填，或老网关不认 `developer` 角色，首次 400 后自动切回并记住。
 */
const systemInInstructions = new Set<string>()

/** 400 错误是否因缺少顶层 `instructions` 或不支持 `developer` 角色所致。 */
function isDeveloperSystemRejection(body: string): boolean {
  return /\b(instructions|developer)\b|invalid.*role|unsupported.*role|role.*not.*supported/i.test(body)
}

/**
 * 由对话 id 确定性派生标准 UUID（36 字符）：
 *  - OpenAI 官方 `/responses` 用 `prompt_cache_key`（<= 64 字符）把同对话请求路由到同一缓存分片；
 *  - Codex / 第三方 Responses 网关普遍用 `prompt_cache_key` 与 `session_id` 请求头做粘性会话路由，
 *    且不少网关要求 UUID 形态（>= 21 字符）；直接发短 sessionId 或不发会导致每步漂移、0 缓存。
 * 确定性派生保证同一对话跨轮、重启恢复后始终命中同一缓存键，且不同对话互不冲突。
 */
function responsesCacheKey(sessionId: string): string {
  const hash = createHash('sha256').update('deva:responses:').update(sessionId).digest()
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export async function* streamResponses(
  cfg: AdapterConfig,
  req: GenerateRequest
): AsyncGenerator<StreamEvent> {
  const endpoint = cfg.baseURL.replace(/\/$/, '')
  const url = `${endpoint}/responses`
  const sessionKey = req.cache && req.sessionId?.trim() ? responsesCacheKey(req.sessionId.trim()) : undefined
  const mappedTools = req.tools?.map((t) => ({
    type: 'function' as const,
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
    // 严格模式要求 schema 满足额外约束（全 required + additionalProperties:false），
    // 本应用工具 schema 未必满足，关闭以免服务端 400。
    strict: false
  }))
  const buildBody = (withCacheKey: boolean, useTopInstructions: boolean): Record<string, unknown> => ({
    model: req.model,
    instructions: useTopInstructions ? req.system : undefined,
    tools: mappedTools,
    input: mapInput(req.messages, useTopInstructions ? undefined : req.system),
    // 输出上限：未指定时给 8192（与 anthropic 一致，降低长回复被截断概率）。
    max_output_tokens: req.maxTokens ?? 8192,
    temperature: req.temperature,
    // 思考等级（值已按模型能力表映射）。不请求 summary：未认证的组织请求推理摘要会被 400。
    reasoning: req.effort ? { effort: req.effort.effort } : undefined,
    // 提示缓存路由键：同对话固定路由到同一缓存分片 / 上游会话，避免 0 缓存。
    prompt_cache_key: withCacheKey ? sessionKey : undefined,
    // 无状态使用：不留存于服务端（隐私一致），亦不使用 previous_response_id。
    store: false,
    stream: true
  })

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${cfg.apiKey}`,
    // Codex / Responses 网关常用的会话粘性头；放在 cfg.headers 之前，允许用户自定义头覆盖。
    ...(sessionKey ? { session_id: sessionKey } : {}),
    ...cfg.headers
  }

  let withCacheKey = Boolean(sessionKey && !cacheKeyRejected.has(endpoint))
  let useTopInstructions = systemInInstructions.has(endpoint)
  let res!: Response
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetchModel(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildBody(withCacheKey, useTopInstructions)),
        signal: req.signal
      })
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') {
        yield { type: 'done', stopReason: 'aborted' }
        return
      }
      yield { type: 'error', error: { kind: 'network', retryable: true, message: describeNetError(e) } }
      yield { type: 'done', stopReason: 'error' }
      return
    }

    if (res.ok) break
    const text = await res.text().catch(() => '')
    // 少数网关要求顶层 instructions 或不认 developer 角色：记住该端点并切回顶层 instructions 立即重试。
    if (!useTopInstructions && req.system && res.status === 400 && isDeveloperSystemRejection(text)) {
      systemInInstructions.add(endpoint)
      useTopInstructions = true
      continue
    }
    // 少数兼容网关不认 prompt_cache_key：记住该端点并去掉该字段立即重试。
    if (withCacheKey && res.status === 400 && /prompt_cache_key/i.test(text)) {
      cacheKeyRejected.add(endpoint)
      withCacheKey = false
      continue
    }
    yield {
      type: 'error',
      error: httpError(res.status, text, res.headers.get('retry-after'), Boolean(req.effort))
    }
    yield { type: 'done', stopReason: 'error' }
    return
  }

  // output item id -> 累积中的函数调用
  const calls = new Map<string, PendingCall>()
  /** 参数 JSON 解析失败的调用，流结束后按截断与否定性（见 settleBrokenCalls）。 */
  const broken: { id: string; name: string; raw: string }[] = []
  let stopReason: StopReason = 'end_turn'
  let sawTool = false
  let inputTokens = 0
  let outputTokens = 0
  let cacheRead = 0

  const takeUsage = (evt: Record<string, unknown>): void => {
    type ResponsesUsage = {
      input_tokens?: number
      output_tokens?: number
      prompt_tokens?: number
      completion_tokens?: number
      input_tokens_details?: { cached_tokens?: number }
      prompt_tokens_details?: { cached_tokens?: number }
      cache_read_input_tokens?: number
    }
    const usage =
      (evt.response as { usage?: ResponsesUsage } | undefined)?.usage ??
      (evt.usage as ResponsesUsage | undefined)
    if (!usage) return
    const inp = usage.input_tokens ?? usage.prompt_tokens
    const out = usage.output_tokens ?? usage.completion_tokens
    if (inp) inputTokens = inp
    if (out) outputTokens = out
    // Responses API 的 input_tokens 已是含缓存命中的总量，cached_tokens 只是其中命中的那部分。
    const hit =
      usage.input_tokens_details?.cached_tokens ??
      usage.prompt_tokens_details?.cached_tokens ??
      usage.cache_read_input_tokens
    if (hit) cacheRead = hit
  }

  try {
    for await (const { data } of iterateSSE(res, STREAM_IDLE_MS)) {
      if (data === '[DONE]') break
      let evt: Record<string, unknown>
      try {
        evt = JSON.parse(data)
      } catch {
        continue
      }
      const type = evt.type as string

      if (type === 'response.output_text.delta') {
        const delta = evt.delta
        if (typeof delta === 'string' && delta) yield { type: 'text_delta', text: delta }
      } else if (
        type === 'response.reasoning_summary_text.delta' ||
        type === 'response.reasoning_text.delta'
      ) {
        // 推理模型的思维摘要（仅在服务端产出时到达）——作为思考展示，本应用不持久化。
        const delta = evt.delta
        if (typeof delta === 'string' && delta) yield { type: 'thinking_delta', text: delta }
      } else if (type === 'response.refusal.delta') {
        // 结构化拒绝文本（同 Chat Completions 的 delta.refusal）：作为正文展示，别丢。
        const delta = evt.delta
        if (typeof delta === 'string' && delta) yield { type: 'text_delta', text: delta }
      } else if (type === 'response.output_item.added') {
        const item = evt.item as { id?: string; type?: string; call_id?: string; name?: string }
        if (item?.type === 'function_call' && item.id)
          calls.set(item.id, { callId: item.call_id ?? '', name: item.name ?? '', args: '' })
      } else if (type === 'response.function_call_arguments.delta') {
        const c = calls.get(evt.item_id as string)
        if (c && typeof evt.delta === 'string') c.args += evt.delta
      } else if (type === 'response.output_item.done') {
        const item = evt.item as {
          id?: string
          type?: string
          call_id?: string
          name?: string
          arguments?: string
        }
        if (item?.type === 'function_call') {
          const acc = item.id ? calls.get(item.id) : undefined
          const callId = item.call_id ?? acc?.callId ?? ''
          const name = item.name ?? acc?.name ?? ''
          // done 事件里的 arguments 为权威全量；缺失时回落流式累积。
          const rawArgs = typeof item.arguments === 'string' ? item.arguments : (acc?.args ?? '')
          if (item.id) calls.delete(item.id)
          const parsed = parseToolArgs(rawArgs)
          // 解析不了先扣下：截断原因（response.incomplete）在其后才到，届时再定性。
          if (parsed === undefined) broken.push({ id: callId, name, raw: rawArgs })
          else {
            sawTool = true
            yield { type: 'tool_call', id: callId, name, args: parsed }
          }
        }
      } else if (type === 'response.completed' || type === 'response.done') {
        takeUsage(evt)
      } else if (type === 'response.incomplete') {
        takeUsage(evt)
        const reason = (evt.response as { incomplete_details?: { reason?: string } })
          ?.incomplete_details?.reason
        if (reason === 'max_output_tokens') stopReason = 'max_tokens'
        else if (reason === 'content_filter') stopReason = 'refusal'
      } else if (type === 'response.failed') {
        takeUsage(evt)
        const err = (evt.response as { error?: { message?: string; code?: string } })?.error
        const message = err?.message ?? (isEn() ? 'Generation failed' : '生成失败')
        yield {
          type: 'error',
          error: inbandError(`${message} ${err?.code ?? ''}`, { kind: 'server', retryable: false, message })
        }
        yield { type: 'done', stopReason: 'error' }
        return
      } else if (type === 'error') {
        const message =
          typeof evt.message === 'string'
            ? evt.message
            : ((evt.error as { message?: string })?.message ?? (isEn() ? 'Stream error' : '流式错误'))
        yield { type: 'error', error: inbandError(message, { kind: 'server', retryable: false, message }) }
        yield { type: 'done', stopReason: 'error' }
        return
      }
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') {
      yield { type: 'done', stopReason: 'aborted' }
      return
    }
    yield { type: 'error', error: { kind: 'network', retryable: true, message: describeNetError(e) } }
    yield { type: 'done', stopReason: 'error' }
    return
  }

  // 残缺的调用：截断时连 output_item.done 都没等到的也算上；非截断的坏 JSON 同样如实上报（见 settleBrokenCalls）。
  if (stopReason === 'max_tokens')
    for (const c of calls.values()) broken.push({ id: c.callId, name: c.name, raw: c.args })
  else if (broken.length) sawTool = true
  yield* settleBrokenCalls(broken, stopReason)

  // 有工具调用即按 tool_use 收尾——但不覆盖 max_tokens：截断须如实上报（带着工具调用时
  // 主循环本来就会继续，不靠这个 stopReason）。
  if (sawTool && stopReason !== 'max_tokens') stopReason = 'tool_use'

  if (inputTokens || outputTokens)
    yield { type: 'usage', input: inputTokens, output: outputTokens, cacheRead }
  yield { type: 'done', stopReason }
}
