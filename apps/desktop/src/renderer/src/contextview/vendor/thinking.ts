/**
 * 「思考随步骤的增添」数据层（2026-12-17 新增）。
 *
 * 与时间线（vendor/timeline.ts）同格式：一次模型请求 = 一根柱，题目是「这一步的思考 token 有多少」。
 *
 * ⚠ 与时间线的口径差异（必须记住，否则两个图的数字对不上会被当成 bug）：
 *   · 时间线的柱高 = **输入**（提示词总量，含缓存）；
 *   · 本图的柱高 = **输出侧**的思考 token（`p.thinking` 的字符估算）—— 它不进任何请求的输入
 *     （适配器只发 text，不回灌 thinking，见 categories.ts 的 MESSAGE_CATS 注释）。
 *   · 所以本图**不参与**「上下文占比」，也不与时间线的堆叠柱相加。
 *
 * 数据来源：主进程 `chat:context-reasoning-steps`（thinking 在 `p.thinking` 上，渲染层 messages 看不到）。
 */

export interface ThinkingStep {
  /** 第几轮（按真实用户轮，1 起）。 */
  turn: number
  /** 轮内第几步（1 起）。 */
  step: number
  /** 这一步的思考 token（字符估算）。 */
  tokens: number
  /** 这一步请求的时刻（毫秒）；对齐到 requestLog 才有。 */
  at?: number
  /** 这一步的输出 token（requestLog 的 output）；对齐不到就没有。 */
  output?: number
}

/**
 * 「屏蔽没有输出思考内容的步骤」（2026-12-18）：hideEmpty=true 时只留有思考的步（tokens > 0）。
 * 放在这一层是为了能单测（组件里的过滤没法跑纯函数断言）。
 */
export function filterThinkingSteps(steps: ThinkingStep[], hideEmpty: boolean): ThinkingStep[] {
  return hideEmpty ? steps.filter((s) => s.tokens > 0) : steps
}

/** 按轮聚合：同一轮的各步合成一根（思考 = 各步之和）。 */
export function aggregateThinkingByTurn(steps: ThinkingStep[]): (ThinkingStep & { stepCount: number })[] {
  const out: (ThinkingStep & { stepCount: number })[] = []
  for (const s of steps) {
    const last = out.length > 0 ? out[out.length - 1] : null
    if (last !== null && last.turn === s.turn) {
      last.stepCount += 1
      last.tokens += s.tokens
      last.step = s.step
      if (s.at !== undefined) last.at = s.at
      if (s.output !== undefined) last.output = (last.output ?? 0) + s.output
    } else {
      out.push({ ...s, stepCount: 1 })
    }
  }
  return out
}

/** 柱高上限（取最大的一根；至少 1 防除零）。 */
export function maxThinking(bars: readonly { tokens: number }[]): number {
  let m = 1
  for (const b of bars) if (b.tokens > m) m = b.tokens
  return m
}

/** 累计思考曲线：第 i 根 = 从第 0 根累计到第 i 根之和。 */
export function cumulativeThinking(bars: readonly { tokens: number }[]): number[] {
  const out: number[] = []
  let s = 0
  for (const b of bars) {
    s += b.tokens
    out.push(s)
  }
  return out
}
