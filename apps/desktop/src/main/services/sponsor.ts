import { BrowserWindow, ipcMain } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { httpFetch } from '../http'
import {
  SPONSOR_CONFIG_URL,
  normalizeCachedSponsorConfig,
  parseSponsorConfig,
  type SponsorRelayConfig
} from '../../shared/sponsor'
import { getDevaHome } from './config'
import { writeFileAtomic } from './atomic-write'

/**
 * 赞助商内置中转站：启动时从官方中转的静态资源拉取 sponsor/config.json，缓存到 ~/.deva/sponsor.json。
 * 拉取失败 / 未配置 provider 时用缓存（缓存也没有则不显示赞助商项），不阻塞启动与首次引导。
 * Logo 由主进程拉取成 data URI（渲染层 CSP 不允许远程图片）；apiHost 等字段在此严格校验。
 */

const FETCH_TIMEOUT_MS = 3000
const LOGO_TIMEOUT_MS = 4000
const LOGO_MAX_BYTES = 512 * 1024

let current: SponsorRelayConfig | null = null

function cachePath(): string {
  return join(getDevaHome(), 'sponsor.json')
}

function loadCache(): SponsorRelayConfig | null {
  try {
    const raw = JSON.parse(readFileSync(cachePath(), 'utf8')) as { provider?: unknown }
    return normalizeCachedSponsorConfig(raw?.provider)
  } catch {
    return null
  }
}

function saveCache(provider: SponsorRelayConfig | null): void {
  try {
    writeFileAtomic(cachePath(), JSON.stringify({ fetchedAt: Date.now(), provider }, null, 2))
  } catch {
    /* 缓存写失败不影响本次运行 */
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

async function refreshSponsorConfig(): Promise<void> {
  try {
    const res = await httpFetch(SPONSOR_CONFIG_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'application/json' }
    })
    if (!res.ok) return
    const raw: unknown = await res.json()
    const parsed = parseSponsorConfig(raw, SPONSOR_CONFIG_URL)
    if (parsed?.logo) {
      const logo = await fetchLogoDataUri(parsed.logo)
      if (logo) parsed.logo = logo
      else delete parsed.logo
    }
    const changed = JSON.stringify(parsed) !== JSON.stringify(current)
    current = parsed
    saveCache(current)
    if (changed) broadcast()
  } catch {
    /* 离线 / 网络失败 / 配置不合法：保留缓存或空配置 */
  }
}

export function registerSponsorIpc(): void {
  current = loadCache()
  ipcMain.handle('sponsor:get-config', (): SponsorRelayConfig | null => current)
  // 后台拉取，不阻塞启动；窗口尚未就绪时渲染层首次 get-config 也能拿到缓存。
  void refreshSponsorConfig()
}
