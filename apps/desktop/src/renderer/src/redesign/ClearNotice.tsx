/**
 * 清空上下文分隔线（见 `DisplayBlock` 的 `cleared`）。
 *
 * 清空不删消息：这条线之上的一切仍留在对话里、可以往回看，只是**不再发给模型**了。
 * 外观与压缩摘要提示（`.msg__compaction-head`）同源：灰底实心胶囊、主题色图标、同一组尺寸（高 24px）。
 * 只有「最后一条清空标记」显示操作（其后若还有清空，那才是当前有效的边界）：
 * 胶囊内直出「撤销」，其余（分支对话 / 归档 / 删除）收进「⋯」浮层菜单，避免一行塞四个按钮。
 * 归档与删除都会把清空前的记录从当前对话移除（归档另存为一条已归档的新对话）；删除需二次确认。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Archive, Eraser, GitBranch, MoreHorizontal, Trash2 } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'

/**
 * 当前对话是否还能「开启新对话」：必须自上次清空之后产生了新内容（没有清空标记时则要有消息）。
 * 空对话、或清空后还没发过消息时返回 false——此时再开启没有意义（不会出现「以上 0 条」这种空边界）。
 */
export function canStartNewContext(
  messages: { role: string; blocks: { kind: string }[] }[]
): boolean {
  if (messages.length === 0) return false
  const last = messages[messages.length - 1]
  return !(last.role === 'assistant' && last.blocks.length === 1 && last.blocks[0]?.kind === 'cleared')
}

export function ClearNotice({
  count,
  showActions = false,
  disabled = false,
  onUndo,
  onBranch,
  onArchive,
  onDelete
}: {
  count: number
  showActions?: boolean
  disabled?: boolean
  onUndo?: () => void
  onBranch?: () => void
  onArchive?: () => void
  onDelete?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [menuOpen, setMenuOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const n = String(count)

  // 禁用（回合进行中）或不再显示操作时收起菜单。
  useEffect(() => {
    if (disabled || !showActions) {
      setMenuOpen(false)
      setPos(null)
    }
  }, [disabled, showActions])

  useEffect(() => {
    if (!menuOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menuOpen])

  // 菜单浮在胶囊下方居中（视口内夹取），贴近底部时翻到胶囊上方。
  useLayoutEffect(() => {
    if (!menuOpen) return
    const anchor = moreRef.current?.getBoundingClientRect()
    const menu = menuRef.current?.getBoundingClientRect()
    if (!anchor) return
    const pad = 8
    const w = menu?.width ?? 292
    const h = menu?.height ?? 180
    const left = Math.max(pad, Math.min(anchor.left + anchor.width / 2 - w / 2, window.innerWidth - w - pad))
    const below = anchor.bottom + 6
    const top = below + h > window.innerHeight - pad ? Math.max(pad, anchor.top - h - 6) : below
    setPos({ left, top })
  }, [menuOpen])

  const run = (fn?: () => void): void => {
    setMenuOpen(false)
    setPos(null)
    fn?.()
  }

  const busyTitle = disabled ? t('chat.notice.clearedBusy') : undefined

  return (
    <div className="msg__cleared">
      <div className="msg__cleared-line">
        <div
          className={`msg__cleared-pill${showActions ? '' : ' is-static is-old'}${disabled ? ' is-disabled' : ''}`}
        >
          <Eraser size={13} className="msg__cleared-icon" aria-hidden="true" />
          <span className="msg__cleared-label" title={fill(t('chat.notice.clearedTitle'), { n })}>
            {fill(t('chat.notice.cleared'), { n })}
          </span>
          {showActions && (
            <>
              <span className="msg__cleared-sep" aria-hidden="true" />
              <button
                type="button"
                className="msg__cleared-act"
                disabled={disabled}
                title={busyTitle ?? t('chat.notice.clearedUndoTitle')}
                onClick={() => onUndo?.()}
              >
                {t('chat.notice.clearedUndo')}
              </button>
              <button
                ref={moreRef}
                type="button"
                className="msg__cleared-more"
                disabled={disabled}
                aria-label={t('chat.notice.clearedMore')}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                title={busyTitle ?? t('chat.notice.clearedMore')}
                onClick={() => setMenuOpen((v) => !v)}
              >
                <MoreHorizontal size={14} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>
      {menuOpen && !disabled && (
        <>
          <div className="msg__cleared-backdrop" onClick={() => setMenuOpen(false)} />
          <div
            ref={menuRef}
            className="msg__cleared-menu"
            role="menu"
            aria-label={t('chat.notice.clearedMore')}
            style={{
              left: pos?.left ?? 0,
              top: pos?.top ?? 0,
              visibility: pos ? 'visible' : 'hidden'
            }}
          >
            <div className="msg__cleared-menu-head">{fill(t('chat.notice.clearedMenuHead'), { n })}</div>
            <button
              type="button"
              role="menuitem"
              className="msg__cleared-menu-item"
              onClick={() => run(onBranch)}
            >
              <GitBranch size={14} aria-hidden="true" />
              <span className="msg__cleared-menu-t">
                <span>{t('chat.notice.clearedBranch')}</span>
                <span className="msg__cleared-menu-d">{t('chat.notice.clearedBranchDesc')}</span>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="msg__cleared-menu-item"
              onClick={() => run(onArchive)}
            >
              <Archive size={14} aria-hidden="true" />
              <span className="msg__cleared-menu-t">
                <span>{t('chat.notice.clearedArchive')}</span>
                <span className="msg__cleared-menu-d">{t('chat.notice.clearedArchiveDesc')}</span>
              </span>
            </button>
            <div className="msg__cleared-menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="msg__cleared-menu-item is-danger"
              onClick={() => run(onDelete)}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span className="msg__cleared-menu-t">
                <span>{t('chat.notice.clearedDelete')}</span>
                <span className="msg__cleared-menu-d">
                  {fill(t('chat.notice.clearedDeleteDesc'), { n })}
                </span>
              </span>
            </button>
          </div>
        </>
      )}
    </div>
  )
}
