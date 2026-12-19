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
  type ImagePart,
  type Message,
  type StopReason,
  type StreamEvent
} from './types'
import type { EffortRequest } from '../../shared/effort'
import { isEn } from '../locale'

/**
 * OpenAI Chat Completions 风味适配器（兼容 DeepSeek / Moonshot / 智谱 / Qwen / Ollama 等）。
 * 端点：POST {baseURL}/chat/completions（stream:true）。
 * 归一化要点：工具结果拆成独立 {role:'tool'} 消息；tool_calls 增量按 index 拼接。
 */

/** OpenAI 富内容块（多模态 user 消息用）。 */
type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null | OpenAIContentPart[]
  tool_call_id?: string
  /** DeepSeek 思考模式下回放的助手消息必须带此字段（本应用不留思维链，补空串），见 thinkingFields。 */
  reasoning_content?: string
  tool_calls?: {
    id: string
    type: 'function'
    function: { name: string; arguments: string }
    /** Gemini 的思考签名，见 geminiSignature。 */
    extra_content?: { google: { thought_signature: string } }
  }[]
}

/**
 * Gemini 对没有签名的工具调用认的占位签名（官方给的兜底值）：跳过校验，代价是这一步没有思考上下文可接。
 * 只用于拿不到真签名的调用——别的模型留下的历史、参数残缺的调用、本修复之前的旧对话。
 */
const GEMINI_SKIP_SIGNATURE = 'skip_thought_signature_validator'

/** 请求是否发往 Gemini（官方的 OpenAI 兼容端点，或经中转但模型名带 gemini）。 */
function isGemini(baseURL: string, model: string): boolean {
  return /gemini/i.test(model) || /generativelanguage\.googleapis\.com/i.test(baseURL)
}

/**
 * 回放一条助手消息里第 index 个工具调用时要带的 Gemini 思考签名。Gemini 3 起每一步的第一个工具调用
 * 必须带签名，缺了整个请求 400（issue #74）；同一步并行的其余调用本来就没有签名。故有真签名的原样带回，
 * 第一个调用没有的补占位签名。只对 Gemini 发：别家不认 extra_content 字段。
 */
function geminiSignature(
  gemini: boolean,
  part: Extract<ContentPart, { type: 'tool_use' }>,
  index: number
): { extra_content?: { google: { thought_signature: string } } } {
  if (!gemini) return {}
  const signature = part.signature ?? (index === 0 ? GEMINI_SKIP_SIGNATURE : undefined)
  return signature ? { extra_content: { google: { thought_signature: signature } } } : {}
}

function imageUrlPart(p: ImagePart): OpenAIContentPart {
  return { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } }
}

/** 把归一化消息展开成 OpenAI 消息序列（一条 assistant 的工具结果会裂成多条 tool 消息）。 */
function mapMessages(system: string | undefined, messages: Message[], gemini: boolean): OpenAIMessage[] {
  const out: OpenAIMessage[] = []
  if (system) out.push({ role: 'system', content: system })

  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content })
      continue
    }

    if (m.role === 'assistant') {
      const text = m.content
        .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('')
      const toolUses = m.content.filter(
        (p): p is Extract<ContentPart, { type: 'tool_use' }> => p.type === 'tool_use'
      )
      out.push({
        role: 'assistant',
        content: text || null,
        tool_calls: toolUses.length
          ? toolUses.map((t, i) => ({
              id: t.id,
              type: 'function' as const,
              function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
              ...geminiSignature(gemini, t, i)
            }))
          : undefined
      })
      continue
    }

    // user 消息：文本/图片合并为一条 user；tool_result 各成一条 tool 消息
    const texts: string[] = []
    const images: OpenAIContentPart[] = []
    for (const p of m.content) {
      if (p.type === 'text') texts.push(p.text)
      else if (p.type === 'image') images.push(imageUrlPart(p))
      else if (p.type === 'document')
        // OpenAI Chat 无原生 PDF 通道：降级为文字说明，避免上下文断裂
        texts.push(`[附加文档：${p.name ?? '未命名'}（当前模型不支持直接读取其内容）]`)
      else if (p.type === 'tool_result') {
        out.push({ role: 'tool', tool_call_id: p.toolUseId, content: p.content })
        // tool 消息只收文本：工具返回的图片改挂到紧随这些 tool 消息之后的 user 消息里（下方统一出口）。
        if (p.images?.length) {
          texts.push(toolImagesNote(p.images))
          for (const img of p.images) images.push(imageUrlPart(img))
        }
      }
    }
    if (images.length) {
      const parts: OpenAIContentPart[] = []
      if (texts.length) parts.push({ type: 'text', text: texts.join('\n') })
      parts.push(...images)
      out.push({ role: 'user', content: parts })
    } else if (texts.length) {
      out.push({ role: 'user', content: texts.join('\n') })
    }
  }
  return out
}

/**
 * 思考参数 → OpenAI Chat 请求字段（格式见 shared/effort.ts 的 ThinkFormat）。未选等级时返回空对象，
 * 请求体与改造前逐字节一致。国产家族先发各自的开思考开关，能调档的再附标准 reasoning_effort；
 * 按预算调档的型号（通义 3.7 及更早）改附 thinking_budget——它与 reasoning_effort 同传即 400，
 * 故二者互斥（能力表已保证同一档只出其中一个）。
 */
function thinkingFields(e: EffortRequest | undefined): Record<string, unknown> {
  if (!e) return {}
  const level = e.budget
    ? { thinking_budget: e.budget }
    : e.effort
      ? { reasoning_effort: e.effort }
      : {}
  switch (e.format) {
    case 'deepseek':
      return { thinking: { type: 'enabled' }, ...level }
    case 'zai':
      return { thinking: { type: 'enabled', clear_thinking: false }, ...level }
    case 'qwen':
      return { enable_thinking: true, ...level }
    default:
      return level
  }
}

/**
 * 输出上限的字段名：OpenAI 官方（含 Azure）的推理模型（o 系、GPT-5）只认 max_completion_tokens，
 * 发 max_tokens 直接 400；官方的非推理模型也认它。其余兼容服务商（DeepSeek / 通义 / 中转等）仍用 max_tokens。
 */
function outputLimitField(baseURL: string): 'max_tokens' | 'max_completion_tokens' {
  let host = ''
  try {
    host = new URL(baseURL).hostname.toLowerCase()
  } catch {
    return 'max_tokens'
  }
  return host === 'api.openai.com' || host.endsWith('.openai.azure.com')
    ? 'max_completion_tokens'
    : 'max_tokens'
}

function mapFinishReason(raw: string | null | undefined, strict = false): StopReason {
  switch (raw) {
    case 'stop':
      return 'end_turn'
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'content_filter':
    case 'sensitive': // 智谱：内容被安全审核拦截
      return 'refusal'
    case 'length':
      return 'max_tokens'
    default:
      return strict ? 'error' : 'end_turn'
  }
}

interface PendingCall {
  id: string
  name: string
  args: string
  /** Gemini 随调用给的思考签名，见 geminiSignature。 */
  signature?: string
}

export async function* streamOpenAI(
  cfg: AdapterConfig,
  req: GenerateRequest,
  { fetchModel, describeNetError, textOnly }: {
    fetchModel: (url: string, init: RequestInit) => Promise<Response>
    describeNetError: (error: unknown) => string
    textOnly?: boolean
  }
): AsyncGenerator<StreamEvent> {
  const url = `${cfg.baseURL.replace(/\/$/, '')}/chat/completions`
  const messages = mapMessages(req.system, req.messages, isGemini(cfg.baseURL, req.model))
  // DeepSeek 思考模式要求每条回放的助手消息都带 reasoning_content（缺了即 400）。本应用不留思维链，
  // 补空串即可满足（pi-ai 同样如此兜底）。
  if (req.effort?.reasoningField)
    for (const m of messages) if (m.role === 'assistant') m.reasoning_content ??= ''
  const body = {
    model: req.model,
    messages,
    tools: req.tools?.map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.inputSchema }
    })),
    temperature: req.temperature,
    [outputLimitField(cfg.baseURL)]: req.maxTokens,
    // 思考等级（已按模型能力表映射）。不认这些参数的服务商会 400，引擎记住后去掉重发。
    ...thinkingFields(req.effort),
    stream: true,
    stream_options: { include_usage: true }
  }

  let res: Response
  try {
    res = await fetchModel(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey}`,
        ...cfg.headers
      },
      body: JSON.stringify(body),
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

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    yield {
      type: 'error',
      error: httpError(res.status, text, res.headers.get('retry-after'), Boolean(req.effort))
    }
    yield { type: 'done', stopReason: 'error' }
    return
  }

  // index -> 正在拼接的 tool_call
  const calls = new Map<number, PendingCall>()
  // 最近一次拼接的 tool_call 下标：增量不带 index 时据此归位（见下方拼接处）。
  let lastIndex = -1
  let stopReason: StopReason = 'end_turn'
  let inputTokens = 0
  let outputTokens = 0
  let cacheRead = 0
  let finished = false

  const flushCalls = function* (): Generator<StreamEvent> {
    const indices = [...calls.keys()].sort((a, b) => a - b)
    const broken: { id: string; name: string; raw: string }[] = []
    for (const i of indices) {
      const c = calls.get(i)!
      const args = parseToolArgs(c.args)
      if (args === undefined) broken.push({ id: c.id, name: c.name, raw: c.args })
      else
        yield {
          type: 'tool_call',
          id: c.id,
          name: c.name,
          args,
          ...(c.signature ? { signature: c.signature } : {})
        }
    }
    calls.clear()
    // flush 时 stopReason 已定（finish_reason 到达后，或流末兜底改写之后）。
    yield* settleBrokenCalls(broken, stopReason)
  }

  try {
    // The headless transport supplies an overall deadline and keeps error details opaque.
    for await (const { data } of iterateSSE(res, textOnly ? 0 : STREAM_IDLE_MS)) {
      if (data === '[DONE]') {
        finished = true
        break
      }
      let chunk: Record<string, unknown>
      try {
        chunk = JSON.parse(data)
      } catch {
        continue
      }

      // 带内错误块：不少网关用 HTTP 200 + `data: {"error":{...}}` 报错（配额耗尽、内容拦截、
      // 上游 5xx 等）。这类块没有 choices，若只管 choices 就会被静默跳过 —— 本轮遂以
      // 「自然结束 + 零正文」收场，用户只看到一句语焉不详的空回合提示。必须原样上报。
      const inband = chunk.error as { message?: string; code?: string; type?: string } | undefined
      if (inband && !Array.isArray(chunk.choices)) {
        if (textOnly) {
          yield { type: 'done', stopReason: 'error' }
          return
        }
        const message =
          inband.message ??
          inband.code ??
          inband.type ??
          (isEn() ? 'The server returned an unspecified error' : '服务端返回了未说明的错误')
        // 按正文归类（上下文超限等，见 inbandError）：错误码也并进去，个别网关只在 code 里写 context_length_exceeded。
        const error = inbandError(`${message} ${inband.code ?? ''}`, { kind: 'server', retryable: false, message })
        yield { type: 'error', error }
        yield { type: 'done', stopReason: 'error' }
        return
      }

      const usage = chunk.usage as {
        prompt_tokens?: number
        completion_tokens?: number
        /** OpenAI 口径：命中量是 prompt_tokens 的子集 */
        prompt_tokens_details?: { cached_tokens?: number }
        /** DeepSeek 口径：命中 / 未命中分列，相加等于 prompt_tokens */
        prompt_cache_hit_tokens?: number
        prompt_cache_miss_tokens?: number
      } | null
      if (usage) {
        if (usage.prompt_tokens) inputTokens = usage.prompt_tokens
        if (usage.completion_tokens) outputTokens = usage.completion_tokens
        // 两家都是**服务端自动前缀缓存**（无需请求参数、不额外收写入费），故只有命中量、没有写入量。
        // prompt_tokens 本就是含命中的总量，不必再加。
        const hit = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens
        if (hit) cacheRead = hit
        // 个别网关只透传 DeepSeek 的命中/未命中两段而不给 prompt_tokens，此时相加兜底出总量。
        if (
          !usage.prompt_tokens &&
          (usage.prompt_cache_hit_tokens || usage.prompt_cache_miss_tokens)
        )
          inputTokens =
            (usage.prompt_cache_hit_tokens ?? 0) + (usage.prompt_cache_miss_tokens ?? 0)
      }

      const choice = (chunk.choices as unknown[] | undefined)?.[0] as
        | {
            delta?: {
              content?: string | null
              reasoning_content?: string | null
              /** 结构化拒绝文本（OpenAI 及兼容网关在拒绝时改走此字段，content 为空）。 */
              refusal?: string | null
              function_call?: unknown
              tool_calls?: {
                index?: number
                id?: string
                function?: { name?: string; arguments?: string }
                extra_content?: { google?: { thought_signature?: string } }
              }[]
            }
            finish_reason?: string | null
          }
        | undefined
      if (!choice) continue

      const delta = choice.delta
      if (textOnly && (delta?.tool_calls?.length || delta?.function_call || mapFinishReason(choice.finish_reason) === 'tool_use')) {
        yield { type: 'done', stopReason: 'tool_use' }
        return
      }
      if (delta?.content) yield { type: 'text_delta', text: delta.content }
      // DeepSeek-R1 等把思维链放在 reasoning_content
      if (delta?.reasoning_content) yield { type: 'thinking_delta', text: delta.reasoning_content }
      // 拒绝走的是 refusal 字段而非 content：不接这一路，整轮就会「什么都没返回」——
      // 模型明明解释了为何不做，用户却只看到一条空回合提示。作为正文展示。
      if (delta?.refusal) yield { type: 'text_delta', text: delta.refusal }

      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          // Gemini 的兼容端点有时不给 index：id 与正在拼的那个不同就是新的一个调用，否则接着拼上一个
          //（都落到同一个键上的话，并行调用的参数会被拼成一串坏 JSON）。
          const prevId = calls.get(lastIndex)?.id
          const index =
            tc.index ?? (tc.id && prevId && tc.id !== prevId ? lastIndex + 1 : Math.max(lastIndex, 0))
          lastIndex = index
          const cur: PendingCall = calls.get(index) ?? { id: '', name: '', args: '' }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name = tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
          const signature = tc.extra_content?.google?.thought_signature
          if (signature) cur.signature = signature
          calls.set(index, cur)
        }
      }

      if (choice.finish_reason) {
        if (textOnly) {
          finished = true
          stopReason = mapFinishReason(choice.finish_reason, true)
          break
        }
        // 智谱：network_error = 模型推理异常，本步输出不完整——按可重试错误上报，引擎丢弃残缺尾部重发本步。
        if (choice.finish_reason === 'network_error') {
          yield {
            type: 'error',
            error: {
              kind: 'server',
              retryable: true,
              message: isEn()
                ? 'The model failed during inference (finish_reason: network_error)'
                : '服务端推理异常（finish_reason: network_error）'
            }
          }
          yield { type: 'done', stopReason: 'error' }
          return
        }
        stopReason = mapFinishReason(choice.finish_reason)
        if (stopReason === 'tool_use') yield* flushCalls()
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

  if (textOnly && !finished) {
    yield { type: 'done', stopReason: 'error' }
    return
  }

  // 残留未 flush 的工具调用：finish_reason=length / 内容拦截（截在参数中途——照实上报原因，不改写成
  // tool_use），或个别实现不带 finish_reason、或带的是 stop（兜底按工具调用收尾）。
  if (calls.size) {
    if (stopReason === 'end_turn') stopReason = 'tool_use'
    yield* flushCalls()
  }

  if (inputTokens || outputTokens)
    yield { type: 'usage', input: inputTokens, output: outputTokens, cacheRead }
  yield { type: 'done', stopReason }
}
