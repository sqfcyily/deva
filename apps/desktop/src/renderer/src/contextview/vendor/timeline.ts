/**
 * 时间线的数据模型与变换（从 `requestLog` 折成可画的柱）。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）的 `client/components/timelineModel.ts`。
 * **已修改（这是本文件最重要的部分）**：
 *   上游的 `RequestRecord` 每个请求都自带七类分项（它 fold 的是完整事件流，每一步都知道当时装了什么）。
 *   Deva **没有这个** —— `requestLog` 只记了每步的 `input` / `output` / `cacheRead` 等总数。
 *   所以这里要补一个「折」的过程，并且**如实标注哪些是推算的**：
 *
 *   · `system` / `tools`：取会话当前的 `lastPromptParts`。理由是**这两项在一个会话里基本恒定**
 *     （系统提示词只在换模型/换工作区时变，工具表只在挂载/加载技能时变）。所以对历史步沿用当前值
 *     是合理推算，而不是编一个数。
 *   · 五类消息：`messages = input − system − tools`，再按当前会话消息的比例分摊。
 *   · **除最近一条外，全部标 `estimated: true`**（界面据此画浅一档或在提示里注明「≈」）。
 *     这条标注很重要：把推算值当实测值展示，比画得难看糟得多。
 */

import { CATS, billedCats } from './categories'
import type { TokenCat } from './types'

/** 一条请求记录（= 时间线上的一根柱）。 */
export interface TimelineBar {
  /** 第几次请求（1 起，= requestLog 下标 + 1）。 */
  seq: number
  /** 该次用量的时间戳（毫秒）。 */
  at: number
  /** 第几轮（由 step===1 判定新轮开始，见 below）。 */
  turn: number
  /** 本轮内第几步。 */
  step: number
  /** 本步耗时（毫秒），可缺。 */
  stepMs?: number
  /** 解码速度（token/秒），可缺。 */
  tps?: number
  /** 首字延迟（毫秒），可缺。 */
  ttft?: number
  /** 输出 token。 */
  output: number
  /** 缓存命中。 */
  cacheRead: number
  /** 该步的七类分项（合计 = input）。 */
  parts: Record<TokenCat, number>
  /** 提示词总量（= parts 各项之和，用于堆叠高度）。 */
  total: number
  /** true = 这一条的七类是推算的（除最近一条外都是）。 */
  estimated: boolean
  /**
   * true = 这一步与上一步之间发生过压缩（2026-12-17 新增）。
   * 压缩会把上下文一下砍掉几十万 token，图上就是一根断崖；不标出来用户会以为「净变化 −366.3k」是算错了
   * （用户截图问的正是这个）。
   */
  compacted?: boolean
}

/** 与上游 `RequestLogItem` 同形的输入（只用渲染层关心的字段）。 */
export interface RequestLogLike {
  at: number
  step: number
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  tps?: number
  ttft?: number
  stepMs?: number
  ratio?: number
  estimated?: boolean
}

/**
 * 把 `requestLog` 折成 `TimelineBar[]`。
 *
 * @param log        会话的 requestLog（最旧在前）
 * @param real       会话当前的 `parts`（三项已缩放的 token）
 * @param folded     `foldMessages(messages)` 的结果（五类消息的当前比例）
 */
export function barsOf(
  log: RequestLogLike[],
  real: { system: number; tools: number; messages: number } | undefined,
  folded: Record<TokenCat, number>,
  /**
   * 压缩记录（2026-12-17 新增）。给了就在「跨过压缩时刻」的那根柱上标 compacted，
   * 让断崖有解释（「压缩 476.7k → 181.4k」）。
   */
  compactions?: readonly { at: number }[]
): TimelineBar[] {
  if (log.length === 0) return []

  // 五类消息的当前比例（用于把「消息」那一坨按比例摊开）。推理真的进了上下文时（2026-12-18）也算它一类。
  const cats = billedCats(folded)
  let foldedTotal = 0
  for (const c of cats) foldedTotal += Math.max(0, folded[c] ?? 0)
  const share: Record<string, number> = {}
  for (const c of cats) {
    share[c] = foldedTotal > 0 ? Math.max(0, folded[c] ?? 0) / foldedTotal : c === 'user' ? 1 : 0
  }

  const out: TimelineBar[] = []
  let turn = 1
  const compActs = (compactions ?? []).map((c) => c.at).sort((a, b) => a - b)
  for (let i = 0; i < log.length; i++) {
    const e = log[i]
    const prevAt = i > 0 ? log[i - 1].at : -Infinity
    // 轮号：步号回到 1 即新的一轮（requestLog 只记了步号，没记轮号，这是唯一可靠的推导）。
    if (i > 0 && e.step <= 1) turn += 1
    const isLast = i === log.length - 1

    const input = Math.max(0, e.input)
    // 系统提示词与工具定义：沿用当前值，但不超过总量（防旧会话的读数比现在还大时出现负数）。
    // 取整是必要的：`real` 正常是主进程 `Math.round` 过的整数，但调用方若传了未取整的
    // `lastPromptParts`，下面「七项之和 == input」的守恒就会因浮点零头差 1e-11 —— 界面不显示，
    // 却会让 `partsSum === total` 这类断言失败（实测踩到）。
    const sys = real ? Math.min(Math.round(real.system), input) : 0
    const tools = real ? Math.min(Math.round(real.tools), Math.max(0, input - sys)) : 0
    const messages = Math.max(0, input - sys - tools)

    const parts: Record<TokenCat, number> = {
      system: sys,
      tools,
      user: 0,
      inject: 0,
      skill: 0,
      assistant: 0,
      tool: 0,
      reasoning: 0
    }
    let assigned = 0
    for (const c of cats) {
      const v = Math.round(messages * (share[c] ?? 0))
      parts[c] = v
      assigned += v
    }
    // 零头补给最大的一类，保证七项之和 == input（图上柱高与读数才对得上）。
    let largest: TokenCat = 'user'
    for (const c of cats) if ((parts[c] ?? 0) > (parts[largest] ?? 0)) largest = c
    parts[largest] = Math.max(0, (parts[largest] ?? 0) + (messages - assigned))

    out.push({
      seq: i + 1,
      at: e.at,
      turn,
      step: e.step,
      ...(e.stepMs !== undefined ? { stepMs: e.stepMs } : {}),
      ...(e.tps !== undefined ? { tps: e.tps } : {}),
      ...(e.ttft !== undefined ? { ttft: e.ttft } : {}),
      output: Math.max(0, e.output),
      cacheRead: Math.max(0, e.cacheRead ?? 0),
      parts,
      total: input,
      // **只有最近一条是「当前真实构成」**；更早的七类是按当前比例摊的，必须标出来。
      estimated: !isLast,
      ...(compActs.some((at) => at > prevAt && at <= e.at) ? { compacted: true } : {})
    })
  }
  return out
}

/** 按轮合并（同一个 turn 的多步合成一根，记 stepCount 与累计耗时）。 */
export function aggregateByTurn(bars: TimelineBar[]): (TimelineBar & { stepCount: number })[] {
  const out: (TimelineBar & { stepCount: number })[] = []
  let count = 0
  let ms = 0
  // 输出也按轮求和（2026-12-17 修）：原来 `...b` 让「输出」只留该轮最后一步的值 ——
  // 实测第 3 轮 75 步的输出之和是 96.5k，tip 里却显示 143（只是末步）。
  let output = 0
  let compacted = false
  for (const b of bars) {
    const last = out.length > 0 ? out[out.length - 1] : null
    if (last !== null && last.turn === b.turn) {
      count += 1
      compacted = compacted || b.compacted === true
      // 耗时按轮画时必须是**各步之和**（照 DSH 的 durationTip：轮次粒度下为一轮各步耗时之和）；
      // 直接沿用最后一步的 stepMs 会把 5 步的一轮画成 1 步的时间。
      ms += b.stepMs ?? 0
      output += b.output ?? 0
      out[out.length - 1] = {
        ...b,
        stepCount: count,
        output,
        ...(ms > 0 ? { stepMs: ms } : {}),
        ...(compacted ? { compacted: true } : {})
      }
    } else {
      count = 1
      ms = b.stepMs ?? 0
      output = b.output ?? 0
      compacted = b.compacted === true
      out.push({ ...b, stepCount: 1, output, ...(compacted ? { compacted: true } : {}) })
    }
  }
  // 合并后每类的值取该轮**最后一次**的快照（上下文构成是累积量，取末态即该轮结束时的状态）。
  return out
}

/** Delta 模式：把「累计构成」换成「与上一根相比各类的增减」。 */
export function deltaOf(bars: TimelineBar[]): (TimelineBar & { net: number })[] {
  return bars.map((b, i) => {
    const prev = i > 0 ? bars[i - 1] : null
    let churn = 0
    let net = 0
    const parts: Record<TokenCat, number> = { ...b.parts }
    for (const c of CATS) {
      const d = prev !== null ? (b.parts[c.key] ?? 0) - (prev.parts[c.key] ?? 0) : 0
      parts[c.key] = d
      churn += Math.abs(d)
      net += d
    }
    return { ...b, parts, total: churn, net }
  })
}

/** 柱高上限（Total 模式取最大 total，Delta 模式取最大正增量）。 */
export function maximaOf(bars: TimelineBar[], delta: boolean): number {
  let max = 1
  if (delta) {
    let maxUp = 0
    for (const b of bars) {
      let up = 0
      for (const c of CATS) {
        const d = b.parts[c.key] ?? 0
        if (d > 0) up += d
      }
      if (up > maxUp) maxUp = up
    }
    return Math.max(1, maxUp)
  }
  for (const b of bars) if (b.total > max) max = b.total
  return max
}

/** 各轮在时间线上的起止下标（画轮次分隔底纹用）。 */
export function turnSpans(bars: TimelineBar[]): { turn: number; from: number; to: number }[] {
  const out: { turn: number; from: number; to: number }[] = []
  for (let i = 0; i < bars.length; i++) {
    const t = bars[i].turn
    const last = out.length > 0 ? out[out.length - 1] : null
    if (last !== null && last.turn === t) last.to = i
    else out.push({ turn: t, from: i, to: i })
  }
  return out
}

// ── 右侧指标曲线（2026-12-15 照 DSH 的 timelineMetric 补）──────────────────

/**
 * 右 Y 轴能画哪条曲线。上游有 duration / tps / cache 三条，这里同样三条：
 *   · duration —— 每步耗时（`stepMs`；轮次粒度下是该轮各步之和，见 aggregateByTurn）
 *   · tps      —— 解码速度（token/秒）
 *   · cache    —— 缓存命中率（cacheRead / input，百分比）
 * 「无」= 不画曲线（DSH 的下拉里也有一项「无」）。
 */
export type TimelineMetric = 'duration' | 'tps' | 'cache' | 'none'

export interface MetricPoint {
  /** 第几根柱（下标）。 */
  index: number
  value: number
}

/** 某根柱在指定指标上的读数；该根没有这个读数时给 null（曲线上断开，不连线也不假装是 0）。 */
export function metricValueOf(bar: TimelineBar, metric: TimelineMetric): number | null {
  if (metric === 'none') return null
  if (metric === 'duration') return bar.stepMs !== undefined && bar.stepMs > 0 ? bar.stepMs : null
  if (metric === 'tps') return bar.tps !== undefined && bar.tps > 0 ? bar.tps : null
  // 缓存命中率：分母是这一步的输入总量（与胶囊 / 浏览器同口径）。
  if (bar.total <= 0) return null
  return (bar.cacheRead / bar.total) * 100
}

/** 一组柱在某指标上的最大值（决定右轴上限）；一个读数都没有时给 null。 */
export function metricMaxOf(bars: readonly TimelineBar[], metric: TimelineMetric): number | null {
  if (metric === 'none') return null
  if (metric === 'cache') return 100
  let max: number | null = null
  for (const b of bars) {
    const v = metricValueOf(b, metric)
    if (v === null) continue
    if (max === null || v > max) max = v
  }
  return max
}

/**
 * 把一连串读数折成 SVG polyline 的若干「连续段」（遇 null 断开）+ 单点。
 *
 * 与上游 `metricGeometry` 同一条做法：断点处 flush 一段，长度 1 的段退化成圆点
 * （否则孤立的读数在折线图里根本看不见）。
 *
 * @param pitch  每根柱的间距（柱宽 + 间隙，px）
 * @param barW   柱宽（取柱中心用）
 * @param height 图高
 * @param max    右轴上限
 */
export function metricSegments(
  bars: readonly TimelineBar[],
  metric: TimelineMetric,
  pitch: number,
  barW: number,
  height: number,
  max: number | null,
  from: number,
  to: number
): { runs: string[]; dots: [number, number][] } {
  const runs: string[] = []
  const dots: [number, number][] = []
  if (metric === 'none' || max === null || max <= 0) return { runs, dots }
  const scale = height / max
  let run: [number, number][] = []
  const flush = (): void => {
    if (run.length >= 2) runs.push(run.map((p) => `${p[0]},${p[1]}`).join(' '))
    else if (run.length === 1) dots.push(run[0])
    run = []
  }
  for (let i = from; i <= to; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    const v = metricValueOf(bar, metric)
    if (v === null) {
      flush()
      continue
    }
    run.push([i * pitch + barW / 2, Math.round((height - Math.min(height, v * scale)) * 100) / 100])
  }
  flush()
  return { runs, dots }
}

/** 指标的显示名与单位（图例 / 右轴标题用）。 */
export const METRIC_LABEL: Record<TimelineMetric, string> = {
  duration: '耗时',
  tps: '速度',
  cache: '缓存命中',
  none: '不画'
}
