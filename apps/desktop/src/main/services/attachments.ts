import { dialog, ipcMain, type BrowserWindow, type OpenDialogOptions } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { promises as fs } from 'fs'
import { basename, dirname, extname, join, resolve } from 'path'
import type { ContentPart } from '../providers/types'
import { trustRoot } from './fs-guard'
import { sniffImageMime, thumbnailDataUrl } from './image-read'

/**
 * 附加文件服务（主进程）。
 * 用户经原生选择框「亲手挑选」的文件才可读取——与项目根守卫（fs-guard）不同：
 * 附件常在项目目录之外（桌面的 PDF、文档里的图片），因此不走 assertInside，
 * 改用「本会话白名单」闸门：只有刚被 pick 选中且体积/类型合规的绝对路径才允许后续读取，
 * 防止渲染层伪造任意路径读盘。大文件 base64 只在主进程内产生，绝不回传渲染层。
 */

/** file = 只把位置交给模型的文件（内容读不进消息：Word 等格式，或超过体积上限），模型按路径用工具读。 */
export type AttachmentKind = 'image' | 'document' | 'text' | 'file' | 'unsupported'

export interface PickedAttachment {
  path: string
  name: string
  ext: string
  size: number
  kind: AttachmentKind
  /** 类型受支持且体积合规，可发给模型 */
  supported: boolean
  /** 不受支持时的原因（展示用） */
  reason?: string
}

/** 文本类附件注入模型时的前缀标记（供历史重建识别为「附件」而非提问正文）。 */
export const ATTACH_TEXT_PREFIX = '[附件文件] '

/** 文件夹附件注入模型时的前缀标记：其后是绝对路径（首行），供历史重建识别为「文件夹」。 */
export const ATTACH_FOLDER_PREFIX = '[附件文件夹] '

/** 只给位置的文件附件注入模型时的前缀标记：其后是绝对路径（首行），供历史重建识别为「文件」。 */
export const ATTACH_PATH_PREFIX = '[附件文件路径] '

/** 只发了附件、没写字时代填的提问正文（模型需要一句话；手机端不把它当用户的话显示）。 */
export const ATTACHMENTS_ONLY_QUESTION = '请理解并处理上述附件。'

/** 拖入 / 粘贴的条目里认出的文件夹。 */
export interface DroppedFolder {
  path: string
  name: string
}

/** 拖入 / 粘贴的一项：文件夹，或带真实路径的文件（已按选择框同样的规则判定并授权）。 */
export type DroppedEntry = { folder: DroppedFolder } | { file: PickedAttachment }

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

// 可作为纯文本注入的扩展名（代码 / 配置 / 文档源）。
const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.csv', '.tsv', '.log',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte',
  '.html', '.htm', '.css', '.scss', '.less', '.xml', '.svg',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.kts', '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.php',
  '.swift', '.m', '.mm', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.sql', '.gradle', '.properties',
  '.env', '.r', '.dart', '.lua', '.pl', '.dockerfile', '.makefile', '.cmake'
])

const MAX_IMAGE = 5 * 1024 * 1024 // 5MB
const MAX_PDF = 20 * 1024 * 1024 // 20MB（Anthropic 上限约 32MB，留余量）
const MAX_TEXT = 512 * 1024 // 512KB（避免文本注入撑爆上下文）

function classify(ext: string): AttachmentKind {
  const e = ext.toLowerCase()
  if (e in IMAGE_MIME) return 'image'
  if (e === '.pdf') return 'document'
  if (TEXT_EXT.has(e)) return 'text'
  return 'unsupported'
}

// 本会话内被用户明确选中且合规的绝对路径白名单。
const allowed = new Set<string>()

/**
 * 本会话内被用户拖入 / 粘贴的文件夹（绝对路径）。文件夹只把位置告诉模型、不读内容，
 * 但仍只认用户亲手拖进来的：路径由 preload 从真实的 File 对象取出（webUtils.getPathForFile），
 * 页面脚本只能递 File、递不了路径字符串，伪造不出这里的条目。
 */
const allowedDirs = new Set<string>()

/**
 * 本会话内只给位置的文件（绝对路径）：内容读不进消息（不支持的格式、超过体积上限），发送时只告诉模型位置。
 * 与 allowed 同样只认用户亲手选中 / 拖入 / 粘贴的。
 */
const allowedFiles = new Set<string>()

/**
 * 粘贴附件的落盘目录。粘贴来的只有字节、没有路径（截图尤其如此），故由主进程写到这里再走同一套
 * 白名单——渲染层只交内容、从不交路径，「不能伪造任意路径读盘」的不变式不变。
 * 白名单是内存态、随重启清空，上次运行留下的文件已无用：注册 IPC 时整目录清掉。
 * 发送时内容即转成 base64 块进历史，文件只需活到发送前。
 */
const PASTE_DIR = join(tmpdir(), 'deva-paste')

/**
 * 粘贴去重：同一内容（sha256）重复粘贴返回同一条附件（同一路径），渲染层按路径过滤即只留一份。
 * 过大不读字节的，按「文件名 + 体积」认同一个。随进程存活，与白名单同寿命。
 */
const pasted = new Map<string, PickedAttachment>()

/**
 * 统一的类型/体积判定：能直接读进消息的登记 allowed；读不进的（不支持的格式、超过体积上限）登记 allowedFiles，
 * 改为只把位置交给模型（kind = file）。选择框、拖入与粘贴共用，限额只此一处。
 * byPath = false：这份文件没有可交给模型的位置（粘贴来的大文件没读字节、没落盘），读不进就是不支持。
 */
function inspect(abs: string, size: number, byPath = true): PickedAttachment {
  const name = basename(abs)
  const ext = extname(abs).toLowerCase()
  const kind = classify(ext)
  let reason: string | undefined
  if (kind === 'unsupported') reason = '暂不支持的文件类型'
  else if (kind === 'image' && size > MAX_IMAGE) reason = '图片过大（>5MB）'
  else if (kind === 'document' && size > MAX_PDF) reason = 'PDF 过大（>20MB）'
  else if (kind === 'text' && size > MAX_TEXT) reason = '文本过大（>512KB）'
  if (!reason) {
    allowed.add(abs)
    return { path: abs, name, ext, size, kind, supported: true }
  }
  if (byPath) {
    allowedFiles.add(abs)
    return { path: abs, name, ext, size, kind: 'file', supported: true }
  }
  return { path: abs, name, ext, size, kind, supported: false, reason }
}

/** 粘贴文件名：剥掉路径与 Windows 非法字符；截图等无名/通用名（image.png）按时间戳重命名。 */
function pasteName(raw: string, mime: string): string {
  const clean = basename(raw || '').replace(/[<>:"/|?*\x00-\x1f]/g, '_').trim()
  // 「.」「..」会让 join 退回上级目录：与无名同样处理。
  if (clean && !/^\.+$/.test(clean) && !/^image\.\w+$/i.test(clean)) return clean
  const ext = extname(clean) || (mime.startsWith('image/') ? `.${mime.slice(6).replace('jpeg', 'jpg')}` : '')
  // 本地时间（toISOString 是 UTC，文件名里的时刻会与用户所见差时区）。
  const d = new Date()
  const p2 = (n: number): string => String(n).padStart(2, '0')
  const ts = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`
  return `粘贴-${ts}${ext}`
}

/**
 * 手机上传来的文件（remote/web/files.ts 已写到 DEVA_HOME 的上传目录）：按选择框同样的规则登记白名单，
 * 读得进消息的照常读，读不进的只交位置。只有主进程自己写下的文件会走到这里，手机给不出任意路径。
 */
export function stageUploadedFile(abs: string, size: number): PickedAttachment {
  return inspect(abs, size, true)
}

export function registerAttachmentsIpc(getWindow: () => BrowserWindow | null): void {
  void fs.rm(PASTE_DIR, { recursive: true, force: true }).catch(() => {})

  // 粘贴（截图 / 资源管理器里复制的文件）：渲染层交文件名 + 字节，超 PDF 上限的大文件渲染层不读、
  // 只交体积（data=null），由此处统一给出「过大」判定，免得几百 MB 过一遍 IPC。
  ipcMain.handle(
    'fs:paste-attachment',
    async (
      _e,
      file: { name: string; mime: string; size: number; data: Uint8Array | null }
    ): Promise<PickedAttachment> => {
      const key = file.data
        ? createHash('sha256').update(file.data).digest('hex')
        : `big:${file.name}:${file.size}`
      const hit = pasted.get(key)
      if (hit) return hit
      const name = pasteName(file.name, file.mime || '')
      // 每份内容独占一个子目录：不同内容的同名文件（如两张 image.png）互不覆盖，名字仍保持原样展示。
      const abs = join(PASTE_DIR, randomUUID(), name)
      // 读不进消息的也落盘，把临时位置交给模型；太大没读字节的没有位置可给。
      const pre = inspect(abs, file.data ? file.data.byteLength : file.size, !!file.data)
      // 先登记再落盘：同一批里的重复项（并发调用）也拿到同一条。
      pasted.set(key, pre)
      if (!file.data || !pre.supported) return pre
      try {
        await fs.mkdir(dirname(abs), { recursive: true })
        await fs.writeFile(abs, file.data)
      } catch (err) {
        pasted.delete(key)
        allowed.delete(abs)
        throw err
      }
      return pre
    }
  )

  // 拖入 / 粘贴的条目：按下标逐个回答。文件夹登记并返回位置；带真实路径的文件按选择框同样的规则判定
  // （读得进消息的照常读，读不进的只交位置）；取不到路径的（截图等）为 null，照旧走字节。
  // 文件夹同时登记为受信根：用户亲手拖进来的目录与在系统对话框里选的同等可信，未挂载时渲染层会直接
  // 挂载它，挂载后的资源管理器 / git 面板都要求目录在受信根内。
  ipcMain.handle('fs:dropped-entries', async (_e, paths: unknown): Promise<(DroppedEntry | null)[]> => {
    if (!Array.isArray(paths)) return []
    return Promise.all(
      paths.map(async (p): Promise<DroppedEntry | null> => {
        if (typeof p !== 'string' || !p) return null
        const abs = resolve(p)
        const st = await fs.stat(abs).catch(() => null)
        if (st?.isDirectory()) {
          allowedDirs.add(abs)
          trustRoot(abs)
          return { folder: { path: abs, name: basename(abs) || abs } }
        }
        if (st?.isFile()) return { file: inspect(abs, st.size) }
        return null
      })
    )
  })

  // 输入框里的图片附件：缩略图（full=false）或原图（full=true，点开看大图）。只认本次运行里用户亲手
  // 选中 / 粘贴 / 拖入的图片（白名单），渲染层仍读不了任意路径。读不到（文件已被删改）返回 null。
  ipcMain.handle('fs:attachment-image', async (_e, path: unknown, full: unknown): Promise<string | null> => {
    if (typeof path !== 'string' || !path) return null
    const abs = resolve(path)
    if (!allowed.has(abs) || classify(extname(abs)) !== 'image') return null
    try {
      const buf = await fs.readFile(abs)
      if (buf.length > MAX_IMAGE) return null
      const mime = sniffImageMime(buf) ?? IMAGE_MIME[extname(abs).toLowerCase()]
      return full === true ? `data:${mime};base64,${buf.toString('base64')}` : thumbnailDataUrl(buf, mime)
    } catch {
      return null
    }
  })

  ipcMain.handle('fs:pick-attachments', async (): Promise<PickedAttachment[]> => {
    const win = getWindow()
    const opts: OpenDialogOptions = {
      title: '选择附加文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '支持的文件',
          extensions: [
            'png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf',
            'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt',
            'txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'csv', 'log',
            'js', 'jsx', 'ts', 'tsx', 'vue', 'svelte', 'html', 'css', 'scss', 'xml',
            'py', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'cs', 'php', 'sh', 'sql'
          ]
        },
        { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
        { name: 'PDF', extensions: ['pdf'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled) return []

    const out: PickedAttachment[] = []
    for (const p of res.filePaths) {
      const abs = resolve(p)
      let size = 0
      try {
        size = (await fs.stat(abs)).size
      } catch {
        /* stat 失败：按 0 处理，读取阶段再兜底 */
      }
      out.push(inspect(abs, size))
    }
    return out
  })
}

/** 附件体积的人话写法（note / 给模型的说明里用）。 */
function formatSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 把一个「已授权」的附件读成归一化内容块。
 * - 图片 → ImagePart（base64）
 * - PDF → Anthropic（document 块）与 OpenAI Responses（input_file）可原生读取，给 DocumentPart；
 *   仅 OpenAI Chat Completions 无 PDF 通道，改把绝对路径交给模型（同读不进消息的文件，见 allowedFiles）
 * - 文本/代码 → 带前缀标记的 TextPart（注入正文）
 * 未授权 / 超限 / 读取失败 → 返回 note（不产出内容块）。
 */
export async function buildAttachmentPart(
  path: string,
  adapter: 'anthropic' | 'openai' | 'responses'
): Promise<{ part?: ContentPart; note?: string }> {
  const abs = resolve(path)
  const name = basename(abs)
  // 文件夹：只给位置，内容由模型按需用工具查看（不复制、不受体积限制）。
  if (allowedDirs.has(abs))
    return {
      part: {
        type: 'text',
        text:
          `${ATTACH_FOLDER_PREFIX}${abs}\n` +
          '（用户附上了这个文件夹的位置，内容未展开；需要时用 list_dir / glob / grep / read_file 按绝对路径查看）'
      }
    }
  // 读不进消息的文件：只给位置，模型按需用工具读（read_file 能取 Word / Excel / PowerPoint 的文字）。
  if (allowedFiles.has(abs)) {
    const st = await fs.stat(abs).catch(() => null)
    if (!st?.isFile()) return { note: `文件已不存在：${name}` }
    return {
      part: {
        type: 'text',
        text:
          `${ATTACH_PATH_PREFIX}${abs}\n` +
          `（用户附上了这个文件（${formatSize(st.size)}），内容没有直接放进消息；需要时按上面的绝对路径读取：.docx / .xlsx / .pptx 用 read_file 可读出文字，其他格式视情况用命令或技能处理）`
      }
    }
  }
  if (!allowed.has(abs)) return { note: `已忽略未授权文件：${name}` }
  const kind = classify(extname(abs).toLowerCase())
  try {
    if (kind === 'image') {
      const buf = await fs.readFile(abs)
      if (buf.length > MAX_IMAGE) return { note: `图片过大已忽略：${name}` }
      return {
        part: {
          type: 'image',
          mediaType: IMAGE_MIME[extname(abs).toLowerCase()],
          data: buf.toString('base64'),
          name
        }
      }
    }
    if (kind === 'document') {
      // 仅 OpenAI Chat Completions 无 PDF 通道；Anthropic 与 OpenAI Responses 均可原生读取。
      // 读不到的协议退一步交路径：只回一句「已跳过」模型既没内容也没路径，会顺着语境编造内容。
      if (adapter === 'openai') {
        const st = await fs.stat(abs).catch(() => null)
        if (!st?.isFile()) return { note: `文件已不存在：${name}` }
        return {
          part: {
            type: 'text',
            text:
              `${ATTACH_PATH_PREFIX}${abs}\n` +
              `（用户附上了这个 PDF（${formatSize(st.size)}）。当前模型的协议不支持原生 PDF 输入，内容没有随消息发过来，` +
              `需要时按上面的绝对路径自己读：文本层可用 pdftotext 或 pypdf 抽取；抽不出文字的是扫描件，` +
              `可用 pypdf 抽出页内图片或 pypdfium2 渲染成 PNG，再用 read_file 看图）`
          },
          note: `PDF「${name}」未原生解析，已把文件路径交给助手自行读取`
        }
      }
      const buf = await fs.readFile(abs)
      if (buf.length > MAX_PDF) return { note: `PDF 过大已忽略：${name}` }
      return {
        part: { type: 'document', mediaType: 'application/pdf', data: buf.toString('base64'), name }
      }
    }
    if (kind === 'text') {
      const buf = await fs.readFile(abs)
      if (buf.length > MAX_TEXT) return { note: `文本过大已忽略：${name}` }
      return {
        part: { type: 'text', text: `${ATTACH_TEXT_PREFIX}${name}\n\`\`\`\n${buf.toString('utf8')}\n\`\`\`` }
      }
    }
    return { note: `已忽略不支持的文件：${name}` }
  } catch {
    return { note: `读取失败已忽略：${name}` }
  }
}
