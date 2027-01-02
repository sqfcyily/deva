import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { seedProviders, type Provider, type ModelDef, type ProviderPurpose } from '../mock/models'
import type { EffortLevel } from '../../../preload'
import {
  MAX_SPONSOR_PROVIDERS,
  isSponsorConfigActive,
  type SponsorRelayConfig,
  type SponsorResolution
} from '../../../shared/sponsor'
import { BUNDLED_SPONSOR_PROVIDERS } from '../../../shared/sponsor-default.generated'

/**
 * 模型配置（全局，与项目无关）。
 * 服务商清单/模型/默认模型为内存状态（种子来自 mock/models）；
 * **API 密钥不进渲染层**——只经 window.deva.secrets 交主进程加密保存，这里仅持有「是否已配置」的布尔态。
 */
/**
 * 一次模型清单核对的结果。
 *
 * `ok:false` 的每种原因都要能区分开，因为它们的处置完全不同：密钥错了要去改密钥，
 * 连不上要查网络，服务不支持清单接口则这件事根本做不了——这三种都不是「模型失效」。
 */
export interface ModelCheckResult {
  ok: boolean
  /** 这次新标记为失效的模型 id。 */
  missing: string[]
  /** 这次因重新出现而清掉标记的模型 id。 */
  restored: string[]
  /** ok:false 时的原因：auth（密钥）/ network（连不上）/ unsupported（不支持清单接口）/ empty（清单为空）。 */
  reason?: 'auth' | 'network' | 'unsupported' | 'empty'
  message?: string
}

interface ModelsContextValue {
  providers: Provider[]
  selectedProviderId: string
  selectedProvider: Provider | undefined
  selectProvider: (id: string) => void
  /**
   * 最近使用的模型 "providerId:modelId"——本应用不设显式「默认模型」，
   * 用户最后一次在对话输入框切换的模型即充当**新对话未选时的默认**（兜底回落）。
   */
  activeModelId: string | null
  activeModel: { provider: Provider; model: ModelDef } | null
  /** 记录一次模型选择为「最近使用」（由对话输入框的模型选择器调用）。 */
  setActiveModel: (providerId: string, modelId: string) => void
  /** 最近使用的思考等级（同 activeModelId：充当尚未定格思考等级的对话的默认）。 */
  activeEffort: EffortLevel
  /** 记录一次思考等级选择为「最近使用」（由对话输入框的思考等级选择器调用）。 */
  setActiveEffort: (level: EffortLevel) => void
  updateProvider: (
    id: string,
    patch: Partial<Pick<Provider, 'name' | 'apiHost' | 'enabled' | 'adapter' | 'threshold' | 'headers'>>
  ) => void
  toggleModel: (providerId: string, modelId: string) => void
  /** 改单个模型的显示名 / 上下文窗口 / 输出上限（模型详情页）；值为 undefined 即恢复自动。 */
  updateModel: (
    providerId: string,
    modelId: string,
    patch: Partial<Pick<ModelDef, 'name' | 'contextWindow' | 'maxOutput'>>
  ) => void
  addModel: (providerId: string, id: string) => void
  /** 批量添加模型：去重并跳过已存在，一次落盘。用于从服务端清单多选添加。 */
  addModels: (providerId: string, ids: string[]) => void
  removeModel: (providerId: string, modelId: string) => void
  /**
   * 新建自定义服务商。purpose 决定其能力轴：
   * 'llm'（默认）= 对话模型（adapter openai，可切协议）；
   * 'decision' = 决策模型（adapter 固定 jev，带默认触发阈值，不生成文本、不入对话选择器）。
   * 返回新服务商 id（对话区「接入模型」引导据此写入地址/密钥/模型）。
   */
  addCustomProvider: (name: string, purpose?: ProviderPurpose) => string
  /**
   * 用官方预置一键套用到某个（自定义）服务商：覆盖名称/协议/地址/文档/品牌色，并替换模型清单。
   * 不改 kind（保持自定义）与 enabled（是否启用交由用户），也不动密钥。
   */
  applyPreset: (providerId: string, preset: Provider) => void
  /** 删除服务商（含其密钥、悬空默认模型的清理）；官方预置恢复为初始状态而不移出清单。 */
  removeProvider: (id: string) => void
  /**
   * 核对该服务商的上游模型清单，给「清单里已经没有」的模型打上标记（`missingAt`），
   * 并把重新出现的模型的标记清掉。不会删除任何模型。
   *
   * 结果里的 `ok` 只表示**这次核对本身是否有效**：密钥无效、连不上、服务不支持清单接口，
   * 一律 `ok:false` 且不改动任何标记——不能因为一次失败的请求就把用户的模型全标成失效。
   */
  checkProviderModels: (providerId: string) => Promise<ModelCheckResult>
  // 密钥（安全存储，不回显明文）
  hasKey: (providerId: string) => boolean
  setApiKey: (providerId: string, key: string) => Promise<{ ok: boolean; available: boolean }>
  /** 当前环境是否支持加密存储（否则拒绝保存密钥，UI 需降级提示） */
  secretsAvailable: boolean
  /** 持久化配置是否已载入：之前 providers 只是种子（无模型），据此判「无可用模型」会在启动瞬间误判。 */
  ready: boolean
}

const ModelsContext = createContext<ModelsContextValue | null>(null)

export function findActive(providers: Provider[], activeId: string | null) {
  if (!activeId) return null
  // 按首个冒号切分：providerId 由本应用生成、无冒号，而模型 id 可以带冒号（Ollama 的 `qwen3:8b`），
  // 不能 split(':') 解构——那样 mid 只剩 `qwen3`，解析失败即误报「尚未选择模型」。
  const idx = activeId.indexOf(':')
  if (idx <= 0) return null
  const pid = activeId.slice(0, idx)
  const mid = activeId.slice(idx + 1)
  const provider = providers.find((p) => p.id === pid)
  const model = provider?.models.find((mm) => mm.id === mid)
  return provider && model ? { provider, model } : null
}

/** 是否至少有一个可在对话里选用的模型（已启用的对话服务商 × 已启用模型；与输入框模型选择器同口径）。 */
export function hasUsableModel(providers: Provider[]): boolean {
  return providers.some(
    (p) => p.enabled && (p.purpose ?? 'llm') === 'llm' && p.models.some((mm) => mm.enabled)
  )
}

// config.json 允许手改，也有外部工具写入，载入时逐条整理：格式不对的只丢这一条。
// 若任由某条抛错，载入会落到兜底，随后默认种子回写，用户全部服务商与模型都被清掉。
function normalizeModel(raw: unknown): ModelDef | null {
  const mm = raw as Partial<ModelDef> | null
  if (!mm || typeof mm !== 'object' || typeof mm.id !== 'string' || !mm.id) return null
  return {
    ...mm,
    id: mm.id,
    name: typeof mm.name === 'string' ? mm.name : mm.id,
    enabled: mm.enabled === true
  }
}

function normalizeProvider(raw: unknown): Provider | null {
  const p = raw as Partial<Provider> | null
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id) return null
  const models = Array.isArray(p.models) ? (p.models as unknown[]) : []
  return {
    ...p,
    id: p.id,
    name: typeof p.name === 'string' ? p.name : p.id,
    apiHost: typeof p.apiHost === 'string' ? p.apiHost : '',
    enabled: p.enabled === true,
    models: models.map(normalizeModel).filter((mm): mm is ModelDef => mm !== null)
  } as Provider
}

/** 种子服务商的独立副本（模型深拷贝、purpose 落定）：初始清单与删除官方服务商时的复位共用。 */
function freshSeed(p: Provider): Provider {
  return { ...p, purpose: p.purpose ?? 'llm', models: p.models.map((mm) => ({ ...mm })) }
}

/** 打包时随包内置的赞助商中转站（过滤掉已过有效期 / 未到生效时间的，最多保留 MAX_SPONSOR_PROVIDERS 个）。 */
function bundledSponsorProviders(): Provider[] {
  return BUNDLED_SPONSOR_PROVIDERS.filter((c) => isSponsorConfigActive(c))
    .slice(0, MAX_SPONSOR_PROVIDERS)
    .map(sponsorToProvider)
}

/** 远程赞助商中转站配置 → 应用内服务商（官方预置，置顶展示）。 */
function sponsorToProvider(cfg: SponsorRelayConfig): Provider {
  return {
    id: cfg.id,
    name: cfg.name,
    kind: 'official',
    purpose: 'llm',
    accent: cfg.accent,
    adapter: cfg.adapter,
    apiHost: cfg.apiHost,
    ...(cfg.docUrl ? { docUrl: cfg.docUrl } : {}),
    enabled: false,
    models: [],
    sponsor: {
      badge: cfg.badge,
      ...(cfg.logo ? { logo: cfg.logo } : {}),
      ...(cfg.description ? { description: cfg.description } : {})
    }
  }
}

export function ModelsProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [providers, setProviders] = useState<Provider[]>(() => seedProviders.map(freshSeed))
  const [selectedProviderId, setSelectedProviderId] = useState<string>(seedProviders[0].id)
  // 赞助商内置中转站：默认用打包时集成的配置，启动验证后按远端结果更新或移除（空数组 = 全隐藏）
  const [sponsorProviders, setSponsorProviders] = useState<Provider[]>(bundledSponsorProviders)
  // 是否已从主进程拿到校验结果：拿到前不删除已保存的赞助商条目，免得内置默认清单与上次配置不同时误删
  const [sponsorResolved, setSponsorResolved] = useState(false)
  // 已知的赞助商内置中转站服务商 id（用于验证为「不存在 / 过期」时连同旧配置一起清除）
  const sponsorIdsRef = useRef<Set<string>>(new Set(BUNDLED_SPONSOR_PROVIDERS.map((p) => p.id)))
  // 不内置默认模型，也不设显式「默认」入口：新用户首次在对话输入框选择模型后即记为「最近使用」，
  // 之后新对话默认沿用它（在此之前对话顶部显示「选择模型」）。
  const [activeModelId, setActiveModelId] = useState<string | null>(null)
  const [activeEffort, setActiveEffort] = useState<EffortLevel>('default')

  // providerId -> 是否已配置密钥；以及加密是否可用
  const [keyStatus, setKeyStatus] = useState<Record<string, boolean>>({})
  const [secretsAvailable, setSecretsAvailable] = useState(true)
  // 密钥清单是否已读完：读完前不能判断退役赞助商是否「已配置」（有密钥但还没拉模型的也要保留）
  const [keysLoaded, setKeysLoaded] = useState(false)

  // 配置载入完成前不回写，避免用默认种子覆盖已存 ~/.deva/config.json
  const [hydrated, setHydrated] = useState(false)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const [ids, available] = await Promise.all([
          window.deva.secrets.list(),
          window.deva.secrets.available()
        ])
        if (!alive) return
        setKeyStatus(Object.fromEntries(ids.map((id) => [id, true])))
        setSecretsAvailable(available)
      } catch {
        /* 首次运行或不可用：保持空态 */
      } finally {
        if (alive) setKeysLoaded(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  // 载入持久化的模型配置（~/.deva/config.json 的 models 段），与默认种子合并
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const cfg = await window.deva.config.get()
        const saved = cfg?.models as
          | { providers?: unknown; activeModelId?: unknown; activeEffort?: EffortLevel }
          | undefined
        if (!alive) return
        const savedProviders = Array.isArray(saved?.providers)
          ? saved.providers.map(normalizeProvider).filter((p): p is Provider => p !== null)
          : []
        if (savedProviders.length > 0) {
          // 已保存的为准，并追加用户尚未见过的新内置服务商（保留用户编辑 + 呈现新预置，
          // 含新引入的决策模型 typesafe——老配置无该项时自动补齐）。
          const savedIds = new Set(savedProviders.map((p) => p.id))
          const merged = [...savedProviders, ...seedProviders.filter((p) => !savedIds.has(p.id))]
          // 向后兼容：既有配置里未带 purpose 的服务商一律视为对话模型（'llm'），显式落定以便持久化。
          setProviders(
            merged.map((p) => ({
              ...p,
              purpose: p.purpose ?? 'llm',
              models: p.models.map((mm) => ({ ...mm }))
            }))
          )
        }
        if (saved && 'activeModelId' in saved)
          setActiveModelId(typeof saved.activeModelId === 'string' ? saved.activeModelId : null)
        if (saved?.activeEffort) setActiveEffort(saved.activeEffort)
      } catch {
        /* 无配置 / 读取失败：沿用默认种子 */
      } finally {
        if (alive) setHydrated(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  // 订阅启动验证结果：未验证 / 网络失败（verified=false）时沿用打包时的默认集成配置；
  // 远端明确不存在 / 停用 / 过期（verified=true 且 providers=[]）则移除赞助商服务商及其模型。
  useEffect(() => {
    let alive = true
    const apply = (res: SponsorResolution | null | undefined): void => {
      if (!alive || !res || !res.verified) return
      setSponsorResolved(true)
      const all = Array.isArray(res.providers) ? res.providers : []
      // 记住远端出现过的 id（含已过期 / 不再生效的），便于连同旧的已保存服务商一起清除
      for (const cfg of all) sponsorIdsRef.current.add(cfg.id)
      const active = all
        .filter((cfg) => isSponsorConfigActive(cfg))
        .slice(0, MAX_SPONSOR_PROVIDERS)
      setSponsorProviders(active.map(sponsorToProvider))
    }
    void window.deva.sponsor
      .getConfig()
      .then(apply)
      .catch(() => {
        /* 主进程不可用：继续使用内置默认配置 */
      })
    const off = window.deva.sponsor.onChanged(apply)
    return () => {
      alive = false
      off()
    }
  }, [])

  // 把赞助商中转站并入服务商清单：已有的只更新远程元数据（保留用户已配的启用态 / 模型），
  // 没有的插到最前面（按配置顺序置顶）。
  // 不再生效的赞助商：用户已配置过（有模型 / 已启用 / 已存密钥）的保留下来——去掉赞助商标识、改为普通自定义
  // 服务商，绝不删除；完全没配置过的旧赞助商项才清理。
  useEffect(() => {
    if (!hydrated) return
    setProviders((list) => {
      const activeIds = new Set(sponsorProviders.map((p) => p.id))
      const known = sponsorIdsRef.current
      // 只把「由赞助商配置注入的官方服务商」当作受管理的赞助商项：
      // 用户在设置里新建自定义服务商并套用赞助商预置后也带 sponsor 标记，但它属于用户自己的配置，
      // 不在清理 / 去标识范围内（保留赞助商户风格与徽标）。
      const looksSponsor = (p: Provider): boolean =>
        p.kind === 'official' && (Boolean(p.sponsor) || known.has(p.id))
      const configured = (p: Provider): boolean =>
        p.models.length > 0 || p.enabled || Boolean(keyStatus[p.id])
      const rest: Provider[] = []
      for (const p of list) {
        if (activeIds.has(p.id)) continue // 稍后由最新的赞助商配置重新置顶合并（保留已配数据）
        // 主进程校验结果 / 密钥清单回来前，不删、不改任何已保存的赞助商
        if (sponsorResolved && keysLoaded && looksSponsor(p)) {
          if (configured(p)) {
            const { sponsor: _omit, ...plain } = p
            rest.push({ ...plain, kind: 'custom' })
          }
          continue
        }
        rest.push(p)
      }
      const byId = new Map(list.map((p) => [p.id, p]))
      const mergedSponsors = sponsorProviders.map((sp) => {
        const cur = byId.get(sp.id)
        if (!cur) return sp
        const next: Provider = {
          ...cur,
          name: sp.name,
          accent: sp.accent,
          adapter: sp.adapter,
          apiHost: sp.apiHost,
          sponsor: sp.sponsor,
          ...(sp.docUrl ? { docUrl: sp.docUrl } : {})
        }
        if (!sp.docUrl) delete next.docUrl
        return next
      })
      const nextList = [...mergedSponsors, ...rest]
      if (nextList.length === list.length && nextList.every((p, i) => p === list[i])) return list
      return nextList
    })
  }, [hydrated, sponsorProviders, sponsorResolved, keysLoaded, keyStatus])

  // 服务商被清除后，顺带清理指向已不存在的服务商的当前选择（选中项 / 最近使用模型）。
  useEffect(() => {
    if (!hydrated) return
    const ids = new Set(providers.map((p) => p.id))
    setSelectedProviderId((cur) => (ids.has(cur) ? cur : (providers[0]?.id ?? '')))
    setActiveModelId((cur) => {
      if (!cur) return cur
      const idx = cur.indexOf(':')
      return idx > 0 && ids.has(cur.slice(0, idx)) ? cur : null
    })
  }, [hydrated, providers])

  // 变更后回写（仅在 hydrate 之后）。密钥不在此列——始终只在主进程加密存储。
  useEffect(() => {
    if (!hydrated) return
    // models 段整块替换（config:set 只做顶层浅合并），新增的兄弟字段必须一并写，漏写即被清掉。
    void window.deva.config.set({ models: { providers, activeModelId, activeEffort } })
  }, [hydrated, providers, activeModelId, activeEffort])

  const patchProvider = (id: string, fn: (p: Provider) => Provider): void =>
    setProviders((list) => list.map((p) => (p.id === id ? fn(p) : p)))

  const value = useMemo<ModelsContextValue>(
    () => ({
      providers,
      selectedProviderId,
      selectedProvider: providers.find((p) => p.id === selectedProviderId),
      selectProvider: setSelectedProviderId,
      activeModelId,
      activeModel: findActive(providers, activeModelId),
      setActiveModel: (pid, mid) => setActiveModelId(`${pid}:${mid}`),
      activeEffort,
      setActiveEffort,
      updateProvider: (id, patch) => {
        patchProvider(id, (p) => {
          const next = { ...p, ...patch }
          // 清空自定义请求头：删键而不是留 undefined / 空表，落盘的配置里不残留空字段。
          if (!next.headers || Object.keys(next.headers).length === 0) delete next.headers
          return next
        })
        // 禁用服务商时，若默认模型属于它则清空，避免对话页指向不可用模型
        if (patch.enabled === false) {
          setActiveModelId((cur) => (cur && cur.split(':')[0] === id ? null : cur))
        }
      },
      toggleModel: (pid, mid) =>
        patchProvider(pid, (p) => ({
          ...p,
          models: p.models.map((mm) => (mm.id === mid ? { ...mm, enabled: !mm.enabled } : mm))
        })),
      updateModel: (pid, mid, patch) =>
        patchProvider(pid, (p) => ({
          ...p,
          models: p.models.map((mm) => {
            if (mm.id !== mid) return mm
            // 用户亲手改过这个模型（改名 / 改窗口 / 改输出上限），说明他知道自己在用什么，
            // 之前「可能已下线」的判定就不再有效——清掉标记，别让一条过期提示一直挂着。
            const { missingAt: _stale, ...rest } = mm
            const next = { ...rest, ...patch }
            // 恢复自动：删键而不是留 undefined，落盘的配置里不残留空字段。
            if (next.contextWindow === undefined) delete next.contextWindow
            if (next.maxOutput === undefined) delete next.maxOutput
            return next
          })
        })),
      // 新增模型即启用：模型本身 enabled:true，并顺带启用所属服务商
      //（服务商被禁用则模型不可用），使刚添加的模型立即可选。
      addModel: (pid, id) =>
        patchProvider(pid, (p) =>
          p.models.some((mm) => mm.id === id)
            ? p
            : { ...p, enabled: true, models: [...p.models, { id, name: id, enabled: true }] }
        ),
      addModels: (pid, ids) =>
        patchProvider(pid, (p) => {
          const have = new Set(p.models.map((mm) => mm.id))
          const fresh: ModelDef[] = []
          for (const raw of ids) {
            const id = raw.trim()
            if (!id || have.has(id)) continue // 跳过空串、已存在、以及本批次内重复
            have.add(id)
            fresh.push({ id, name: id, enabled: true })
          }
          return fresh.length ? { ...p, enabled: true, models: [...p.models, ...fresh] } : p
        }),
      removeModel: (pid, mid) => {
        patchProvider(pid, (p) => ({ ...p, models: p.models.filter((mm) => mm.id !== mid) }))
        // 删掉的正是默认模型 → 清空默认，避免悬空
        setActiveModelId((cur) => (cur === `${pid}:${mid}` ? null : cur))
      },
      removeProvider: (id) => {
        // 一并清理密钥、选中项与悬空默认模型；密钥删除交主进程（明文不经渲染层）
        void window.deva.secrets.delete(id)
        // 官方预置不移出清单，而是恢复为初始状态（未启用、预置模型）：没了密钥又未启用，设置页列表即不再显示，
        // 对话区的接入引导仍能再选它。移出清单的话，引导卡里要到重启、载入时从种子补回才有它。
        const seed =
          seedProviders.find((p) => p.id === id) ?? sponsorProviders.find((p) => p.id === id)
        if (seed) {
          setProviders((list) => list.map((p) => (p.id === id ? freshSeed(seed) : p)))
        } else {
          setProviders((list) => list.filter((p) => p.id !== id))
          setSelectedProviderId((cur) => {
            if (cur !== id) return cur
            const remaining = providers.filter((p) => p.id !== id)
            return remaining[0]?.id ?? ''
          })
        }
        setActiveModelId((cur) => (cur && cur.split(':')[0] === id ? null : cur))
        setKeyStatus((s) => {
          const next = { ...s }
          delete next[id]
          return next
        })
      },
      checkProviderModels: async (providerId) => {
        const provider = providers.find((p) => p.id === providerId)
        if (!provider) return { ok: false, missing: [], restored: [], reason: 'unsupported' }
        // 决策模型服务商没有模型清单（同 ModelSettings 里新增模型处的处理）。
        if ((provider.purpose ?? 'llm') !== 'llm') {
          return { ok: false, missing: [], restored: [], reason: 'unsupported' }
        }
        let res: Awaited<ReturnType<typeof window.deva.provider.listModels>>
        try {
          res = await window.deva.provider.listModels({
            adapter: provider.adapter as 'anthropic' | 'openai' | 'responses',
            providerId,
            baseURL: provider.apiHost
          })
        } catch {
          return { ok: false, missing: [], restored: [], reason: 'network' }
        }
        // 关键：只有「拿到了非空清单」才算这次核对有效。其余一律视为核对失败，不动任何标记。
        if (!res.ok) {
          const reason = res.kind === 'auth' || res.kind === 'network' ? res.kind : 'unsupported'
          return { ok: false, missing: [], restored: [], reason, message: res.message }
        }
        const ids = res.models ?? []
        if (ids.length === 0) {
          return { ok: false, missing: [], restored: [], reason: 'empty' }
        }
        // 精确比对 id：不做大小写归一，Ollama 的 qwen3:8b 之类用模糊匹配会误判。
        const upstream = new Set(ids)
        const now = Date.now()
        const missing: string[] = []
        const restored: string[] = []
        // 一次算出全部变更，最后只 setProviders 一次——避免 N 个模型各触发一次整段落盘。
        const nextProviders = providers.map((p) => {
          if (p.id !== providerId) return p
          return {
            ...p,
            models: p.models.map((mm) => {
              const exists = upstream.has(mm.id)
              if (!exists && mm.missingAt === undefined) {
                missing.push(mm.id)
                return { ...mm, missingAt: now }
              }
              if (exists && mm.missingAt !== undefined) {
                restored.push(mm.id)
                const next = { ...mm }
                delete next.missingAt
                return next
              }
              return mm
            })
          }
        })
        if (missing.length || restored.length) setProviders(nextProviders)
        return { ok: true, missing, restored }
      },
      applyPreset: (pid, preset) =>
        patchProvider(pid, (p) => {
          const next: Provider = {
            ...p,
            name: preset.name,
            apiHost: preset.apiHost,
            adapter: preset.adapter,
            accent: preset.accent,
            docUrl: preset.docUrl,
            // 深拷贝预置模型，避免与预置目录共享引用
            models: preset.models.map((mm) => ({ ...mm }))
          }
          // 换成非赞助商预置时去掉旧赞助商标记
          if (preset.sponsor) next.sponsor = preset.sponsor
          else delete next.sponsor
          return next
        }),
      addCustomProvider: (name, purpose = 'llm') => {
        const id = `custom-${Date.now()}`
        const isDecision = purpose === 'decision'
        setProviders((list) => [
          ...list,
          {
            id,
            name: name || (isDecision ? '自定义决策模型' : '自定义服务商'),
            kind: 'custom',
            purpose,
            accent: isDecision ? '#6d5efc' : '#8a8a94',
            // 决策模型仅有 jev 一种协议（不生成文本，走独立决策运行时）；对话模型默认 OpenAI 兼容。
            adapter: isDecision ? 'jev' : 'openai',
            apiHost: 'https://',
            enabled: false,
            ...(isDecision ? { threshold: 0.6 } : {}),
            models: []
          }
        ])
        setSelectedProviderId(id)
        return id
      },
      hasKey: (providerId) => Boolean(keyStatus[providerId]),
      setApiKey: async (providerId, key) => {
        const res = await window.deva.secrets.set(providerId, key)
        if (res.ok) {
          setKeyStatus((s) => ({ ...s, [providerId]: Boolean(key) }))
          // 填入密钥即自动启用该服务商，省去手动开关（清空密钥不动启用态）
          if (key) patchProvider(providerId, (p) => (p.enabled ? p : { ...p, enabled: true }))
        }
        return res
      },
      secretsAvailable,
      ready: hydrated
    }),
    [providers, selectedProviderId, activeModelId, activeEffort, keyStatus, secretsAvailable, hydrated, sponsorProviders]
  )

  return <ModelsContext.Provider value={value}>{children}</ModelsContext.Provider>
}

export function useModels(): ModelsContextValue {
  const ctx = useContext(ModelsContext)
  if (!ctx) throw new Error('useModels 必须在 ModelsProvider 内使用')
  return ctx
}
