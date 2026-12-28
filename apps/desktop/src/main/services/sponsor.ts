import { BrowserWindow, ipcMain } from 'electron'
import { httpFetch } from '../http'
import {
  SPONSOR_CONFIG_URL,
  isSponsorConfigActive,
  parseSponsorConfig,
  type SponsorResolution
} from '../../shared/sponsor'

/**
 * 赞助商内置中转站：打包时已把 sponsor/config.json 的 provider 集成为默认配置（见
 * scripts/gen-sponsor-default.mjs 与 shared/sponsor-default.generated.ts），启动时界面直接显示。
 *
 * 每次启动验证一次远端 /sponsor/config.json：
 * · 拉取成功且 verified：
 *     - 远端不存在 provider / active:false / 已过期 → provider=null，界面隐藏；
 *     - 远端配置有效 → 使用远端配置（Logo 拉取成 data URI）。
 * · 网络失败 / 请求失败 / 返回非 JSON → 不覆盖默认集成配置（界面继续显示打包时的配置）。
 */

const FETCH_TIMEOUT_MS = 3000
const LOGO_TIMEOUT_MS = 4000
const LOGO_MAX_BYTES = 512 * 1024

let current: SponsorResolution = { verified: false, provider: null }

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
      broadcast()
      return
    }
    if (!res.ok) return
    raw = await res.json()
  } catch {
    // 网络不好 / 超时 / 非 JSON：验证未完成，保留打包时的默认集成配置
    return
  }

  const parsed = parseSponsorConfig(raw, SPONSOR_CONFIG_URL)
  if (!parsed || !isSponsorConfigActive(parsed)) {
    current = { verified: true, provider: null }
    broadcast()
    return
  }
  if (parsed.logo) {
    const logo = await fetchLogoDataUri(parsed.logo)
    if (logo) parsed.logo = logo
    else delete parsed.logo
  }
  current = { verified: true, provider: parsed }
  broadcast()
}

export function registerSponsorIpc(): void {
  ipcMain.handle('sponsor:get-config', (): SponsorResolution => current)
  // 每次启动验证一次，不阻塞启动与首次引导
  void verifySponsorConfig()
}
