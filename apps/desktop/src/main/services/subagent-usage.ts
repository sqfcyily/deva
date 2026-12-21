import type { InsightSubagentSpend, InsightSubagentUsage } from '../../shared/insight'

/**
 * 子智能体消耗汇总（2026-12-20 加）：把某会话的子智能体索引（`subagents/<会话 id>/_index.json`
 * 解析出来的数组）汇总成洞察页会话卡下面那一行「子智能体消耗」用。
 *
 * 为什么单独一个纯函数文件：没有 electron / fs 依赖，可以直接被自测打包断言
 * （`D:\Tools\deva-tests\selftest-insight.mjs` 的 §3）。
 *
 * 口径：
 *   · `total` = 索引里的条数（该会话派出的子智能体个数，含没有用量的旧记录）；
 *   · `counted` = 带 `usage` 且 steps / input 有值的条数（2026-12-20 起新跑的才记 usage）；
 *   · input / output / cacheRead / steps 只对 counted 的那些求和；
 *   · items 按 input 降序；没有可用条目（nothing counted）时返回 undefined（界面就不显示那一行）。
 */
export function summarizeSubagentIndex(list: unknown): InsightSubagentUsage | undefined {
  if (!Array.isArray(list) || list.length === 0) return undefined
  let total = 0
  let counted = 0
  let steps = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  const items: InsightSubagentSpend[] = []
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue
    const m = raw as { id?: unknown; agent?: unknown; description?: unknown; usage?: unknown }
    total += 1
    const u = (m.usage ?? null) as { steps?: unknown; input?: unknown; output?: unknown; cacheRead?: unknown } | null
    if (u === null || typeof u !== 'object') continue
    const st = num(u.steps)
    const inp = num(u.input)
    const outp = num(u.output)
    const cr = num(u.cacheRead)
    if (st <= 0 && inp <= 0) continue
    counted += 1
    steps += st
    input += inp
    output += outp
    cacheRead += cr
    items.push({
      id: typeof m.id === 'string' ? m.id : '',
      agent: typeof m.agent === 'string' ? m.agent : '',
      description: typeof m.description === 'string' ? m.description : '',
      steps: st,
      input: inp,
      output: outp,
      cacheRead: cr
    })
  }
  if (counted === 0) return undefined
  items.sort((a, b) => b.input - a.input || b.steps - a.steps)
  return { total, counted, steps, input, output, cacheRead, items }
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}
