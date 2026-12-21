/**
 * 数字与比例的格式化。上游 `client/format.ts` 里本项目要用的那几条。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）。已修改：去掉时间/时长等本项目不用的函数，
 * 只留 fmt / fmtShare / cacheHitPercent（`cacheHitPercent` 的防浮点抖动写法原样保留，
 * 它用 `Math.trunc(x*100+1e-9)` 而不是 `toFixed`，避免 14.49/14.50 之争）。
 */

export function fmt(n: number | null | undefined): string {
  if (n === undefined || n === null || Number.isNaN(n)) return '—'
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  if (a >= 1e9) return sign + (a / 1e9).toFixed(1) + 'B'
  if (a >= 1e6) return sign + (a / 1e6).toFixed(1) + 'M'
  if (a >= 1000) return sign + (a / 1000).toFixed(1) + 'k'
  return sign + String(Math.round(a))
}

export function fmtShare(part: number, total: number): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return '—'
  if (part <= 0) return '0.0%'
  const pct = Math.min(1, part / total) * 100
  if (pct < 0.1) return '<0.1%'
  return `${pct.toFixed(1)}%`
}

/** 缓存命中率，两位小数；读数为 0 或分母为 0 时给 null（调用方显示「—」）。 */
export function cacheHitPercent(reads: number, billed: number): string | null {
  if (!(billed > 0)) return null
  const scaled = Math.trunc((reads / billed) * 100 * 100 + 1e-9)
  return `${Math.floor(scaled / 100)}.${String(scaled % 100).padStart(2, '0')}`
}

/** 占用率：**一位小数**、截断到 100。上游 `headline.ts` 的 `occupancyPercent` 同义。 */
export function occupancyPercent(tokens: number, window: number): number {
  if (!Number.isFinite(tokens) || !Number.isFinite(window) || window <= 0) return 0
  return Math.min(100, Math.round((tokens / window) * 1000) / 10)
}

// ── 时间显示（2026-12-17 新增；DSH 那套没有，本地补）───────────────────────────
//
// 需求：时间线 / 上下文浏览器要看得出「这些统计是什么时候的、多久之前」。
// 一律用本地时区；同一天的只写 HH:MM，跨天的写 M-D HH:MM。

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 当天 = 只写 HH:MM；不是当天 = M-D HH:MM（不带年份，跨年时仍是 M-D）。非法值 → '—'。 */
export function fmtClock(at: number, now: number = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return '—'
  const d = new Date(at)
  const n = new Date(now)
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return sameDay ? hm : `${d.getMonth() + 1}-${pad2(d.getDate())} ${hm}`
}

/** 「多久之前」的紧凑写法：刚刚 / 12 分钟前 / 3 小时前 / 2 天前。非法值 → ''。 */
export function fmtAgo(at: number, now: number = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const mins = Math.floor((now - at) / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}
