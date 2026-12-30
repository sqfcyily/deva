import { BrowserWindow, ipcMain } from 'electron'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { httpFetch } from '../http'
import {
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
 * 赞助商内置中转站：打包时已把 sponsor/config.json 的 provider 集成为默认配置（见
 * scripts/gen-sponsor-default.mjs 与 shared/sponsor-default.generated.ts），启动时界面直接显示。
 *
 * 每次启动验证一次远端 /sponsor/config.json：
 * · 拉取成功且 verified：
 *     - 远端不存在 provider / active:false / 已过期 → provider=null，界面隐藏并清除本地缓存；
 *     - 远端配置有效 → 使用远端配置（Logo 拉取成 data URI）并缓存到 DEVA_HOME/sponsor-cache.json。
 * · 网络失败 / 请求失败 / 返回非 JSON → 不覆盖当前配置：先用本地缓存，没有缓存则沿用打包内置配置。
 *
 * 这样成功拉取过一次后，下次启动即使拉取失败也能显示上次缓存的结果（到期时间仍按缓存里的判断）。
 */

const FETCH_TIMEOUT_MS = 3000
const LOGO_TIMEOUT_MS = 4000
const LOGO_MAX_BYTES = 512 * 1024
const CACHE_FILE = 'sponsor-cache.json'

let current: SponsorResolution = { verified: false, provider: null }

function cachePath(): string {
  return join(getDevaHome(), CACHE_FILE)
}

/** 读上次成功拉取的配置；文件不存在 / 损坏返回 null（继续走打包内置配置）。 */
function loadCachedResolution(): SponsorResolution | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(cachePath(), 'utf8'))
    const provider = parseCachedSponsorConfig(raw)
    if (!provider) return null
    // 缓存已过有效期：按远端已到期处理，避免继续显示过期赞助商
    return { verified: true, provider: isSponsorConfigActive(provider) ? provider : null }
  } catch {
    return null
  }
}

function saveCachedProvider(provider: SponsorRelayConfig | null): void {
  try {
    if (!provider) {
      rmSync(cachePath(), { force: true })
      return
    }
    writeFileAtomic(cachePath(), JSON.stringify({ version: 1, provider }, null, 2))
  } catch (e) {
    console.warn('[sponsor] 写入配置缓存失败：', (e as Error)?.message ?? e)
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

async function verifySponsorConfig(): Promise<void> {
  let raw: unknown
  try {
    const res = await httpFetch(SPONSOR_CONFIG_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'application/json' }
    })
    // 远端明确没有这份配置：视为不存在，隐藏赞助商内置中转站
    if (res.status === 404 || res.status === 410) {
      current = { verified: true, provider: null }
      saveCachedProvider(null)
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
  if (!parsed || !isSponsorConfigActive(parsed)) {
    current = { verified: true, provider: null }
    saveCachedProvider(null)
    broadcast()
    return
  }
  if (parsed.logo) {
    const logo = await fetchLogoDataUri(parsed.logo)
    if (logo) {
      parsed.logo = logo
    } else if (current.provider?.id === parsed.id && current.provider.logo) {
      // Logo 拉取失败时沿用上次同服务商的缓存 Logo，避免离线启动没图
      parsed.logo = current.provider.logo
    } else {
      delete parsed.logo
    }
  }
  current = { verified: true, provider: parsed }
  saveCachedProvider(parsed)
  broadcast()
}

export function registerSponsorIpc(): void {
  const cached = loadCachedResolution()
  if (cached) current = cached
  ipcMain.handle('sponsor:get-config', (): SponsorResolution => current)
  // 每次启动验证一次，不阻塞启动与首次引导
  void verifySponsorConfig()
}
