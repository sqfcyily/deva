import { OFFICIAL_RELAY_URL } from './remote-web'

/** 赞助商远程配置（随手机中转的静态资源部署，见 sponsor/config.json 与 sponsor/README.md）。 */
export const SPONSOR_CONFIG_URL = `${OFFICIAL_RELAY_URL}/sponsor/config.json`

export type SponsorAdapter = 'openai' | 'anthropic' | 'responses'

/**
 * 赞助商内置中转站配置（最多 MAX_SPONSOR_PROVIDERS 个）。打包时从 sponsor/config.json 的 `providers`
 * （兼容旧 `provider`）生成默认集成配置（只含文案与地址，不含 Logo）；启动时先读上次成功拉取的本地缓存，
 * 再向远端验证一次（不存在 / 过期隐藏并清缓存，网络失败沿用缓存或默认集成配置）。
 * logo：不随包内置，远端验证后由主进程按远端配置里的 Logo 地址拉取成 data URI
 * （渲染层 CSP 不允许远程图片）；拉取成功会随配置一起缓存，离线启动时用缓存里的 data URI。
 */
export interface SponsorRelayConfig {
  id: string
  name: string
  badge: string
  description?: string
  logo?: string
  accent: string
  adapter: SponsorAdapter
  apiHost: string
  /** 注册 / 获取密钥的文档链接 */
  docUrl?: string
  /** 生效时间（ISO 8601）；未到时间不显示 */
  startsAt?: string
  /** 过期时间（也兼容配置里写 endsAt）（ISO 8601）；到期不显示 */
  expiresAt?: string
  active: boolean
  pinned: boolean
}

/**
 * 启动验证结果（主进程 → 渲染层）：
 * verified=false → 尚未验证完成 / 网络失败（渲染层继续用打包时的默认集成配置）；
 * verified=true + providers=[] → 远端明确不存在 / 已停用 / 已过期（隐藏全部赞助商项）；
 * verified=true + providers=[…] → 远端验证通过，更新为远端配置（最多 MAX_SPONSOR_PROVIDERS 个）。
 */
export interface SponsorResolution {
  verified: boolean
  providers: SponsorRelayConfig[]
}

/** 同时最多展示的赞助商内置中转站数量（与 docs/sponsorship.md 的 3 个席位一致）。 */
export const MAX_SPONSOR_PROVIDERS = 3

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/i
const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const ADAPTERS: readonly SponsorAdapter[] = ['openai', 'anthropic', 'responses']
/** 缓存里的 Logo 已是 data URI（主进程拉取后转存），不做 https 解析。 */
const DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i
const DATA_IMAGE_MAX = 768 * 1024

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function httpsUrl(v: unknown, base?: string): string | undefined {
  const s = str(v)
  if (!s) return undefined
  try {
    const u = base ? new URL(s, base) : new URL(s)
    return u.protocol === 'https:' ? u.toString() : undefined
  } catch {
    return undefined
  }
}

function isoDate(v: unknown): string | undefined {
  const s = str(v)
  if (!s) return undefined
  const t = Date.parse(s)
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined
}

/**
 * 取配置里的赞助商原始条目：新版 `providers` 数组（最多取前 MAX_SPONSOR_PROVIDERS 个有效项），
 * 兼容旧版单个 `provider` 字段。提供了 `providers`（即使是空数组）就以它为准，不再回退到 `provider`，
 * 这样新版配置可以在保留旧字段给旧客户端的同时用 `providers: []` 停用。
 */
function providerRecords(raw: unknown): Record<string, unknown>[] {
  if (!raw || typeof raw !== 'object') return []
  const r = raw as { providers?: unknown; provider?: unknown }
  if (Array.isArray(r.providers))
    return r.providers.filter(
      (x): x is Record<string, unknown> => !!x && typeof x === 'object'
    )
  if (r.provider && typeof r.provider === 'object') return [r.provider as Record<string, unknown>]
  return []
}

function buildSponsorConfig(
  p: Record<string, unknown>,
  logo: string | undefined,
  docUrl: string | undefined
): SponsorRelayConfig | null {
  if (p.active === false) return null

  const id = str(p.id)
  const name = str(p.name)
  const apiHost = httpsUrl(p.apiHost)
  const adapter = str(p.adapter) as SponsorAdapter
  if (!ID_RE.test(id) || !name || name.length > 80 || !apiHost || !ADAPTERS.includes(adapter)) return null

  const accentRaw = str(p.accent)
  const badgeRaw = str(p.badge)
  const description = str(p.description).slice(0, 240)
  const startsAt = isoDate(p.startsAt)
  const expiresAt = isoDate(p.expiresAt ?? p.endsAt)

  return {
    id,
    name,
    badge: (badgeRaw || '赞助商').slice(0, 20),
    ...(description ? { description } : {}),
    ...(logo ? { logo } : {}),
    accent: HEX_RE.test(accentRaw) ? accentRaw : '#5b5bd6',
    adapter,
    apiHost,
    ...(docUrl ? { docUrl } : {}),
    ...(startsAt ? { startsAt } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    active: true,
    pinned: p.pinned !== false
  }
}

/**
 * 解析 sponsor/config.json 里的赞助商条目（`providers` 数组，兼容旧的单个 `provider`）。
 * 过滤掉字段不合法 / active:false / 不在有效期内的条目，按配置顺序去重，最多返回 MAX_SPONSOR_PROVIDERS 个。
 * 缺省或全部无效时返回空数组（界面不显示赞助商中转站，不影响其余服务商）。
 * `resolveLogo` 供本地覆盖配置按文件路径解析 Logo；缺省按 configUrl 解析 https 地址。
 */
export function parseSponsorConfig(
  raw: unknown,
  configUrl: string,
  resolveLogo?: (logoRaw: string) => string | undefined
): SponsorRelayConfig[] {
  const out: SponsorRelayConfig[] = []
  const seen = new Set<string>()
  for (const p of providerRecords(raw)) {
    const logoRaw = str(p.logo)
    const logo = resolveLogo ? resolveLogo(logoRaw) : httpsUrl(logoRaw, configUrl)
    const cfg = buildSponsorConfig(
      p,
      logo,
      httpsUrl(str(p.docUrl) || p.url, configUrl)
    )
    if (!cfg || seen.has(cfg.id) || !isSponsorConfigActive(cfg)) continue
    seen.add(cfg.id)
    out.push(cfg)
    if (out.length >= MAX_SPONSOR_PROVIDERS) break
  }
  return out
}

/**
 * 解析本地缓存的上次成功配置：Logo 已是 data URI，不是 https 地址。
 * 缓存文件里没有任何可解析条目时返回 null（回退到打包内置配置）；有条目但全部无效 / 过期时返回空数组（隐藏）。
 */
export function parseCachedSponsorConfig(raw: unknown): SponsorRelayConfig[] | null {
  const records = providerRecords(raw)
  if (records.length === 0) return null
  const out: SponsorRelayConfig[] = []
  const seen = new Set<string>()
  let built = 0
  for (const p of records) {
    const logo = str(p.logo)
    const cfg = buildSponsorConfig(
      p,
      DATA_IMAGE_RE.test(logo) && logo.length <= DATA_IMAGE_MAX ? logo : undefined,
      httpsUrl(p.docUrl)
    )
    if (!cfg || seen.has(cfg.id)) continue
    built++
    seen.add(cfg.id)
    if (!isSponsorConfigActive(cfg)) continue
    out.push(cfg)
    if (out.length >= MAX_SPONSOR_PROVIDERS) break
  }
  return built > 0 ? out : null
}

/** 配置当前是否生效（启用 + 在有效期内）。 */
export function isSponsorConfigActive(cfg: SponsorRelayConfig | null | undefined, now = Date.now()): boolean {
  if (!cfg || !cfg.active) return false
  if (cfg.startsAt && Date.parse(cfg.startsAt) > now) return false
  if (cfg.expiresAt && Date.parse(cfg.expiresAt) <= now) return false
  return true
}
