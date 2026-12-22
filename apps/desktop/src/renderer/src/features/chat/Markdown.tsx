import { memo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown, { type Components, type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { Copy, Check, FolderOpen } from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { useChatState } from '../../store/chat'
import { ContextMenu } from '../../redesign/ContextMenu'
import {
  classifyMarkdownHref,
  decodeFileLinkHref,
  encodeFileLinkHref,
  formatPathForPlatform
} from '../../../../shared/file-link'

/**
 * 助手消息的 Markdown 渲染（GFM + 代码高亮），对齐 DeepSeek/Codex 观感。
 *
 * 安全基线（正文＝LLM 输出，属不可信内容）：
 * - react-markdown 把 AST 直接渲染成 React 元素、**不启用 rehype-raw**，故 Markdown 里的裸
 *   `<script>`/`<img onerror>` 一律当文本转义，天然免疫注入；不使用 dangerouslySetInnerHTML。
 * - 链接 href 由 react-markdown 默认 urlTransform 净化（挡 javascript:/data: 等协议）；这里再
 *   统一加 target=_blank，点击经主进程 setWindowOpenHandler → shell.openExternal 走系统浏览器。
 * - 高亮走 rehype-highlight（纯 JS highlight.js，class 主题），无 WASM、无内联脚本，契合当前 CSP。
 *
 * 性能：本组件按 text memo 化；配合 MessageRow 的 React.memo，流式期间只有「正在生长的那条
 * 消息里正在生长的那个文本块」会重解析，历史消息/同消息内其它块都跳过。
 */

/** 行内代码 vs 围栏代码块的判定：有 language- 类名，或内容含换行（围栏块必含换行；行内代码不含）。 */
function isBlockCode(className: string, children: ReactNode): boolean {
  if (/language-[\w-]+/.test(className)) return true
  return typeof children === 'string' && children.includes('\n')
}

/** 代码块表头的「复制」按钮：复制成功后 1.5 秒内显示「已复制」。时间轴上展开的命令框同用。 */
export function CopyButton({ getText }: { getText: () => string }): React.JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)

  const copy = (): void => {
    const txt = getText()
    if (!txt) return
    void navigator.clipboard
      .writeText(txt)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch(() => {})
  }

  return (
    <button type="button" className="md-code__copy" onClick={copy}>
      {copied ? <Check size={12} /> : <Copy size={12} />}
      {copied ? t('chat.md.copied') : t('chat.md.copy')}
    </button>
  )
}

/** DeepSeek 式代码块：顶部「语言名 + 复制」条 + 高亮正文（横向可滚）。 */
function CodeBlock({
  lang,
  codeClassName,
  children
}: {
  lang?: string
  codeClassName: string
  children: ReactNode
}): React.JSX.Element {
  const codeRef = useRef<HTMLElement>(null)

  return (
    <div className="md-code">
      <div className="md-code__head">
        <span className="md-code__lang">{lang || 'text'}</span>
        <CopyButton getText={() => codeRef.current?.textContent ?? ''} />
      </div>
      <pre className="md-code__body">
        <code ref={codeRef} className={codeClassName}>
          {children}
        </code>
      </pre>
    </div>
  )
}

/** 文件地址超链接：左键在系统文件资源管理器中打开/定位，右键弹出专属菜单（复制文件路径、在文件夹显示）。 */
function FileLink({ path, children }: { path: string; children: ReactNode }): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { currentSessionId } = useChatState()
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const displayPath = formatPathForPlatform(path, window.deva?.platform ?? '')

  const openInExplorer = (mode: 'open' | 'reveal'): void => {
    void window.deva?.fs
      ?.openLinkPath(path, { sessionId: currentSessionId, mode })
      .catch(() => ({ ok: false, notFound: false }))
      .then((r) => {
        if (r && !r.ok) {
          toast.show({
            variant: 'error',
            message: t(r.notFound ? 'chat.md.fileNotFound' : 'chat.md.openFailed')
          })
        }
      })
  }

  const copyFilePath = (): void => {
    void (async () => {
      const resolved =
        (await window.deva?.fs?.resolveLinkPath(path, currentSessionId).catch(() => null)) ??
        displayPath
      await window.deva?.clipboard
        ?.writeText(resolved)
        .catch(() => navigator.clipboard?.writeText(resolved))
    })()
  }

  const onClick = (e: React.MouseEvent<HTMLAnchorElement>): void => {
    e.preventDefault()
    openInExplorer('open')
  }

  const onAuxClick = (e: React.MouseEvent<HTMLAnchorElement>): void => {
    if (e.button === 1) {
      e.preventDefault()
      openInExplorer('open')
    }
  }

  const onContextMenu = (e: React.MouseEvent<HTMLAnchorElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY })
  }

  return (
    <>
      <a
        href="#"
        className="md-file-link"
        title={displayPath}
        onClick={onClick}
        onAuxClick={onAuxClick}
        onContextMenu={onContextMenu}
      >
        {children}
      </a>
      {menu &&
        createPortal(
          <ContextMenu
            x={menu.x}
            y={menu.y}
            onClose={() => setMenu(null)}
            items={[
              {
                label: t('chat.md.copyFilePath'),
                icon: <Copy size={14} />,
                onClick: copyFilePath
              },
              {
                label: t('chat.md.showInFolder'),
                icon: <FolderOpen size={14} />,
                onClick: () => openInExplorer('reveal')
              }
            ]}
          />,
          document.body
        )}
    </>
  )
}

/**
 * 链接 URL 净化与分流：
 *  - 正常外链（http/https/mailto 等）原样放行 → 走系统浏览器；
 *  - 本地文件路径（file://、Windows 盘符、UNC、~/、绝对或相对路径）编为内部标记，交给 FileLink 走资源管理器；
 *  - 危险或未知协议（javascript:/data: 等）一律清空。
 */
function transformUrl(url: string): string {
  const classified = classifyMarkdownHref(url)
  if (classified.kind === 'external') return classified.url
  if (classified.kind === 'hash') return classified.href
  if (classified.kind === 'file') return encodeFileLinkHref(classified.path)
  return ''
}

interface MdastNode {
  type: string
  value?: string
  url?: string
  children?: MdastNode[]
}

const SKIP_AUTOLINK_TYPES = new Set([
  'code',
  'inlineCode',
  'link',
  'linkReference',
  'definition',
  'html'
])
const BARE_FILE_URL_RE = /file:\/\/[^\s<>()[\]"'`]+/gi
const TRAILING_PUNCT_RE = /[.,;:!?。，、；：！？）)】》」』]+$/

/** remark 插件：把正文里的裸 `file://...` 转成链接节点（与 remark-gfm 对 http(s):// 的行为一致）。 */
function remarkFileLinks() {
  const visit = (node: MdastNode): void => {
    if (!node.children || SKIP_AUTOLINK_TYPES.has(node.type)) return
    const next: MdastNode[] = []
    let changed = false
    for (const child of node.children) {
      if (child.type === 'text' && typeof child.value === 'string' && /file:\/\//i.test(child.value)) {
        const text = child.value
        let last = 0
        BARE_FILE_URL_RE.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = BARE_FILE_URL_RE.exec(text)) !== null) {
          const raw = m[0]
          const url = raw.replace(TRAILING_PUNCT_RE, '')
          if (!url || url.length <= 'file://'.length) continue
          if (m.index > last) next.push({ type: 'text', value: text.slice(last, m.index) })
          next.push({ type: 'link', url, children: [{ type: 'text', value: url }] })
          last = m.index + url.length
          changed = true
        }
        if (last < text.length) next.push({ type: 'text', value: text.slice(last) })
      } else {
        visit(child)
        next.push(child)
      }
    }
    if (changed) node.children = next
  }
  return (tree: MdastNode): void => {
    visit(tree)
  }
}

/** 组件覆写表（模块级常量，稳定引用）。 */
const components: Components = {
  // 文件地址链接走文件资源管理器 + 定制右键菜单；普通外链新窗口 → 主进程 windowOpenHandler 走系统浏览器。
  a({ href, children }) {
    const filePath = decodeFileLinkHref(href)
    if (filePath !== null) {
      return <FileLink path={filePath}>{children}</FileLink>
    }
    if (!href) {
      return <span>{children}</span>
    }
    if (href.startsWith('#')) {
      return <a href={href}>{children}</a>
    }
    return (
      <a href={href} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    )
  },
  // pre 只用于围栏代码块；这里解包，让 CodeBlock 自带的 pre 不被套两层。
  pre({ children }) {
    return <>{children}</>
  },
  code({ className, children }) {
    const cls = className ?? ''
    const match = /language-([\w-]+)/.exec(cls)
    if (!isBlockCode(cls, children)) {
      return <code className="md-inline">{children}</code>
    }
    return (
      <CodeBlock lang={match?.[1]} codeClassName={cls}>
        {children}
      </CodeBlock>
    )
  }
}

const remarkPlugins: Options['remarkPlugins'] = [remarkGfm, remarkFileLinks]
const rehypePlugins: Options['rehypePlugins'] = [[rehypeHighlight, { ignoreMissing: true }]]

/** 渲染一段 Markdown。muted：思考块用弱化配色。 */
export const Markdown = memo(function Markdown({
  text,
  muted
}: {
  text: string
  muted?: boolean
}): React.JSX.Element {
  return (
    <div className={muted ? 'md md--muted' : 'md'}>
      <ReactMarkdown
        urlTransform={transformUrl}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})
