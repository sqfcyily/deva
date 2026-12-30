/**
 * 打包 / 构建前生成内置赞助商中转站默认配置：
 * 读取仓库根目录的 sponsor/config.json，取 `providers` 数组（兼容旧 `provider`），最多 3 个，
 * 写入 src/shared/sponsor-default.generated.ts，随应用一起打包。
 *
 * 只内置文案与地址类字段，**不内联 Logo**：Logo 体积大（base64 内联的高熵文本还会放大安装包、
 * 甚至诱发杀毒软件启发式误报），运行时启动验证阶段再从远端 /sponsor/config.json 指向的 Logo 地址
 * 拉取（见 main/services/sponsor.ts）；离线且无缓存时界面按无 Logo 降级显示。
 *
 * 用法：node scripts/gen-sponsor-default.mjs   （在 apps/desktop 下；dev / build / typecheck 自动执行）
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SPONSOR_DIR = resolve(HERE, '..', '..', '..', 'sponsor')
const CONFIG_FILE = join(SPONSOR_DIR, 'config.json')
const OUT_FILE = join(HERE, '..', 'src', 'shared', 'sponsor-default.generated.ts')

// 与 shared/remote-web.ts 的 OFFICIAL_RELAY_URL 一致（相对链接按远程配置地址解析）
const REMOTE_CONFIG_URL = 'https://m.deva.chat/sponsor/config.json'

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/i
const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const ADAPTERS = ['openai', 'anthropic', 'responses']

const str = (v) => (typeof v === 'string' ? v.trim() : '')

function httpsUrl(v, base) {
  const s = str(v)
  if (!s) return undefined
  try {
    const u = base ? new URL(s, base) : new URL(s)
    return u.protocol === 'https:' ? u.toString() : undefined
  } catch {
    return undefined
  }
}

function isoDate(v) {
  const s = str(v)
  if (!s) return undefined
  const t = Date.parse(s)
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined
}

const MAX_PROVIDERS = 3

function providerRecords(raw) {
  if (!raw || typeof raw !== 'object') return []
  if (Array.isArray(raw.providers)) return raw.providers.filter((x) => x && typeof x === 'object')
  if (raw.provider && typeof raw.provider === 'object') return [raw.provider]
  return []
}

function buildProvider(p) {
  if (!p || typeof p !== 'object') return null
  if (p.active === false) return null

  const id = str(p.id)
  const name = str(p.name)
  const apiHost = httpsUrl(p.apiHost)
  const adapter = str(p.adapter)
  if (!ID_RE.test(id) || !name || name.length > 80 || !apiHost || !ADAPTERS.includes(adapter)) {
    console.warn(`[gen-sponsor] sponsor/config.json 中的服务商 ${id || '(无 id)'} 字段不合法，已跳过`)
    return null
  }

  const description = str(p.description).slice(0, 240)
  const docUrl = httpsUrl(str(p.docUrl) || str(p.url), REMOTE_CONFIG_URL)
  const accentRaw = str(p.accent)
  const badgeRaw = str(p.badge)
  const startsAt = isoDate(p.startsAt)
  const expiresAt = isoDate(p.expiresAt ?? p.endsAt)

  return {
    id,
    name,
    badge: (badgeRaw || '赞助商').slice(0, 20),
    ...(description ? { description } : {}),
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

function buildProviders() {
  if (!existsSync(CONFIG_FILE)) {
    console.warn(`[gen-sponsor] 未找到 ${CONFIG_FILE}，内置赞助商配置为空`)
    return []
  }
  let raw
  try {
    raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
  } catch (err) {
    console.error(`[gen-sponsor] 解析 sponsor/config.json 失败：${err.message}`)
    return []
  }
  const out = []
  const seen = new Set()
  for (const p of providerRecords(raw)) {
    const cfg = buildProvider(p)
    if (!cfg || seen.has(cfg.id)) continue
    seen.add(cfg.id)
    out.push(cfg)
    if (out.length >= MAX_PROVIDERS) break
  }
  return out
}

const providers = buildProviders()
const out = `/**
 * 此文件由 scripts/gen-sponsor-default.mjs 根据 sponsor/config.json 自动生成，请勿手改。
 * 修改赞助商内置中转站配置后，重新执行构建 / typecheck 或 \`npm run gen:sponsor\` 即可更新。
 */
import type { SponsorRelayConfig } from './sponsor'

export const BUNDLED_SPONSOR_PROVIDERS: SponsorRelayConfig[] = ${JSON.stringify(providers, null, 2)}
`
writeFileSync(OUT_FILE, out, 'utf8')
console.log(
  providers.length
    ? `[gen-sponsor] 已生成内置赞助商配置：${providers.map((p) => `${p.name}（${p.id}）`).join('、')}`
    : '[gen-sponsor] 已生成内置赞助商配置：空（不显示内置赞助商中转站）'
)
