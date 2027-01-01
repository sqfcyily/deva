/**
 * Markdown 超链接分类与本地文件路径提取（主进程与渲染层共用）。
 *
 * 区分：
 *  - 正常外链（http/https/mailto 等）→ 走系统浏览器；
 *  - 页内锚点（#...）→ 页内跳转，不走浏览器；
 *  - 本地文件 / 目录路径（file://、Windows 盘符、UNC、~/、POSIX 绝对路径、相对路径）→ 走文件资源管理器；
 *  - 危险或未知协议（javascript:、data: 等）→ 一律拦截为 invalid。
 */

/** 渲染层 react-markdown urlTransform 内部标记：把本地文件链接与普通外链明确隔开。 */
export const FILE_LINK_PREFIX = 'deva-file:'

const SAFE_EXTERNAL_RE = /^(?:https?|mailto|ircs?|xmpp|tel):/i
const BLOCKED_SCHEME_RE = /^(?:javascript|vbscript|data|blob|about|chrome|edge|devtools):/i
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/
const WIN_DRIVE_RE = /^[a-zA-Z]:[\\/]/
const WIN_UNC_RE = /^\\\\[^\\/]+\\[^\\/]+/
const FILE_LINE_ANCHOR_RE = /#(?:L?\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i
const LINE_COL_SUFFIX_RE = /:(\d+)(?::(\d+))?$/

export type ClassifiedHref =
  | { kind: 'external'; url: string }
  | { kind: 'file'; path: string }
  | { kind: 'hash'; href: string }
  | { kind: 'invalid' }

/** 是否为允许交给系统浏览器 / 系统默认协议处理的外链。 */
export function isSafeExternalUrl(url: string): boolean {
  return SAFE_EXTERNAL_RE.test(url.trim())
}

/** 安全解码 URL 百分号编码（兼容 UTF-8 多字节字符与文件名中夹带的字面 `%`）。 */
function safeDecodePercent(raw: string): string {
  if (!raw.includes('%')) return raw
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw.replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => {
      try {
        return decodeURIComponent(m)
      } catch {
        return m
      }
    })
  }
}

/** 剥离文件路径尾部的 `:行号` / `:行号:列号`（不动 Windows 盘符冒号）。 */
function stripLineCol(raw: string): string {
  const m = LINE_COL_SUFFIX_RE.exec(raw)
  if (!m) return raw
  const head = raw.slice(0, m.index)
  // 防止把空串或孤立的盘符名裁坏
  if (!head || /^[a-zA-Z]$/.test(head)) return raw
  return head
}

/** 解析 `file:` URL 为本地路径字符串；格式不合法返回 null。 */
function parseFileUrl(raw: string): string | null {
  // file: URL 规范里 `?` 与 `#` 属于查询/锚点，先剥离。
  const noFrag = raw.replace(/[?#].*$/, '')
  let extracted: string | null = null
  let m: RegExpExecArray | null

  // file:///C:/foo、file://localhost/C:/foo、file://C:/foo（模型常漏写第三个斜杠）
  if ((m = /^file:\/\/\/([a-zA-Z]:[\\/].*)$/i.exec(noFrag))) {
    extracted = m[1]
  } else if ((m = /^file:\/\/localhost\/([a-zA-Z]:[\\/].*)$/i.exec(noFrag))) {
    extracted = m[1]
  } else if ((m = /^file:\/\/([a-zA-Z]:[\\/].*)$/i.exec(noFrag))) {
    extracted = m[1]
  } else if ((m = /^file:\/\/localhost(\/.*)$/i.exec(noFrag))) {
    extracted = m[1]
  } else if ((m = /^file:\/\/(\/.*)$/i.exec(noFrag))) {
    // file:///Users/a/b → m[1] === '/Users/a/b'
    extracted = m[1]
  } else if ((m = /^file:\/\/([^/\\]+)([\\/].*)$/i.exec(noFrag))) {
    // file://server/share/path → \\server\share\path
    extracted = `\\\\${m[1]}${m[2].replace(/\//g, '\\')}`
  }

  if (!extracted) return null
  const decoded = stripLineCol(safeDecodePercent(extracted)).trim()
  return decoded || null
}

/**
 * 分类 Markdown 链接的原始 href。
 * 不改动文本内容本身，仅区分外链、页内锚点、本地文件路径与不安全协议。
 */
export function classifyMarkdownHref(href: string): ClassifiedHref {
  const raw = href.trim()
  if (!raw) return { kind: 'invalid' }

  if (raw.startsWith('#')) return { kind: 'hash', href: raw }
  // 协议相对外链（如 //example.com/a），不要误当 POSIX 路径
  if (raw.startsWith('//') && !raw.startsWith('///')) {
    return { kind: 'external', url: `https:${raw}` }
  }
  if (SAFE_EXTERNAL_RE.test(raw)) return { kind: 'external', url: raw }

  if (/^file:/i.test(raw)) {
    const p = parseFileUrl(raw)
    return p ? { kind: 'file', path: p } : { kind: 'invalid' }
  }

  // Windows 盘符绝对路径（C:\... 或 C:/...）与 UNC 共享路径（\\server\share\...）
  if (WIN_DRIVE_RE.test(raw) || WIN_UNC_RE.test(raw)) {
    const cleaned = stripLineCol(safeDecodePercent(raw.replace(FILE_LINE_ANCHOR_RE, ''))).trim()
    return cleaned ? { kind: 'file', path: cleaned } : { kind: 'invalid' }
  }

  if (BLOCKED_SCHEME_RE.test(raw)) return { kind: 'invalid' }

  // 其它带冒号的协议：排除 `README.md:12` 这类「文件名:行号」后再全部拦截。
  if (SCHEME_RE.test(raw)) {
    const isFileWithLine = /^[^:/\\]+:\d+(?::\d+)?(?:#.*)?$/.test(raw)
    if (!isFileWithLine) return { kind: 'invalid' }
  }

  // 裸 www. 域名按外链处理
  if (/^www\.[^\s/]+/i.test(raw)) {
    return { kind: 'external', url: `https://${raw}` }
  }

  // Home 目录、POSIX 绝对路径、或相对路径（如 ./a.ts、../b.md、apps/desktop/src/index.ts:10）
  const cleaned = stripLineCol(safeDecodePercent(raw.replace(FILE_LINE_ANCHOR_RE, ''))).trim()
  return cleaned ? { kind: 'file', path: cleaned } : { kind: 'invalid' }
}

/** 将本地文件路径编码为 react-markdown 内部使用的标记 href。 */
export function encodeFileLinkHref(path: string): string {
  return `${FILE_LINK_PREFIX}${encodeURIComponent(path)}`
}

/** 从标记 href 还原本地文件路径；非文件链接返回 null。 */
export function decodeFileLinkHref(href: string | undefined): string | null {
  if (!href || !href.startsWith(FILE_LINK_PREFIX)) return null
  try {
    const decoded = decodeURIComponent(href.slice(FILE_LINK_PREFIX.length))
    return decoded || null
  } catch {
    return null
  }
}

/** 判断路径是否已是绝对路径或 `~` 主目录路径（跨平台）。 */
export function isAbsoluteOrHomePath(p: string): boolean {
  return (
    WIN_DRIVE_RE.test(p) ||
    WIN_UNC_RE.test(p) ||
    p.startsWith('/') ||
    /^~(?:[\\/]|$)/.test(p)
  )
}

/** 按平台整理用于展示/悬停提示的分隔符（不改变语义）。 */
export function formatPathForPlatform(p: string, platform: string): string {
  if (platform === 'win32' && (WIN_DRIVE_RE.test(p) || WIN_UNC_RE.test(p))) {
    return p.replace(/\//g, '\\')
  }
  return p
}
