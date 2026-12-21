/**
 * 「当前真正看得见的柱」序号区间（2026-12-20）：给时间线 / 思考图算柱高上限用。
 *
 * 为什么要它：两张图原本拿 `win`（**渲染窗口**，含两侧各 36 根 overscan，且 n ≤ 240 时是全部柱）
 * 的最大值当柱高上限。148 根柱全在窗口里时，一根 1.1M 的离群柱会把其余几十根的柱子压到 1/50 高
 * （用户截图「显得很矮很矮」）。这里改按滚动容器的 scrollLeft + clientWidth 算真实视口。
 *
 * 滚动时用 requestAnimationFrame 合并（一次滚动只重算一帧），ResizeObserver 管宽度变化。
 */
import { useEffect, useState, type RefObject } from 'react'
import { visibleBarRange, type BarWindow } from './vendor/timeline-window'

export function useVisibleBarRange(ref: RefObject<HTMLDivElement | null>, n: number): BarWindow | null {
  const [range, setRange] = useState<BarWindow | null>(null)

  useEffect(() => {
    const el = ref.current
    if (el === null || n <= 0) {
      setRange(null)
      return
    }
    let raf = 0
    const update = (): void => {
      raf = 0
      const next = visibleBarRange(el.scrollLeft, el.clientWidth, n)
      setRange((prev) => (prev !== null && prev.from === next.from && prev.to === next.to ? prev : next))
    }
    const onScroll = (): void => {
      if (raf === 0) raf = requestAnimationFrame(update)
    }
    update()
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(onScroll)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
      if (raf !== 0) cancelAnimationFrame(raf)
    }
  }, [ref, n])

  return range
}
