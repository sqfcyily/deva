import { OFFICIAL_RELAY_URL } from './remote-web'

/** 赞助商远程配置（随手机中转的静态资源部署，见 sponsor/config.json 与 sponsor/README.md）。 */
export const SPONSOR_CONFIG_URL = `${OFFICIAL_RELAY_URL}/sponsor/config.json`

export type SponsorAdapter = 'openai' | 'anthropic' | 'responses'

/**
 * 赞助商内置中转站配置。打包时从 sponsor/config.json 的 `provider` 字段生成默认集成配置；
 * 启动时先读上次成功拉取的本地缓存，再向远端验证一次（不存在 / 过期隐藏并清缓存，网络失败沿用缓存或默认集成配置）。
 * logo：打包默认配置里为本地文件转成的 data URI；远端验证后由主进程拉取成 data URI
 * （渲染层 CSP 不允许远程图片）。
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
 * verified=true + provider=null → 远端明确不存在 / 已停用 / 已过期（隐藏赞助商项）；
 * verified=true + provider=配置 → 远端验证通过，更新为远端配置。
 */
export interface SponsorResolution {
  verified: boolean
  provider: SponsorRelayConfig | null
}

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

function providerObject(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const rawProvider = (raw as { provider?: unknown }).provider
  if (!rawProvider || typeof rawProvider !== 'object') return null
  return rawProvider as Record<string, unknown>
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
 * 解析 sponsor/config.json 里的 `provider` 字段。缺省 / active:false / 字段不合法时回 null
 * （界面不显示赞助商中转站，不影响其余服务商）。过期 / 未到生效时间由 `isSponsorConfigActive` 判断。
 */
export function parseSponsorConfig(raw: unknown, configUrl: string): SponsorRelayConfig | null {
  const p = providerObject(raw)
  if (!p) return null
  return buildSponsorConfig(
    p,
    httpsUrl(p.logo, configUrl),
    httpsUrl(str(p.docUrl) || p.url, configUrl)
  )
}

/** 解析本地缓存的上次成功配置：Logo 已是 data URI，不是 https 地址。 */
export function parseCachedSponsorConfig(raw: unknown): SponsorRelayConfig | null {
  const p = providerObject(raw)
  if (!p) return null
  const logo = str(p.logo)
  return buildSponsorConfig(
    p,
    DATA_IMAGE_RE.test(logo) && logo.length <= DATA_IMAGE_MAX ? logo : undefined,
    httpsUrl(p.docUrl)
  )
}

/** 配置当前是否生效（启用 + 在有效期内）。 */
export function isSponsorConfigActive(cfg: SponsorRelayConfig | null | undefined, now = Date.now()): boolean {
  if (!cfg || !cfg.active) return false
  if (cfg.startsAt && Date.parse(cfg.startsAt) > now) return false
  if (cfg.expiresAt && Date.parse(cfg.expiresAt) <= now) return false
  return true
}
