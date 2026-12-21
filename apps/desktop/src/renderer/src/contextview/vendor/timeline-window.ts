/**
 * 时间线的横向窗口化（长会话不卡的关键）。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）的 `client/components/timelineWindow.ts`。
 * **原样保留**（这段是纯数值算法，没有宿主耦合，也没必要改）。
 *
 * 设计要点（上游的取舍，照搬）：
 *   · 柱子不到 240 根就不窗口化（直接全画）；
 *   · 超过就只渲染视口 ± 36 根的窗口；
 *   · 窗口带 8 根**滞回**（hysteresis）—— 否则滚动到边界时窗口会来回抖；
 *   · 两侧用透明 pad 撑住滚动条宽度，视觉上才是一条连续的图。
 */

export const BAR_W = 14
export const BAR_GAP = 2
export const TIMELINE_WINDOW_MIN = 240
export const WINDOW_OVERSCAN_BARS = 36
export const WINDOW_HYSTERESIS_BARS = 8

export interface BarWindow {
  from: number
  to: number
}

export function initialBarWindow(n: number, overscan: number = WINDOW_OVERSCAN_BARS): BarWindow {
  return n <= TIMELINE_WINDOW_MIN ? { from: 0, to: Math.max(0, n - 1) } : { from: Math.max(0, n - 1 - 4 * overscan), to: n - 1 }
}

export function windowRangeFor(
  scrollLeft: number,
  clientWidth: number,
  n: number,
  overscan: number = WINDOW_OVERSCAN_BARS
): BarWindow {
  if (n <= TIMELINE_WINDOW_MIN) return { from: 0, to: Math.max(0, n - 1) }
  const pitch = BAR_W + BAR_GAP
  const from = Math.min(n - 1, Math.max(0, Math.floor(scrollLeft / pitch) - overscan))
  const to = Math.min(n - 1, Math.ceil((scrollLeft + clientWidth) / pitch) + overscan)
  return { from, to: Math.max(from, to) }
}

export function nextBarWindow(
  prev: BarWindow,
  desired: BarWindow,
  n: number,
  hysteresis: number = WINDOW_HYSTERESIS_BARS
): BarWindow {
  if (n <= TIMELINE_WINDOW_MIN) return { from: 0, to: Math.max(0, n - 1) }
  if (desired.from >= prev.from && desired.to <= prev.to) return prev
  return {
    from: Math.max(0, desired.from - hysteresis),
    to: Math.min(n - 1, desired.to + hysteresis)
  }
}

export function windowPads(from: number, to: number, n: number): { left: number; right: number } {
  const pitch = BAR_W + BAR_GAP
  return {
    left: from > 0 ? from * pitch - BAR_GAP : 0,
    right: to < n - 1 ? (n - 1 - to) * pitch - BAR_GAP : 0
  }
}

/**
 * 「真正看得见的柱」序号区间（2026-12-20 补）—— 与 windowRangeFor 的区别：
 *   · windowRangeFor 是**渲染窗口**：视口两侧各多 36 根（overscan），且 n ≤ 240 时直接给全量；
 *   · 本函数只算滚动容器里此刻**能看到的**那几根（scrollLeft → scrollLeft + clientWidth）。
 * 柱高上限必须用它：否则窗口里一根离群的巨柱（例：某个爆量轮 1.1M token，其余都在几万）
 * 就把其它柱全压成一条线（2026-12-20 用户截图：「显得很矮很矮」）。
 */
export function visibleBarRange(scrollLeft: number, clientWidth: number, n: number): BarWindow {
  if (n <= 0) return { from: 0, to: 0 }
  const last = n - 1
  if (clientWidth <= 0) return { from: 0, to: last }
  const pitch = BAR_W + BAR_GAP
  const from = Math.min(last, Math.max(0, Math.floor(scrollLeft / pitch)))
  const to = Math.min(last, Math.max(from, Math.ceil((scrollLeft + clientWidth) / pitch) - 1))
  return { from, to }
}
