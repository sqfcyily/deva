import { OFFICIAL_RELAY_URL } from './remote-web'

/** 赞助商远程配置（随手机中转的静态资源部署，见 sponsor/config.json 与 sponsor/README.md）。 */
export const SPONSOR_CONFIG_URL = `${OFFICIAL_RELAY_URL}/sponsor/config.json`

export type SponsorAdapter = 'openai' | 'anthropic' | 'responses'

/**
 * 赞助商内置中转站配置。来自远程 sponsor/config.json 的 `provider` 字段；
 * logo 在主进程拉取后转成 data URI 下发给渲染层（渲染层 CSP 不允许远程图片）。
 */
export interface SponsorRelayConfig {
  id: string
  name: string
  badge: string
  description?: string
  /** data URI（主进程拉取并缓存）或远程 URL（仅在主进程内部解析阶段使用） */
  logo?: string
  accent: string
  adapter: SponsorAdapter
  apiHost: string
  /** 注册 / 获取密钥的文档链接 */
  docUrl?: string
  active: boolean
  pinned: boolean
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/i
const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const ADAPTERS: readonly SponsorAdapter[] = ['openai', 'anthropic', 'responses']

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

/**
 * 解析 sponsor/config.json 里的 `provider` 字段。缺省 / active:false / 字段不合法时回 null
 * （界面不显示赞助商中转站，不影响其余服务商）。
 */
export function parseSponsorConfig(raw: unknown, configUrl: string): SponsorRelayConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const rawProvider = (raw as { provider?: unknown }).provider
  if (!rawProvider || typeof rawProvider !== 'object') return null
  const p = rawProvider as Record<string, unknown>
  if (p.active === false) return null

  const id = str(p.id)
  const name = str(p.name)
  const apiHost = httpsUrl(p.apiHost)
  const adapter = str(p.adapter) as SponsorAdapter
  if (!ID_RE.test(id) || !name || name.length > 80 || !apiHost || !ADAPTERS.includes(adapter)) return null

  const accentRaw = str(p.accent)
  const badgeRaw = str(p.badge)
  const description = str(p.description).slice(0, 240)
  const logo = httpsUrl(p.logo, configUrl)
  const docUrl = httpsUrl(str(p.docUrl) || p.url, configUrl)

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
    active: true,
    pinned: p.pinned !== false
  }
}

/** 校验缓存文件里读回的已规范化配置（logo 已是 data URI，不再走远程 URL 校验）。 */
export function normalizeCachedSponsorConfig(raw: unknown): SponsorRelayConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Partial<SponsorRelayConfig>
  const id = str(p.id)
  const name = str(p.name)
  const adapter = str(p.adapter) as SponsorAdapter
  const apiHost = httpsUrl(p.apiHost)
  if (!ID_RE.test(id) || !name || !apiHost || !ADAPTERS.includes(adapter)) return null
  const logo = typeof p.logo === 'string' && p.logo.startsWith('data:image/') ? p.logo : undefined
  const docUrl = httpsUrl(p.docUrl)
  return {
    id,
    name,
    badge: str(p.badge) || '赞助商',
    ...(str(p.description) ? { description: str(p.description) } : {}),
    ...(logo ? { logo } : {}),
    accent: HEX_RE.test(str(p.accent)) ? str(p.accent) : '#5b5bd6',
    adapter,
    apiHost,
    ...(docUrl ? { docUrl } : {}),
    active: true,
    pinned: p.pinned !== false
  }
}
