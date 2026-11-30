/**
 * 输入框工具条上的上下文圆环（在模型贴片前面）：本对话占当前模型上下文窗口的比例。
 *
 * 平时只是一个不带数字的灰色圆环，悬停提示写「上下文容量 128K/256K (50.0%)」；点开是一张小卡片：
 * 大号百分比 + 「已使用 x/窗口」，下面是按分项着色的分段进度条（系统提示词、工具、子智能体、消息……，主进程估算，
 * 见 context-breakdown.ts），再下面是色点图例，各项写占窗口的比例；还没有分项时退回单色灰条。竖线标出自动压缩的位置。
 * 接近压缩也不变色、不提醒：压缩是自动的，不需要用户处理。
 * 卡片优先以圆环为中心弹出；超出窗口时往里挪，左右各留 8px。
 * 没有读数（新对话、模型已删）时由 ModelPanel 整个不渲染。
 */
import { useLayoutEffect, useRef, useState } from 'react'
import type { ContextBreakdown, ContextUsage } from '../../../preload'
import { formatTokens } from '../../../shared/context'
import { useI18n } from '../i18n/i18n'
import { approxTokens, usagePercent, usageRatio } from './context-usage'

type T = (key: string) => string

/** 「199K/1M (19.9%)」：已用照实写（可能超过窗口），百分比最多 100%，估算值前面加「约」。 */
function usageText(t: T, u: ContextUsage): string {
  const text = t('chat.panel.usage')
    .replace('{used}', approxTokens(u.used ?? 0))
    .replace('{window}', formatTokens(u.window))
    .replace('{pct}', usagePercent(u))
  return u.estimated ? t('chat.panel.approx').replace('{n}', text) : text
}

export function ContextRing({
  usage,
  open,
  onToggle,
  children
}: {
  usage: ContextUsage
  open: boolean
  onToggle: () => void
  /** 卡片底部的附加内容（上下文大小切换，见 ContextSizePicker.tsx）。 */
  children?: React.ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  const text = usageText(t, usage)
  const title = `${t('chat.panel.context')} ${text}`
  const tick = usage.trigger != null && usage.window > 0 ? Math.min(1, usage.trigger / usage.window) : null
  const cardRef = useRef<HTMLDivElement>(null)
  const [shift, setShift] = useState(0)

  // 打开时按居中位置量一次，超出窗口就往里挪；收起时归零，下次打开仍从居中量起。
  useLayoutEffect(() => {
    if (!open) {
      setShift(0)
      return
    }
    const el = cardRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const edge = 8
    const over = r.right - (window.innerWidth - edge)
    const under = edge - r.left
    setShift(over > 0 ? -over : under > 0 ? under : 0)
  }, [open])
  return (
    <div className="model-pick">
      <button
        className={`chip cf-mp__ringbtn${open ? ' is-open' : ''}`}
        type="button"
        title={open ? undefined : title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Ring ratio={usageRatio(usage)} />
      </button>
      {open && (
        <div
          ref={cardRef}
          className="cf-mp__card"
          role="dialog"
          aria-label={t('chat.panel.context')}
          style={{ transform: `translateX(calc(-50% + ${shift}px))` }}
        >
          <div className="cf-mp__title">{t('chat.panel.context')}</div>
          <div className="cf-mp__head">
            <span className="cf-mp__pct">{usagePercent(usage)}</span>
            <span className="cf-mp__used">{usedText(t, usage)}</span>
          </div>
          <div className="cf-mp__bar">
            {usage.breakdown ? (
              <Segments parts={usage.breakdown} window={usage.window} />
            ) : (
              <div className="cf-mp__fill" style={{ width: `${(usageRatio(usage) * 100).toFixed(1)}%` }} />
            )}
            {tick != null && (
              <span
                className="cf-mp__tick"
                title={t('chat.panel.autoCompact')}
                style={{ left: `${(tick * 100).toFixed(1)}%` }}
              />
            )}
          </div>
          {usage.breakdown && <Legend t={t} parts={usage.breakdown} window={usage.window} />}
          {children}
        </div>
      )}
    </div>
  )
}

/** 「已使用 109K/128K」，估算值前面加「约」。 */
function usedText(t: T, u: ContextUsage): string {
  const text = t('chat.panel.usedOf')
    .replace('{used}', approxTokens(u.used ?? 0))
    .replace('{window}', formatTokens(u.window))
  return u.estimated ? t('chat.panel.approx').replace('{n}', text) : text
}

/** 分项顺序即进度条上从左到右的顺序；颜色见 model-panel.css 的 --ctx-*。 */
const PART_KEYS: (keyof ContextBreakdown)[] = ['system', 'tools', 'mcpTools', 'listings', 'subagents', 'messages']

/** 分段进度条：每项一段，宽度 = 占窗口的比例（总和超窗时整体按满格截断）。 */
function Segments({ parts, window }: { parts: ContextBreakdown; window: number }): React.JSX.Element {
  let left = 100
  return (
    <div className="cf-mp__segs">
      {PART_KEYS.map((k) => {
        if (parts[k] <= 0 || window <= 0 || left <= 0) return null
        const w = Math.min(left, (parts[k] / window) * 100)
        left -= w
        return <span key={k} className={`cf-mp__seg cf-mp__seg--${k}`} style={{ width: `${w.toFixed(2)}%` }} />
      })}
    </div>
  )
}

/** 图例：色点 + 名称 + 占窗口的比例（悬停看 token 数），为 0 的项不列。 */
function Legend({ t, parts, window }: { t: T; parts: ContextBreakdown; window: number }): React.JSX.Element {
  return (
    <div className="cf-mp__parts">
      {PART_KEYS.filter((k) => parts[k] > 0).map((k) => (
        <div key={k} className="cf-mp__part" title={`${approxTokens(parts[k])} tokens · ${t('chat.panel.partsNote')}`}>
          <span className={`cf-mp__dot cf-mp__seg--${k}`} />
          <span className="cf-mp__part-name">{t(`chat.panel.parts.${k}`)}</span>
          <span className="cf-mp__part-pct">{window > 0 ? pctOf(parts[k], window) : approxTokens(parts[k])}</span>
        </div>
      ))}
    </div>
  )
}

/** 占窗口的百分比（一位小数，不足 0.1% 写 <0.1%）。 */
function pctOf(n: number, window: number): string {
  const p = (n / window) * 100
  return p < 0.1 ? '<0.1%' : `${Number(p.toFixed(1))}%`
}

/** 灰色占用圆环：底圈 + 弧（从 12 点顺时针）。 */
function Ring({ ratio }: { ratio: number }): React.JSX.Element {
  const r = 6
  const c = 2 * Math.PI * r
  const len = ratio * c
  return (
    <svg className="cf-mp__ring" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle className="cf-mp__ring-track" cx="8" cy="8" r={r} fill="none" strokeWidth="2" />
      {len > 0.01 && (
        <circle
          className="cf-mp__ring-arc"
          cx="8"
          cy="8"
          r={r}
          fill="none"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${len.toFixed(2)} ${c.toFixed(2)}`}
          transform="rotate(-90 8 8)"
        />
      )}
    </svg>
  )
}
