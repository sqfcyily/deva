/**
 * 压缩预留几何 —— 把「窗口 / 输出预留 / 压缩余量 / 触发线」换算成条尾两段斜线的位置。
 *
 * **与上游的关键差异（务必保留）**：上游 `client/reserve.ts` 是
 *   threshold = min(floor(window × 0.8), window − output − 65536)，余量写死 65536。
 *   Deva 的口径完全不同（`main/services/compaction.ts:179-196`）：
 *   byWindow = window − min(output, window/2) − min(COMPACT_BUFFER, window×0.1)
 *   triggerTokens = ratioOverride !== undefined ? min(window×ratio, byWindow) : byWindow
 *   而且 `ratio` 是用户能在面板里拖的（0.2~0.95）。
 *
 * 如果照抄上游常数，两段斜线的宽度与触发线位置会全错（而且不会报错，只是「看起来对」）。
 * 所以这里不自己算阈值，**直接用 Deva 已经算好的 `compactAt`**；只把余量与输出预留按 Deva
 * 的公式复算一遍（这两个数前端拿不到，必须在这里算）。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）。已修改：常数与口径换成 Deva 的。
 */

import type { ContextReserve } from './types'

/** 与 `main/services/compaction.ts:169` 的 COMPACT_BUFFER 保持一致。 */
const COMPACT_BUFFER = 13_000

/**
 * 由 Deva 的 window / compactAt / maxOutput 换算预留几何。
 *
 * @param window     生效上下文窗口
 * @param compactAt  Deva 算好的自动压缩触发线（面板滑块改的就是它）
 * @param maxOutput  模型最大输出（未知时按 Deva 的 OUTPUT_RESERVE_UNKNOWN = 20000 兜底）
 */
export function reserveGeometry(
  window: number | undefined,
  compactAt: number | undefined,
  maxOutput?: number
): ContextReserve | undefined {
  if (window === undefined || !Number.isFinite(window) || window <= 0) return undefined
  if (compactAt === undefined || !Number.isFinite(compactAt) || compactAt <= 0) return undefined

  // 与 compaction.ts 一致：输出预留在窗口的一半处封顶（防填错值时每轮都压）。
  const rawOutput = maxOutput !== undefined && Number.isFinite(maxOutput) && maxOutput > 0 ? maxOutput : 20_000
  const output = Math.min(rawOutput, Math.round(window / 2))
  const headroom = Math.min(COMPACT_BUFFER, Math.round(window * 0.1))
  const maskStart = window - output - headroom
  if (maskStart <= 0) return undefined
  // 触发线不会超过 maskStart（Deva 的 byWindow 本身就是 maskStart，ratio 只会让它更早）。
  const threshold = Math.max(0, Math.min(compactAt, maskStart))
  return { threshold, headroom, output }
}

