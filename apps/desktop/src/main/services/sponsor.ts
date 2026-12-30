import { app, BrowserWindow, ipcMain } from 'electron'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { httpFetch } from '../http'
import {
  MAX_SPONSOR_PROVIDERS,
  SPONSOR_CONFIG_URL,
  isSponsorConfigActive,
  parseCachedSponsorConfig,
  parseSponsorConfig,
  type SponsorRelayConfig,
  type SponsorResolution
} from '../../shared/sponsor'
import { writeFileAtomic } from './atomic-write'
import { getDevaHome } from './config'

/**
 * 赞助商内置中转站（最多 3 个）：打包时已把 sponsor/config.json 的服务商集成为默认配置（见
 * scripts/gen-sponsor-default.mjs 与 shared/sponsor-default.generated.ts），启动时界面直接显示。
 * 打包内置配置只含文案与地址；Logo 不内置，统一在启动验证阶段从远端配置的 Logo 地址拉取。
 *
 * 每次启动验证一次远端 /sponsor/config.json：
 * · 拉取成功且 verified：
 *     - 远端不存在 provider / providers 为空 / active:false / 已过期 → providers=[]，界面隐藏并清除本地缓存；
 *     - 远端配置有效 → 使用远端配置（Logo 拉取成 data URI）并缓存到 DEVA_HOME/sponsor-cache.json。
 * · 网络失败 / 请求失败 / 返回非 JSON → 不覆盖当前配置：先用本地缓存，没有缓存则沿用打包内置配置
 *   （内置配置不含 Logo，界面按无 Logo 降级显示）。
 *
 * 开发模式本地测试：在 DEVA_HOME 放一个 sponsor-config.local.json（结构与 sponsor/config.json 相同，
 * providers 数组最多 3 项，logo 可用相对此文件的路径或 data URI），启动时直接使用它、不请求远端；
 * 打包后的应用不读取该文件。
 *
 * 这样成功拉取过一次后，下次启动即使拉取失败也能显示上次缓存的结果（到期时间仍按缓存里的判断）。
 */

const FETCH_TIMEOUT_MS = 3000
const LOGO_TIMEOUT_MS = 4000
const LOGO_MAX_BYTES = 512 * 1024
const CACHE_FILE = 'sponsor-cache.json'
const LOCAL_CONFIG_FILE = 'sponsor-config.local.json'

const LOGO_MIME: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
}

let current: SponsorResolution = { verified: false, providers: [] }

function cachePath(): string {
  return join(getDevaHome(), CACHE_FILE)
}

/** 读上次成功拉取的配置；文件不存在 / 损坏返回 null（继续走打包内置配置）。 */
function loadCachedResolution(): SponsorResolution | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(cachePath(), 'utf8'))
    const providers = parseCachedSponsorConfig(raw)
    if (!providers) return null
    // 缓存已过有效期：按远端已到期处理，避免继续显示过期赞助商
    return {
      verified: true,
      providers: providers.filter((p) => isSponsorConfigActive(p)).slice(0, MAX_SPONSOR_PROVIDERS)
    }
  } catch {
    return null
  }
}

function saveCachedProviders(providers: SponsorRelayConfig[]): void {
  try {
    if (providers.length === 0) {
      rmSync(cachePath(), { force: true })
      return
    }
    writeFileAtomic(cachePath(), JSON.stringify({ version: 2, providers }, null, 2))
  } catch (e) {
    console.warn('[sponsor] 写入配置缓存失败：', (e as Error)?.message ?? e)
  }
}

/** 开发模式本地测试配置里的 Logo：支持 data URI 或相对配置文件所在目录的路径。 */
function localLogoDataUri(raw: string, baseDir: string): string | undefined {
  const s = raw.trim()
  if (!s) return undefined
  if (/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(s)) return s
  const abs = resolve(baseDir, s)
  const rel = relative(baseDir, abs)
  if (rel.startsWith('..') || rel === '') return undefined
  const mime = LOGO_MIME[extname(abs).toLowerCase()]
  if (!mime || !existsSync(abs)) return undefined
  try {
    const buf = readFileSync(abs)
    if (buf.length === 0 || buf.length > LOGO_MAX_BYTES) return undefined
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return undefined
  }
}

/** 开发模式本地覆盖配置（DEVA_HOME/sponsor-config.local.json）：存在即采用，不请求远端。 */
function loadLocalSponsorOverride(): SponsorRelayConfig[] | null {
  if (app.isPackaged) return null
  const file = join(getDevaHome(), LOCAL_CONFIG_FILE)
  if (!existsSync(file)) return null
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const baseDir = dirname(file)
    return parseSponsorConfig(raw, SPONSOR_CONFIG_URL, (logo) => localLogoDataUri(logo, baseDir))
  } catch (e) {
    console.warn('[sponsor] 读取本地测试配置失败：', (e as Error)?.message ?? e)
    return null
  }
}

async function fetchLogoDataUri(url: string): Promise<string | undefined> {
  try {
    const res = await httpFetch(url, { signal: AbortSignal.timeout(LOGO_TIMEOUT_MS) })
    if (!res.ok) return undefined
    const ct = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (!ct.startsWith('image/')) return undefined
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0 || buf.length > LOGO_MAX_BYTES) return undefined
    return `data:${ct};base64,${buf.toString('base64')}`
  } catch {
    return undefined
  }
}

function broadcast(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      win.webContents.send('sponsor:changed', current)
    } catch {
      /* 窗口可能正在销毁 */
    }
  }
}

/** 解析远端 Logo（https）；拉取失败时沿用上次同服务商缓存里的 Logo，避免离线启动没图。 */
async function resolveRemoteLogo(
  cfg: SponsorRelayConfig,
  prevById: Map<string, SponsorRelayConfig>
): Promise<SponsorRelayConfig> {
  if (!cfg.logo) return cfg
  const logo = await fetchLogoDataUri(cfg.logo)
  if (logo) return { ...cfg, logo }
  const prevLogo = prevById.get(cfg.id)?.logo
  if (prevLogo) return { ...cfg, logo: prevLogo }
  const { logo: _omit, ...rest } = cfg
  return rest
}

async function verifySponsorConfig(): Promise<void> {
  let raw: unknown
  try {
    const res = await httpFetch(SPONSOR_CONFIG_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'application/json' }
    })
    // 远端明确没有这份配置：视为不存在，隐藏赞助商内置中转站
    if (res.status === 404 || res.status === 410) {
      current = { verified: true, providers: [] }
      saveCachedProviders([])
      broadcast()
      return
    }
    if (!res.ok) return
    raw = await res.json()
  } catch {
    // 网络不好 / 超时 / 非 JSON：验证未完成，保留当前配置（本地缓存或打包内置配置）
    return
  }

  const parsed = parseSponsorConfig(raw, SPONSOR_CONFIG_URL)
  if (parsed.length === 0) {
    current = { verified: true, providers: [] }
    saveCachedProviders([])
    broadcast()
    return
  }
  const prevById = new Map(current.providers.map((p) => [p.id, p]))
  const providers = await Promise.all(parsed.map((cfg) => resolveRemoteLogo(cfg, prevById)))
  current = { verified: true, providers }
  saveCachedProviders(providers)
  broadcast()
}

export function registerSponsorIpc(): void {
  // 开发模式本地覆盖配置：直接生效，不请求远端（方便预览多个赞助商的呈现）。
  const local = loadLocalSponsorOverride()
  if (local) {
    current = { verified: true, providers: local }
    ipcMain.handle('sponsor:get-config', (): SponsorResolution => current)
    return
  }
  const cached = loadCachedResolution()
  if (cached) current = cached
  ipcMain.handle('sponsor:get-config', (): SponsorResolution => current)
  // 每次启动验证一次，不阻塞启动与首次引导
  void verifySponsorConfig()
}
