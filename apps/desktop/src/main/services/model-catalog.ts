import { ipcMain } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { httpFetch } from '../http'
import { getDevaHome } from './config'
import { writeFileAtomic } from './atomic-write'
import { CONTEXT_WINDOW_RANGE, validLimit } from '../../shared/context'

/**
 * 模型目录（主进程）：上下文窗口的「真实数据」来源，在内置正则表（shared/context.ts）之上提供
 * 持续更新、贴合上游的值。两个来源，按优先级：
 *
 * 1. **上游 /models 响应**：服务商探针（provider.ts）拉模型清单时顺带提取响应里的上下文字段
 *    （OpenRouter 的 context_length、vLLM 的 max_model_len、Ollama 的 num_ctx 等，见 extractContextWindow）。
 *    中转网关常原样透传上游字段——这正是正则表最失灵、最需要准确值的场景。成本为零，随每次拉取刷新。
 * 2. **models.dev 公共数据库**（https://models.dev/api.json，opencode 维护，327+ 服务商）：
 *    启动后后台拉取并缓存到 ~/.deva/models-dev-cache.json，每 24h 刷新；失败沿用旧缓存，
 *    首次失败则索引为空（静默回退正则表）。数据区分 limit.input / limit.context / limit.output，
 *    压缩判定看输入，故取 `input ?? context`。
 *
 * 两者都只管「自动」值：用户在模型详情页手填的 contextWindow 永远优先（见 compaction.ts 的
 * contextWindowFor），报错学习到的真实上限仍在最后取小（中转截窗的自愈，不因此失效）。
 */

/** 键：`providerId:modelId`（与 learnedWindows 一致）。 */
const upstreamWindows = new Map<string, number>()

/** models.dev 索引：小写模型 id 末段（`provider/model` 取 model 部分）→ 输入上限（token）。 */
const catalogById = new Map<string, number>()

/** models.dev 缓存文件位置。 */
function cachePath(): string {
  return join(getDevaHome(), 'models-dev-cache.json')
}

const MODELS_DEV_URL = 'https://models.dev/api.json'
const FETCH_TIMEOUT_MS = 15_000
/** 缓存新鲜期：超过即后台重拉（失败仍用旧缓存）。 */
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000

interface ModelsDevLimit {
  context?: unknown
  input?: unknown
}
interface ModelsDevModel {
  limit?: ModelsDevLimit
}

/**
 * 把 models.dev 的 api.json 解析进索引。结构：{ 服务商: { models: { 模型id: { limit } } } }。
 * 同一个模型 id 可能被多个服务商收录且上限不同（官方端点与中转）——保留较大者：
 * 报大只是压缩来得晚、撞了上限有报错自愈；报小则每次对话都白白早压。
 */
function loadCatalog(json: unknown): void {
  catalogById.clear()
  if (!json || typeof json !== 'object') return
  for (const provider of Object.values(json as Record<string, unknown>)) {
    const models = (provider as { models?: unknown })?.models
    if (!models || typeof models !== 'object') continue
    for (const [id, model] of Object.entries(models as Record<string, ModelsDevModel>)) {
      const limit = model?.limit
      const n = Number(limit?.input ?? limit?.context)
      if (!validLimit(n, CONTEXT_WINDOW_RANGE)) continue
      const key = id.toLowerCase()
      const prev = catalogById.get(key)
      if (prev === undefined || n > prev) catalogById.set(key, n)
    }
  }
}

/** 启动时从缓存文件恢复索引（无网络时也能用上次的库）。 */
function restoreCache(): number {
  try {
    if (!existsSync(cachePath())) return 0
    const raw = readFileSync(cachePath(), 'utf8')
    const parsed = JSON.parse(raw) as { fetchedAt?: unknown; data?: unknown }
    loadCatalog(parsed.data)
    return typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : 0
  } catch {
    return 0
  }
}

/** 后台拉取 models.dev 并更新索引与缓存；任何失败静默（下次启动 / 刷新再试）。 */
async function refreshCatalog(): Promise<void> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await httpFetch(MODELS_DEV_URL, { signal: ctrl.signal })
    if (!res.ok) return
    const json = await res.json().catch(() => null)
    if (!json) return
    writeFileAtomic(cachePath(), JSON.stringify({ fetchedAt: Date.now(), data: json }))
    loadCatalog(json)
  } catch {
    /* 网络失败静默：沿用内存 / 缓存里的旧索引 */
  } finally {
    clearTimeout(timer)
  }
}

let started = false

/**
 * 启动后台同步：先读缓存（立即可用），缓存过期或没有则后台拉取，之后每 24h 刷一次。
 * 不阻塞启动，重复调用幂等。
 */
export function startModelCatalogSync(): void {
  if (started) return
  started = true
  const fetchedAt = restoreCache()
  const stale = fetchedAt === 0 || Date.now() - fetchedAt > REFRESH_INTERVAL_MS
  if (stale) void refreshCatalog()
  setInterval(() => void refreshCatalog(), REFRESH_INTERVAL_MS).unref()
}

/**
 * 服务商探针拉到清单后写入上游窗口：`/models` 响应里该模型附带的上下文长度。
 * 非法值忽略；同键覆盖（每次拉取都是最新的上游口径）。
 */
export function setUpstreamWindow(providerId: string, modelId: string, window: number): void {
  if (!validLimit(window, CONTEXT_WINDOW_RANGE)) return
  upstreamWindows.set(`${providerId}:${modelId}`, window)
}

/**
 * 查模型的目录窗口：上游 /models 值 > models.dev（按 id 精确、再按 `/` 末段——
 * 中转常加 `openai/`、`codex/` 前缀）；查不到返回 undefined，调用方继续回退内置正则表。
 */
export function catalogContextWindow(providerId: string, modelId: string): number | undefined {
  const upstream = upstreamWindows.get(`${providerId}:${modelId}`)
  if (upstream !== undefined) return upstream
  const id = modelId.toLowerCase()
  const exact = catalogById.get(id)
  if (exact !== undefined) return exact
  const slash = id.lastIndexOf('/')
  if (slash >= 0 && slash < id.length - 1) {
    const tail = catalogById.get(id.slice(slash + 1))
    if (tail !== undefined) return tail
  }
  return undefined
}

/**
 * 从 /models 响应的单个模型条目里提取上下文长度（token）；认不出返回 undefined。
 * 覆盖常见实现：OpenRouter（context_length）、vLLM（max_model_len）、Ollama（num_ctx /
 * context_length）、以及直连命名 context_window / max_context_tokens。只认明确写窗口的字段，
 * max_tokens 等输出上限字段不算。
 */
export function extractContextWindow(entry: unknown): number | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const o = entry as Record<string, unknown>
  for (const key of ['context_length', 'max_model_len', 'context_window', 'num_ctx', 'max_context_tokens']) {
    const n = Number(o[key])
    if (validLimit(n, CONTEXT_WINDOW_RANGE)) return n
  }
  return undefined
}

/** 渲染层查询某模型的目录窗口（模型详情页显示「自动」值用，见 ModelDetail）。 */
export function registerModelCatalogIpc(): void {
  ipcMain.handle('model:catalog-window', (_e, providerId: unknown, modelId: unknown): number | null => {
    if (typeof providerId !== 'string' || typeof modelId !== 'string') return null
    return catalogContextWindow(providerId, modelId) ?? null
  })
}
