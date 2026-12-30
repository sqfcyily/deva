/**
 * 下一步建议（输入框 ghost 提示）：回合正常结束后，用一次不带工具的轻量请求让模型预测用户接下来最可能输入
 * 的一句话；结果以会话级事件 `suggestions` 推给渲染层，由用户按 Tab 采纳进输入框（不自动发送、不写进对话历史）。
 *
 * 独立于主循环：不占主回合的请求步数、不进上下文、不影响压缩摘要。新回合开始或会话被删即取消在途请求。
 */
import { streamChat } from '../providers'
import type { ChatModelConfig } from '../../shared/chat-protocol'
import type { Message } from '../providers/types'
import { isEn } from '../locale'
import { emit } from './chat-state'
import { buildTranscript } from './compaction'

/** 同时只保留每个会话最新一次建议请求。 */
const pending = new Map<string, AbortController>()

/** 取消某会话在途的建议请求（新回合开始 / 会话被删时调用）。 */
export function cancelNextSuggestion(sessionId: string): void {
  const ctrl = pending.get(sessionId)
  if (!ctrl) return
  pending.delete(sessionId)
  ctrl.abort()
}

/** 单次建议请求的总时长上限：建议只是锦上添花，慢了就不要了。 */
const SUGGESTION_TIMEOUT_MS = 20_000
/** 建议输出很短；留一点余量给会先吐思维链的推理模型。 */
const SUGGESTION_MAX_TOKENS = 300
/** 只取对话末尾几轮做输入，够判断下一步即可。 */
const RECENT_MESSAGES = 8
const TRANSCRIPT_MAX_CHARS = 6_000

function suggestionSystem(zh: boolean): string {
  return zh
    ? '你是一个对话助手。根据下面的对话记录，预测用户接下来最可能输入的一条简短消息（像用户自己会打的下一句话或下一步指令）。\n' +
        '要求：\n' +
        '- 用用户使用的语言，简短自然，一般不超过 30 个字；\n' +
        '- 只输出这一条建议本身，不要引号、编号、解释或任何多余文字；\n' +
        '- 如果对话没有合理的下一步，就输出空。'
    : 'You are a conversational assistant. Based on the conversation below, predict the single short message the user is most likely to type next (as if the user were typing their next sentence or instruction).\n' +
        'Rules:\n' +
        "- Use the user's language, keep it short and natural, usually under 10 words;\n" +
        '- Output only the suggestion itself, with no quotes, numbering, explanation, or extra text;\n' +
        '- If there is no sensible next step, output nothing.'
}

/** 把模型返回的原始文本收拾成一条可直接填进输入框的建议；没有可用内容返回 null。 */
function cleanSuggestion(raw: string): string | null {
  let s = raw.trim()
  if (!s) return null
  // 去掉代码围栏
  s = s.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim()
  // 模型偶尔按 JSON 数组 / 字符串返回
  if (s.startsWith('[') || s.startsWith('"')) {
    try {
      const v: unknown = JSON.parse(s)
      if (Array.isArray(v)) s = typeof v[0] === 'string' ? v[0] : ''
      else if (typeof v === 'string') s = v
    } catch {
      /* 不是 JSON，按纯文本处理 */
    }
  }
  const line = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean)
  if (!line) return null
  const cleaned = line
    .replace(/^(?:[-*•]|\d+[.)、])\s*/, '')
    .replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '')
    .trim()
  return cleaned ? cleaned.slice(0, 200) : null
}

/**
 * 回合正常结束后异步请求下一步建议；结果经 `suggestions` 事件（空 turnId，会话级）推给渲染层。
 * 失败 / 被取消 / 新回合抢先开始都静默放弃——不打扰用户，也不发错误提示。
 */
export function requestNextSuggestions(args: {
  sessionId: string
  model: ChatModelConfig
  messages: Message[]
}): void {
  const { sessionId, model, messages } = args
  cancelNextSuggestion(sessionId)
  const ctrl = new AbortController()
  pending.set(sessionId, ctrl)

  const zh = !isEn()
  const system = suggestionSystem(zh)
  const recent = buildTranscript(messages.slice(-RECENT_MESSAGES), zh ? 'zh-CN' : 'en', TRANSCRIPT_MAX_CHARS)
  if (!recent.trim()) {
    pending.delete(sessionId)
    return
  }

  const run = async (): Promise<string | null> => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ctrl.abort()
    }, SUGGESTION_TIMEOUT_MS)
    let text = ''
    let failed = false
    try {
      for await (const ev of streamChat(
        { adapter: model.adapter, providerId: model.providerId, baseURL: model.baseURL },
        {
          model: model.model,
          system,
          sessionId,
          messages: [{ role: 'user', content: recent }],
          maxTokens: SUGGESTION_MAX_TOKENS,
          signal: ctrl.signal
        }
      )) {
        if (ev.type === 'text_delta') text += ev.text
        else if (ev.type === 'error') failed = true
        else if (ev.type === 'done' && (ev.stopReason === 'error' || ev.stopReason === 'aborted')) failed = true
      }
    } catch {
      failed = true
    } finally {
      clearTimeout(timer)
    }
    if (failed || timedOut || ctrl.signal.aborted) return null
    return cleanSuggestion(text)
  }

  void run()
    .then((suggestion) => {
      // 已被新回合 / 删除取消，或已有更新的一次请求：丢弃过期结果。
      if (pending.get(sessionId) !== ctrl) return
      pending.delete(sessionId)
      if (ctrl.signal.aborted || !suggestion) return
      emit('', sessionId, { type: 'suggestions', text: suggestion })
    })
    .catch(() => {
      if (pending.get(sessionId) === ctrl) pending.delete(sessionId)
    })
}
