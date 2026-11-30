import { ipcMain } from 'electron'
import { describeNetError, httpFetch } from '../http'
import { getSecret } from './secrets'
import { opencodeModelsURL, providerHeaders } from '../providers/opencode'
import { httpError, type ErrorKind, type NormalizedError } from '../providers/types'
import { extractContextWindow, replaceUpstreamWindows } from './model-catalog'

/**
 * 服务商探针（主进程）：拉取模型清单。
 * 与流式对话共用密钥解密（getSecret，绝不外泄明文）与错误归一化（httpError）。
 * 只在主进程发起 HTTP，渲染层只拿到 {ok, models, kind, message} 结果。
 */

type AdapterKind = 'anthropic' | 'openai' | 'responses'

interface ProbeConfig {
  adapter: AdapterKind
  providerId: string
  baseURL: string
}

interface ListModelsResult {
  ok: boolean
  models?: string[]
  kind?: ErrorKind
  message?: string
}

const TIMEOUT_MS = 15_000

function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/** 带超时的 fetch；超时按 AbortError 抛出，交由 networkError 归一。 */
async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    return await httpFetch(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

function networkError(e: unknown): NormalizedError {
  const aborted = (e as Error)?.name === 'AbortError'
  return {
    kind: 'network',
    retryable: true,
    message: aborted ? `请求超时（${TIMEOUT_MS / 1000}s）` : describeNetError(e)
  }
}

/** 从各家 /models 响应中抽取模型 ID（OpenAI: data[].id；个别实现: models[].id/name）。 */
function extractModelIds(json: unknown): string[] {
  return extractModelEntries(json)
    .map(([, id]) => id)
    .sort((a, b) => a.localeCompare(b))
}

/**
 * 抽取模型条目为 [原始条目, id] 对，供 extractModelIds 与上游窗口提取共用。
 * 顺带提取的原因：中转网关常把上游的上下文字段（context_length / max_model_len 等）原样透传，
 * 这正是正则表最失灵的来源，拉清单时零成本采信（见 model-catalog.ts）。
 */
function extractModelEntries(json: unknown): [unknown, string][] {
  const arr = modelEntryArray(json)
  if (!arr) return []
  const seen = new Set<string>()
  const out: [unknown, string][] = []
  for (const it of arr) {
    const o = it as { id?: unknown; name?: unknown }
    const id = typeof o?.id === 'string' ? o.id : typeof o?.name === 'string' ? o.name : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push([it, id])
  }
  return out
}

/**
 * 响应结构是否为可识别的模型清单（OpenAI: data[]；个别实现: models[]）。是则返回该数组（可为空——
 * 合法的空清单）；解析失败 / HTML 错误页 / 结构不认识返回 null。用于区分「真空」与「坏响应」：
 * 只有确认真清单才允许替换上游窗口缓存，坏响应必须保留 last-known-good（review 问题四）。
 */
function modelEntryArray(json: unknown): unknown[] | null {
  if (!json || typeof json !== 'object') return null
  const root = json as { data?: unknown; models?: unknown }
  if (Array.isArray(root.data)) return root.data
  if (Array.isArray(root.models)) return root.models
  return null
}

export function registerProviderIpc(): void {
  // 拉取模型清单：GET /models（OpenAI 风味）或 /v1/models（Anthropic），失败时 UI 退回手动输入。
  ipcMain.handle('provider:list-models', async (_e, cfg: ProbeConfig): Promise<ListModelsResult> => {
    const apiKey = (await getSecret(cfg.providerId)) ?? ''
    const base = normalizeBase(cfg.baseURL)
    // 清单地址：opencode 网关只在推理根下给 /v1/models（各 API 路径下没有清单，照常规拼法必 404）；
    // 同一份清单服务三套协议——网关对每个模型都提供了跨协议翻译，故不按适配器筛选。
    const url =
      opencodeModelsURL(base) ?? (cfg.adapter === 'anthropic' ? `${base}/v1/models` : `${base}/models`)
    const authHeaders: Record<string, string> =
      cfg.adapter === 'anthropic'
        ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
        : { authorization: `Bearer ${apiKey}` }
    try {
      const res = await fetchWithTimeout(url, {
        headers: { ...authHeaders, ...providerHeaders(base, cfg.providerId) }
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        const err = httpError(res.status, text)
        return { ok: false, kind: err.kind, message: err.message }
      }
      const json = await res.json().catch(() => null)
      // 只有确认识别为模型清单（哪怕空数组），才整体替换该端点的上游窗口记录；解析失败 / HTML 错误页 /
      // 结构异常时跳过替换，保留 last-known-good——否则一次抖动就把持久化的窗口全清空（review 问题四）。
      if (modelEntryArray(json) !== null) {
        const wins = extractModelEntries(json)
          .map(([entry, id]) => {
            const w = extractContextWindow(entry)
            return w ? { modelId: id, input: w.input, context: w.context } : null
          })
          .filter((x): x is { modelId: string; input: number; context: number } => x !== null)
        replaceUpstreamWindows(cfg.baseURL, wins)
      }
      return { ok: true, models: extractModelIds(json) }
    } catch (e) {
      const err = networkError(e)
      return { ok: false, kind: err.kind, message: err.message }
    }
  })
}
