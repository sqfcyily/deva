import { dialog, ipcMain, shell, type BrowserWindow, type OpenDialogOptions } from 'electron'
import { promises as fs } from 'fs'
import { homedir } from 'os'
import { basename, isAbsolute, join, resolve } from 'path'
import { assertInside, isInsideRoot, trustRoot } from './fs-guard'
import { getSession } from './chat-store'
import { roleHome } from './role-home'

/**
 * 工作区文件服务（主进程）。
 * 安全基线：所有读写都必须落在「已打开的项目根目录」之内，防止路径穿越。
 * 受信根集合与校验统一在 ./fs-guard，供 fs IPC 与 Agent 文件工具共享。
 * 详见 docs/architecture/security.md。
 */

export interface DirEntry {
  name: string
  path: string
  type: 'dir' | 'file'
}

export interface OpenFolderResult {
  path: string
  name: string
}

export interface ReadFileResult {
  path: string
  content: string
  /** 超过大小上限，未加载内容 */
  tooLarge?: boolean
  /** 疑似二进制，未加载内容 */
  binary?: boolean
}

const MAX_FILE_BYTES = 2 * 1024 * 1024 // 2MB，超过则不加载正文

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

function expandHomePath(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) return join(homedir(), rawPath.slice(2))
  return rawPath
}

function isAbsPath(p: string): boolean {
  return isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\')
}

/**
 * 解析 Markdown 文件链接里的路径：展开 `~`，绝对路径直接规范化；
 * 相对路径按所属对话的聚焦工作区与角色默认工作区依次尝试（优先返回真实存在的那个）。
 */
async function resolveLinkPath(rawPath: string, sessionId?: string): Promise<string | null> {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  const expanded = expandHomePath(trimmed)
  if (isAbsPath(expanded)) return resolve(expanded)

  const candidates: string[] = []
  if (sessionId) {
    const s = getSession(sessionId)
    if (s?.focusRoot) candidates.push(s.focusRoot)
    if (s) candidates.push(roleHome(s.personaId))
  }
  if (candidates.length === 0) return null

  const resolvedCandidates = candidates.map((base) => resolve(base, expanded))
  for (const cand of resolvedCandidates) {
    const st = await fs.stat(cand).catch(() => null)
    if (st) return cand
  }
  return resolvedCandidates[0]
}

export function registerWorkspaceIpc(getWindow: () => BrowserWindow | null): void {
  // 打开文件夹对话框 → 选中目录登记为受信根
  ipcMain.handle('fs:open-folder', async (): Promise<OpenFolderResult | null> => {
    const win = getWindow()
    const opts: OpenDialogOptions = { properties: ['openDirectory'], title: '打开项目文件夹' }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled || res.filePaths.length === 0) return null
    const dir = resolve(res.filePaths[0])
    trustRoot(dir)
    return { path: dir, name: basename(dir) || dir }
  })

  // 在系统文件管理器（资源管理器 / 访达）中打开目录。
  // 只收受信根内的「目录」：shell.openPath 对文件等于双击运行，绝不能让渲染层借此执行任意文件。
  ipcMain.handle('fs:reveal-folder', async (_e, dirPath: unknown): Promise<{ ok: boolean }> => {
    if (typeof dirPath !== 'string' || !dirPath || !isInsideRoot(dirPath)) return { ok: false }
    const stat = await fs.stat(dirPath).catch(() => null)
    if (!stat?.isDirectory()) return { ok: false }
    // openPath 成功返回空串，失败返回错误描述
    return { ok: (await shell.openPath(resolve(dirPath))) === '' }
  })

  // 解析输出内容里文件地址链接对应的本机绝对路径（用于右键「复制文件路径」等）。
  ipcMain.handle(
    'fs:resolve-link-path',
    async (_e, rawPath: unknown, sessionId?: unknown): Promise<string | null> => {
      if (typeof rawPath !== 'string') return null
      return resolveLinkPath(rawPath, typeof sessionId === 'string' ? sessionId : undefined)
    }
  )

  // 在系统文件资源管理器中打开 / 定位输出内容里的文件地址链接：
  // 绝不对文件调 shell.openPath（避免执行任意文件）：文件一律 showItemInFolder 定位选中；
  // 目录在 open 模式下直接打开该目录，reveal 模式下在父文件夹中定位选中。
  ipcMain.handle(
    'fs:open-link-path',
    async (
      _e,
      rawPath: unknown,
      opts?: unknown
    ): Promise<{ ok: boolean; path?: string; notFound?: boolean }> => {
      if (typeof rawPath !== 'string') return { ok: false }
      const o = (opts && typeof opts === 'object' ? opts : {}) as {
        sessionId?: unknown
        mode?: unknown
      }
      const sessionId = typeof o.sessionId === 'string' ? o.sessionId : undefined
      const mode = o.mode === 'reveal' ? 'reveal' : 'open'
      const target = await resolveLinkPath(rawPath, sessionId)
      if (!target) return { ok: false, notFound: true }
      const stat = await fs.stat(target).catch(() => null)
      if (!stat) return { ok: false, path: target, notFound: true }
      if (mode === 'open' && stat.isDirectory()) {
        return { ok: (await shell.openPath(target)) === '', path: target }
      }
      shell.showItemInFolder(target)
      return { ok: true, path: target }
    }
  )

  // 读取目录（单层，懒加载）：目录在前，随后按名排序
  ipcMain.handle('fs:read-dir', async (_e, dirPath: string): Promise<DirEntry[]> => {
    assertInside(dirPath)
    const dirents = await fs.readdir(dirPath, { withFileTypes: true })
    const entries: DirEntry[] = dirents
      .filter((d) => d.isDirectory() || d.isFile())
      .map((d) => ({
        name: d.name,
        path: join(dirPath, d.name),
        type: d.isDirectory() ? 'dir' : 'file'
      }))
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return entries
  })

  // 读取文件正文（防御超大 / 二进制）
  ipcMain.handle('fs:read-file', async (_e, filePath: string): Promise<ReadFileResult> => {
    assertInside(filePath)
    const stat = await fs.stat(filePath)
    if (stat.size > MAX_FILE_BYTES) return { path: filePath, content: '', tooLarge: true }
    const buf = await fs.readFile(filePath)
    if (looksBinary(buf)) return { path: filePath, content: '', binary: true }
    return { path: filePath, content: buf.toString('utf8') }
  })

  // 写入文件正文
  ipcMain.handle('fs:write-file', async (_e, filePath: string, content: string): Promise<{ ok: true }> => {
    assertInside(filePath)
    await fs.writeFile(filePath, content, 'utf8')
    return { ok: true }
  })
}
