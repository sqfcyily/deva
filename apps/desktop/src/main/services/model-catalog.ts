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
 *    中转网关常原样透传上游字段——这正是正则表最失灵、最需要准确值的场景。
 *    该来源**持久化**到 ~/.deva/upstream-windows.json 并**按 API 端点（apiHost）隔离**：换中转即换一份记录，
 *    不会把旧端点的窗口带到新端点；重启后仍在，不必重新添加模型才识别。
 * 2. **models.dev 公共数据库**（https://models.dev/api.json，opencode 维护）：启动后后台拉取并缓存到
 *    ~/.deva/models-dev-cache.json，每 24h 刷新；失败沿用旧缓存，首次失败则索引为空（回退正则表）。
 *    该库按「服务商 → 模型」组织，且不同服务商对同名模型开放的上限不同，故**保留服务商维度**：
 *    优先按用户当前的 API 端点（host）匹配到具体服务商取它的声明值；只有匹配不到服务商时，才按模型名
 *    在所有服务商间推断，此时取**较小**值（保守，宁可早压不可超窗）。
 *
 * 两者都只管「自动」值：用户在模型详情页手填的 contextWindow 永远优先（见 compaction.ts 的
 * contextWindowFor），报错学习到的真实上限仍在最后取小（中转截窗的自愈，不因此失效）。
 *
 * 数据语义：models.dev 区分 limit.context（总窗口）/ limit.input（输入上限）/ limit.output（输出上限）。
 * 压缩判定真正约束的是「输入」，故本目录对每条记录同时给出 input 与 context（见 CatalogLimits），
 * 由 compaction.ts 计算压缩线时按 `min(input, context − output)` 处理，不再对输入上限重复扣输出。
 */

/** 一条窗口记录：输入上限优先、缺失时退回总窗口；output 为供应商声明的输出上限（可选）。 */
export interface CatalogLimits {
  /** 输入上限（token）：供应商单独声明的 input，缺失时等于 context。 */
  input: number
  /** 总上下文窗口（token）。 */
  context: number
  /** 输出上限（token），供应商未声明则为 undefined。 */
  output?: number
  /** 数据来源。 */
  source: 'upstream' | 'models.dev'
}

function pickLimit(limit: { context?: unknown; input?: unknown; output?: unknown } | undefined): Omit<CatalogLimits, 'source'> | undefined {
  if (!limit) return undefined
  const context = Number(limit.context)
  const input = Number(limit.input)
  const output = Number(limit.output)
  // input / context 至少一个有效；缺的那个用另一个补齐。
  const ctx = validLimit(context, CONTEXT_WINDOW_RANGE) ? context : undefined
  const inp = validLimit(input, CONTEXT_WINDOW_RANGE) ? input : undefined
  if (ctx === undefined && inp === undefined) return undefined
  const out = validLimit(output, { min: 256, max: 2_000_000 }) ? output : undefined
  return {
    input: inp ?? ctx!,
    context: ctx ?? inp!,
    output: out
  }
}

// ── 上游 /models 窗口（按 apiHost 持久化）────────────────────────────────

/** 上游窗口缓存文件（~/.deva/upstream-windows.json）。结构：{ [host]: { [modelId]: CatalogLimits 字段 } }。 */
function upstreamPath(): string {
  return join(getDevaHome(), 'upstream-windows.json')
}

type UpstreamStore = Record<string, Record<string, { input: number; context: number; output?: number }>>

let upstreamLoaded = false
let upstreamStore: UpstreamStore = {}

function loadUpstreamStore(): void {
  if (upstreamLoaded) return
  upstreamLoaded = true
  try {
    if (!existsSync(upstreamPath())) return
    const parsed = JSON.parse(readFileSync(upstreamPath(), 'utf8'))
    if (parsed && typeof parsed === 'object') upstreamStore = parsed as UpstreamStore
  } catch {
    upstreamStore = {}
  }
}

function persistUpstreamStore(): void {
  try {
    writeFileAtomic(upstreamPath(), JSON.stringify(upstreamStore))
  } catch {
    /* 持久化失败静默：内存态仍有效，下次拉取再写 */
  }
}

/**
 * 端点归一键：`origin + pathname`（含协议、端口与路径，去末尾斜杠、小写）。
 * 不能只用 hostname——本机常并存多个服务（Ollama :11434、vLLM :8000、其它 :8080），同 host 不同端口是
 * 完全不同的模型服务；有些网关在同一个 host 上用不同路径区分上游，路径也得算上。models.dev 的 api 字段
 * 多为 `host/v1` 形式，与用户配置里的 baseURL 同构，故同一把尺子两边都能用。
 */
function endpointKey(apiHost: string): string {
  try {
    const u = new URL(apiHost.trim())
    const path = u.pathname.replace(/\/+$/, '').toLowerCase()
    return (u.origin + path).toLowerCase()
  } catch {
    return ''
  }
}

/**
 * 服务商探针成功拉到清单后调用：用本次响应**整体替换**该端点的上游窗口记录。
 * 整体替换而非逐条覆盖——这样换了中转 / 上游缩窗后，旧端点或已消失模型的过期值不会残留；
 * 响应里没带窗口字段的模型自然被清掉（回退 models.dev / 内置表）。
 */
/**
 * 服务商探针确认响应有效后调用：用本次响应**整体替换**该端点的上游窗口记录。
 * 整体替换而非逐条覆盖——这样换了中转 / 上游缩窗后，旧端点或已消失模型的过期值不会残留；
 * 响应里没带窗口字段的模型自然被清掉（回退 models.dev / 内置表）。
 * 调用方须保证响应是有效的模型清单（结构可识别），解析失败/异常响应不应调这里（见 provider.ts）。
 */
export function replaceUpstreamWindows(
  apiHost: string,
  entries: { modelId: string; input: number; context: number; output?: number }[]
): void {
  const key = endpointKey(apiHost)
  if (!key) return
  loadUpstreamStore()
  const rec: UpstreamStore[string] = {}
  for (const e of entries) {
    if (validLimit(e.input, CONTEXT_WINDOW_RANGE) || validLimit(e.context, CONTEXT_WINDOW_RANGE)) {
      rec[e.modelId] = { input: e.input, context: e.context, ...(e.output ? { output: e.output } : {}) }
    }
  }
  upstreamStore[key] = rec
  persistUpstreamStore()
}

/** 查某端点某模型的上游窗口；查不到返回 undefined。 */
function upstreamWindow(apiHost: string, modelId: string): Omit<CatalogLimits, 'source'> | undefined {
  loadUpstreamStore()
  const key = endpointKey(apiHost)
  if (!key) return undefined
  return upstreamStore[key]?.[modelId]
}

// ── models.dev 数据库（保留服务商维度）──────────────────────────────────

function cachePath(): string {
  return join(getDevaHome(), 'models-dev-cache.json')
}

const MODELS_DEV_URL = 'https://models.dev/api.json'
const FETCH_TIMEOUT_MS = 15_000
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * models.dev 对知名官方服务商 often 不记 api 字段（OpenAI/Anthropic/Google/Mistral/xAI 等），
 * 这里补一份「models.dev 服务商 id → API host」映射，让这些官方端点也能按 host 命中自己的声明值。
 * 只补官方一手端点；中转/聚合网关的 api 字段库里有，不在此表。
 */
const KNOWN_PROVIDER_HOSTS: Record<string, string> = {
  openai: 'api.openai.com',
  anthropic: 'api.anthropic.com',
  google: 'generativelanguage.googleapis.com',
  mistral: 'api.mistral.ai',
  xai: 'api.x.ai',
  moonshot: 'api.moonshot.cn',
  deepseek: 'api.deepseek.com'
}

/** 端点归一键 → models.dev 服务商 id 列表（同一端点可能有多个服务商，如 zhipuai / zhipuai-coding-plan）。 */
const hostToProviders = new Map<string, string[]>()
/** `providerId/modelId`（小写）→ 该服务商对该模型的声明值（完整 input/context/output）。 */
const catalogByProviderModel = new Map<string, Omit<CatalogLimits, 'source'>>()
/** 模型 id 末段（小写，去 `provider/` 前缀）→ 跨服务商的完整声明值集合（用于保守推断，保留三字段）。 */
const catalogByTail = new Map<string, Omit<CatalogLimits, 'source'>[]>()

function indexCatalog(json: unknown): void {
  hostToProviders.clear()
  catalogByProviderModel.clear()
  catalogByTail.clear()
  if (!json || typeof json !== 'object') return
  for (const [pid, provider] of Object.entries(json as Record<string, unknown>)) {
    if (!provider || typeof provider !== 'object') continue
    // 登记端点 → 服务商（库的 api 字段优先，缺失用官方补充表）。库里的 api 与 KNOWN_PROVIDER_HOSTS
    // 都是裸 host 或 host/路径，统一过 endpointKey，和用户 baseURL 同构。
    const api = (provider as { api?: unknown }).api
    const raw = typeof api === 'string' ? api : KNOWN_PROVIDER_HOSTS[pid] ? `https://${KNOWN_PROVIDER_HOSTS[pid]}` : ''
    const key = raw ? endpointKey(raw) : ''
    if (key) {
      const list = hostToProviders.get(key) ?? []
      if (!list.includes(pid)) list.push(pid)
      hostToProviders.set(key, list)
    }
    const models = (provider as { models?: unknown }).models
    if (!models || typeof models !== 'object') continue
    for (const [id, model] of Object.entries(models as Record<string, { limit?: unknown }>)) {
      const lim = pickLimit(model?.limit as { context?: unknown; input?: unknown; output?: unknown })
      if (!lim) continue
      catalogByProviderModel.set(`${pid}/${id.toLowerCase()}`, lim)
      const tail = id.toLowerCase().split('/').pop()!
      const arr = catalogByTail.get(tail) ?? []
      arr.push(lim)
      catalogByTail.set(tail, arr)
    }
  }
}

/** 已索引的模型条目数（用于校验目录有效性，见 refreshCatalog）。 */
function catalogSize(): number {
  return catalogByProviderModel.size
}

let cacheRestored = false
let cacheFetchedAt = 0

/**
 * 从磁盘缓存恢复 models.dev 索引。幂等且惰性——catalogContextWindow 首次查询时也会触发，
 * 不强依赖 startModelCatalogSync 的调用时序（压缩判定可能早于后台同步完成）。返回缓存的拉取时间。
 */
function restoreCache(): number {
  if (cacheRestored) return cacheFetchedAt
  cacheRestored = true
  try {
    if (!existsSync(cachePath())) return 0
    const parsed = JSON.parse(readFileSync(cachePath(), 'utf8')) as { fetchedAt?: unknown; data?: unknown }
    indexCatalog(parsed.data)
    cacheFetchedAt = typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : 0
    return cacheFetchedAt
  } catch {
    return 0
  }
}

/**
 * 后台拉取 models.dev 并更新索引与缓存。
 * 先把响应解析成索引、确认有有效模型条目才替换内存与磁盘——避免上游返回 200 但内容是
 * 错误页/空对象时清空正常缓存（无数据也比脏数据强，旧缓存继续用）。
 */
async function refreshCatalog(): Promise<void> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await httpFetch(MODELS_DEV_URL, { signal: ctrl.signal })
    if (!res.ok) return
    const json = await res.json().catch(() => null)
    if (!json) return
    // 先在副本上解析验证，确认能产出有效条目再替换，避免无效响应清空好缓存。
    const backup = {
      host: new Map(hostToProviders),
      pm: new Map(catalogByProviderModel),
      tail: new Map(catalogByTail)
    }
    indexCatalog(json)
    if (catalogSize() === 0) {
      // 解析不出任何条目：恢复原索引，不写缓存。
      hostToProviders.clear()
      backup.host.forEach((v, k) => hostToProviders.set(k, v))
      catalogByProviderModel.clear()
      backup.pm.forEach((v, k) => catalogByProviderModel.set(k, v))
      catalogByTail.clear()
      backup.tail.forEach((v, k) => catalogByTail.set(k, v))
      return
    }
    writeFileAtomic(cachePath(), JSON.stringify({ fetchedAt: Date.now(), data: json }))
  } catch {
    /* 网络失败静默：沿用内存 / 缓存里的旧索引 */
  } finally {
    clearTimeout(timer)
  }
}

let started = false

/** 启动后台同步：先读缓存（立即可用），过期或没有则后台拉取，之后每 24h 刷一次。幂等。 */
export function startModelCatalogSync(): void {
  if (started) return
  started = true
  const fetchedAt = restoreCache()
  if (fetchedAt === 0 || Date.now() - fetchedAt > REFRESH_INTERVAL_MS) void refreshCatalog()
  setInterval(() => void refreshCatalog(), REFRESH_INTERVAL_MS).unref()
}

/**
 * 查 models.dev 的窗口。优先按当前 API 端点（host）匹配到的服务商取它的声明值；
 * 该服务商没收录此模型、或端点匹配不到任何服务商时，按模型名末段跨服务商推断并取**较小**值
 * （不同服务商对同名模型开放的上限不同，取小保守，宁可早压不可超窗——超限有报错自愈兜底）。
 */
function modelsDevWindow(apiHost: string, modelId: string): Omit<CatalogLimits, 'source'> | undefined {
  restoreCache() // 惰性恢复磁盘缓存：不强依赖 startModelCatalogSync 时序，幂等
  const key = endpointKey(apiHost)
  const id = modelId.toLowerCase()
  // 1) 端点匹配到的服务商，逐个查它对该模型的声明值（同端点多服务商时取首个命中）。
  if (key) {
    for (const pid of hostToProviders.get(key) ?? []) {
      const hit = catalogByProviderModel.get(`${pid}/${id}`)
      if (hit) return hit
    }
  }
  // 2) 跨服务商按模型名推断：取末段匹配中 input 最小的那条**完整记录**（保留 input/context/output，
  //    不令 context=input——否则 triggerTokens 会以为没有独立输入上限、再扣一次输出，提前压缩）。
  //    取小保守：不同服务商对同名模型开放的上限不同，宁可早压不可超窗（超限有报错自愈兜底）。
  const tail = id.split('/').pop()!
  const candidates = catalogByTail.get(tail)
  if (candidates && candidates.length > 0) {
    return candidates.reduce((min, c) => (c.input < min.input ? c : min))
  }
  return undefined
}

/**
 * 查模型窗口：上游 /models 真实值 > models.dev（服务商感知）。查不到返回 undefined，
 * 调用方继续回退内置正则表。`apiHost` 是用户当前配置的服务商地址（含路径，按 host 归一）。
 */
export function catalogContextWindow(
  providerId: string,
  modelId: string,
  apiHost: string
): CatalogLimits | undefined {
  void providerId // 端点（apiHost）才是隔离维度；providerId 在改 host 后不变，不能用作缓存键
  const up = upstreamWindow(apiHost, modelId)
  if (up) return { ...up, source: 'upstream' }
  const dev = modelsDevWindow(apiHost, modelId)
  if (dev) return { ...dev, source: 'models.dev' }
  return undefined
}

/**
 * 从 /models 响应的单个模型条目提取上下文长度（token）；认不出返回 undefined。
 * 覆盖常见实现：OpenRouter（context_length）、vLLM（max_model_len）、Ollama（num_ctx /
 * context_length）、及直连命名 context_window / max_context_tokens。只认明确写窗口的字段，
 * max_tokens 等输出上限字段不算。上游的 /models 一般只给窗口、不分输入/输出，故 input = context。
 */
export function extractContextWindow(
  entry: unknown
): { input: number; context: number } | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const o = entry as Record<string, unknown>
  for (const key of ['context_length', 'max_model_len', 'context_window', 'num_ctx', 'max_context_tokens']) {
    const n = Number(o[key])
    if (validLimit(n, CONTEXT_WINDOW_RANGE)) return { input: n, context: n }
  }
  return undefined
}

/** 渲染层查询某模型的目录窗口（模型详情页显示「自动」值用，见 ModelDetail）。 */
export function registerModelCatalogIpc(): void {
  ipcMain.handle(
    'model:catalog-window',
    (_e, providerId: unknown, modelId: unknown, apiHost: unknown): number | null => {
      if (typeof providerId !== 'string' || typeof modelId !== 'string') return null
      const host = typeof apiHost === 'string' ? apiHost : ''
      const lim = catalogContextWindow(providerId, modelId, host)
      return lim ? lim.input : null
    }
  )
}
