/**
 * 上下文卡片底部的「上下文大小」切换：分隔线下居中写「256K 上下文 · 默认」，下面一条分档滑块（圆钮 + 档位圆点）。
 * 点档位或拖动圆钮即改当前模型的上下文窗口（与设置 › 模型详情页的「上下文窗口」是同一项，存 config.json 的
 * ModelDef.contextWindow），对用这个模型的所有对话生效；拖动中只预览，松手才落盘。
 * 悬停在槽上时，上方文字临时改写成指着的那一档。
 *
 * 档位：不超过模型官方窗口的常用档位，加上「默认」（自动值，选它即恢复自动，标「· 默认」）与官方窗口本身
 * （如 GPT 的 922K）；官方窗口认不出时常用档位全列。比默认小的也列：窗口小压缩就早，长对话更省 token。
 * 用户在详情页填过的值不在其中时也列出。只剩一档（如本地小窗口模型）时整块不显示。
 */
import { useRef, useState } from 'react'
import type { ModelDef, Provider } from '../mock/models'
import { useModels } from '../store/models'
import { useI18n } from '../i18n/i18n'
import { autoContextWindow, formatTokens, officialContextWindow } from '../../../shared/context'

const PRESETS = [128_000, 200_000, 256_000, 512_000, 1_000_000]

/** 可选档位（升序、去重），含默认值。 */
export function contextSizeStops(model: ModelDef): number[] {
  const auto = autoContextWindow(model.id)
  const official = officialContextWindow(model.id)
  const set = new Set([auto, ...PRESETS.filter((n) => official === undefined || n <= official)])
  if (official !== undefined) set.add(official)
  if (model.contextWindow !== undefined) set.add(model.contextWindow)
  const floor = model.maxOutput ?? 0
  return [...set].filter((n) => n > floor || n === auto).sort((a, b) => a - b)
}

export function ContextSizePicker({
  provider,
  model
}: {
  provider: Provider
  model: ModelDef
}): React.JSX.Element | null {
  const { t } = useI18n()
  const { updateModel } = useModels()
  const trackRef = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<number | null>(null)
  const [hover, setHover] = useState<number | null>(null)

  const auto = autoContextWindow(model.id)
  const stops = contextSizeStops(model)
  const saved = Math.max(0, stops.indexOf(model.contextWindow ?? auto))
  const idx = drag ?? saved
  // 上方文字：拖动中写拖到的档，悬停时写指着的档，否则写当前档（不用原生 title 提示）。
  const shown = drag ?? hover ?? saved
  if (stops.length < 2) return null

  const commit = (i: number): void => {
    const v = stops[i] === auto ? undefined : stops[i]
    if (v !== model.contextWindow) updateModel(provider.id, model.id, { contextWindow: v })
  }
  const nearest = (clientX: number): number => {
    const r = trackRef.current?.getBoundingClientRect()
    if (!r || r.width <= 0) return idx
    const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width))
    return Math.round(ratio * (stops.length - 1))
  }
  const pos = (i: number): string => `${((i / (stops.length - 1)) * 100).toFixed(2)}%`
  const label = (i: number): string =>
    stops[i] === auto
      ? t('chat.panel.sizeDefault').replace('{n}', formatTokens(stops[i]))
      : t('chat.panel.size').replace('{n}', formatTokens(stops[i]))

  return (
    <div className="cf-mp__size">
      <div className="cf-mp__size-label">{label(shown)}</div>
      <div
        className="cf-mp__slider"
        role="slider"
        tabIndex={0}
        aria-label={t('chat.panel.sizeName')}
        aria-valuemin={0}
        aria-valuemax={stops.length - 1}
        aria-valuenow={idx}
        aria-valuetext={label(idx)}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          setDrag(nearest(e.clientX))
        }}
        onPointerMove={(e) => {
          if (drag !== null) setDrag(nearest(e.clientX))
          else setHover(nearest(e.clientX))
        }}
        onPointerLeave={() => setHover(null)}
        onPointerUp={(e) => {
          if (drag === null) return
          commit(nearest(e.clientX))
          setDrag(null)
        }}
        onPointerCancel={() => setDrag(null)}
        onKeyDown={(e) => {
          const step =
            e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0
          if (!step) return
          e.preventDefault()
          const next = Math.min(stops.length - 1, Math.max(0, saved + step))
          if (next !== saved) commit(next)
        }}
      >
        <div ref={trackRef} className="cf-mp__slider-rail">
          {stops.map((n, i) => (
            <span
              key={n}
              className={`cf-mp__slider-dot${i === hover && drag === null ? ' is-hover' : ''}`}
              style={{ left: pos(i) }}
            />
          ))}
          <span className={`cf-mp__slider-knob${drag !== null ? ' is-drag' : ''}`} style={{ left: pos(idx) }} />
        </div>
      </div>
    </div>
  )
}
