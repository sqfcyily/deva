/**
 * 上下文透视按钮（会话顶部栏最右，紧挨资料网的地球图标）。
 *
 * 为什么单独搬出来：这个面板原来塞在输入框的用量胶囊里，内容越加越多（构成堆叠条、环图、时间线、
 * 时间账、上下文浏览器、压缩记录、清空按钮），点开一个胶囊要滚很久才看得全，还把最常用的
 * 「占用多少 / 缓存命中多少」压在下面。现在胶囊只留阈值与压缩记录这类操作，透视面板整体搬到顶部栏。
 *
 * 结构照 ResearchButton：头部一个图标 → 点开 backdrop + panel（role="dialog"）。
 * 面板尺寸必须比资料网那个大得多（内容约 1300 行组件），故宽度 820px、高度撑到接近视口。
 */
import { useEffect, useState } from 'react'
import { Gauge } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useChatActions, useChatState } from '../store/chat'
import { ContextComposition } from '../contextview/ContextComposition'
import { PanelBoundary } from '../contextview/PanelBoundary'
import '../contextview/contextview.css'
import '../contextview/timeline.css'
import '../contextview/timing.css'

export function ContextButton(): React.JSX.Element | null {
  const { t } = useI18n()
  const { contextUsage } = useChatState()
  const { refreshContextUsage } = useChatActions()
  const [open, setOpen] = useState(false)

  // 打开就重拉一次快照：压缩记录与构成只在回合收尾时推送，回合还在跑时缓存里那份是压缩前的旧值。
  useEffect(() => {
    if (open) refreshContextUsage()
  }, [open, refreshContextUsage])

  // 面板开着时按 Esc 关闭（与 ResearchButton / ContextMenu 的背板同一套手感）。
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  // 没有用量快照（草稿会话尚未落库 / 还没跑过一轮）时不显示，与胶囊的判断一致。
  if (!contextUsage || contextUsage.window <= 0) return null

  return (
    <div className="cf-contextbtn">
      <button
        type="button"
        className={`cf-contextbtn__btn${open ? ' is-open' : ''}`}
        title={t('cf.ctx.inspectTitle')}
        aria-label={t('cf.ctx.inspectTitle')}
        onClick={() => setOpen((v) => !v)}
      >
        <Gauge size={14} />
      </button>
      {open && (
        <>
          <div className="cf-contextbtn__backdrop" onClick={() => setOpen(false)} />
          <div className="cf-contextbtn__panel" role="dialog" aria-label={t('cf.ctx.inspectTitle')}>
            <div className="cf-contextbtn__head">
              <span>{t('cf.ctx.inspectTitle')}</span>
              <button type="button" className="cf-contextbtn__mini" onClick={() => setOpen(false)}>
                ✕
              </button>
            </div>
            {/* 错误边界：构成面板任一组件渲染失败只降级这一块，不让整个窗口白屏（同胶囊里那一层）。 */}
            <PanelBoundary name="上下文透视">
              <ContextComposition />
            </PanelBoundary>
          </div>
        </>
      )}
    </div>
  )
}
