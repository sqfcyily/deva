/**
 * 跨会话洞察页的聚合工具（渲染层）。
 *
 * 主进程只交出「每个会话按日分桶」的原样数据（shared/insight.ts 的 InsightSession.days）；
 * 「今天 / 7 天 / 30 天」的加总、8 周热力图的格子、会话排序都在这里算——切换范围 / 排序 / 搜索
 * 全是纯前端计算，不再走 IPC。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `host/overviewAggregate.ts`，
 * 已修改：只保留本页要的「按日桶求和 / 日汇总 / 热力图档位 / 会话排序」，去掉成本、
 * timeline、覆盖度与分页；过滤口径改成按日键集合（range 只支持 today/7d/30d）。
 */

import {
  dayKeyOf,
  dayKeysOfRange,
  shiftDayKey,
  sundayOfWeek,
  type InsightDayBucket,
  type InsightRange,
  type InsightSession
} from '../../../shared/insight'
import { cacheHitPercent } from '../contextview/vendor/format'

export function emptyBucket(): InsightDayBucket {
  return { tokens: 0, input: 0, output: 0, cacheRead: 0, requests: 0, turns: 0, toolCalls: 0, toolsMs: 0, turnMs: 0 }
}

function addInto(out: InsightDayBucket, b: InsightDayBucket): void {
  out.tokens += b.tokens
  out.input += b.input
  out.output += b.output
  out.cacheRead += b.cacheRead
  out.requests += b.requests
  out.turns += b.turns
  out.toolCalls += b.toolCalls
  out.toolsMs += b.toolsMs
  out.turnMs += b.turnMs
}

/** 范围覆盖的日键集合（today 不合法时给空集合，此时所有会话都不在范围内）。 */
export function dayKeySetOf(range: InsightRange, today: string): Set<string> {
  return new Set(dayKeysOfRange(range, today))
}

/** 一个会话在给定日键范围内的用量小计。 */
export function bucketOf(session: InsightSession, keys: Set<string>): InsightDayBucket {
  const out = emptyBucket()
  for (const k of keys) {
    const b = session.days[k]
    if (b !== undefined) addInto(out, b)
  }
  return out
}

/** 该会话在范围内有没有活动：有一次请求 / 一个回合，或它最后活跃的那天就落在范围内。 */
export function inRange(session: InsightSession, keys: Set<string>): boolean {
  if (keys.size === 0) return false
  const updatedDay = dayKeyOf(session.updatedAt)
  if (updatedDay !== null && keys.has(updatedDay)) return true
  for (const k of keys) {
    const b = session.days[k]
    if (b !== undefined && (b.requests > 0 || b.turns > 0 || b.toolCalls > 0)) return true
  }
  return false
}

export interface Summary {
  /** 范围内有活动的会话数。 */
  sessions: number
  /** 全部会话数（含已归档，用于对照）。 */
  sessionsTotal: number
  /** 范围内全部会话的用量之和。 */
  bucket: InsightDayBucket
  /** 缓存命中率（两位小数）；没有输入量时为 null。 */
  cacheHit: string | null
}

/** 范围内全部会话的加总（KPI 栏的数据源）。 */
export function summarize(sessions: readonly InsightSession[], keys: Set<string>): Summary {
  const bucket = emptyBucket()
  let count = 0
  for (const s of sessions) {
    if (!inRange(s, keys)) continue
    count += 1
    addInto(bucket, bucketOf(s, keys))
  }
  return {
    sessions: count,
    sessionsTotal: sessions.length,
    bucket,
    cacheHit: cacheHitPercent(bucket.cacheRead, bucket.input)
  }
}

/** 该日键对应的日汇总（热力图 / 柱图共用）。 */
export interface DayTotal {
  tokens: number
  requests: number
  output: number
  /** 这一天有请求的会话数。 */
  sessions: number
}

/** 全量会话按日汇总（所有日键都给出；没有用量的日子也有一项、值全 0）。 */
export function dayTotals(sessions: readonly InsightSession[]): Map<string, DayTotal> {
  const map = new Map<string, DayTotal>()
  for (const s of sessions) {
    for (const key of Object.keys(s.days)) {
      const b = s.days[key]
      if (b.requests <= 0 && b.tokens <= 0) continue
      const cur = map.get(key) ?? { tokens: 0, requests: 0, output: 0, sessions: 0 }
      cur.tokens += b.tokens
      cur.requests += b.requests
      cur.output += b.output
      cur.sessions += 1
      map.set(key, cur)
    }
  }
  return map
}

/**
 * 热力图格子（最近 weeks 周，周日起头；每列 7 天，future = 晚于今天的格子）。
 * 返回 [列][行]，列 = 周。
 */
export interface HeatCell {
  key: string
  future: boolean
  total: DayTotal | undefined
}

export function heatColumns(today: string, weeks: number, days: Map<string, DayTotal>): HeatCell[][] | null {
  const lastSunday = sundayOfWeek(today)
  if (lastSunday === null || weeks < 1) return null
  const firstSunday = shiftDayKey(lastSunday, -7 * (weeks - 1))
  if (firstSunday === null) return null
  const columns: HeatCell[][] = []
  for (let w = 0; w < weeks; w++) {
    const sunday = shiftDayKey(firstSunday, 7 * w)
    if (sunday === null) return null
    const column: HeatCell[] = []
    for (let d = 0; d < 7; d++) {
      const key = shiftDayKey(sunday, d)
      if (key === null) return null
      column.push({ key, future: key > today, total: days.get(key) })
    }
    columns.push(column)
  }
  return columns
}

/** 热力图档位（0~4）：相对最大值的 25% / 50% / 75% 分档。 */
export function heatLevel(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0
  const ratio = value / max
  if (ratio <= 0.25) return 1
  if (ratio <= 0.5) return 2
  if (ratio <= 0.75) return 3
  return 4
}

export type SessionSort = 'recent' | 'tokens' | 'context'

export interface SessionRow {
  session: InsightSession
  /** 范围内该会话的用量（排序与卡片数字用）。 */
  bucket: InsightDayBucket
  /** 上下文大小（排序用）：最近一次真实输入量，没有读数时取 parts 之和，仍没有则 0。 */
  contextSize: number
}

export function sessionRows(sessions: readonly InsightSession[], keys: Set<string>): SessionRow[] {
  const rows: SessionRow[] = []
  for (const s of sessions) {
    if (!inRange(s, keys)) continue
    const bucket = bucketOf(s, keys)
    const partsSum = s.parts ? s.parts.system + s.parts.tools + s.parts.messages : 0
    rows.push({ session: s, bucket, contextSize: s.contextTokens > 0 ? s.contextTokens : partsSum })
  }
  return rows
}

export function sortRows(rows: SessionRow[], sort: SessionSort, query: string): SessionRow[] {
  const q = query.trim().toLowerCase()
  const filtered =
    q === ''
      ? rows
      : rows.filter(
          (r) =>
            r.session.title.toLowerCase().includes(q) ||
            (r.session.focusRoot ?? '').toLowerCase().includes(q) ||
            r.session.id.toLowerCase().includes(q)
        )
  const copy = [...filtered]
  if (sort === 'tokens') copy.sort((a, b) => b.bucket.tokens - a.bucket.tokens || b.session.updatedAt - a.session.updatedAt)
  else if (sort === 'context')
    copy.sort((a, b) => b.contextSize - a.contextSize || b.session.updatedAt - a.session.updatedAt)
  else copy.sort((a, b) => b.session.updatedAt - a.session.updatedAt)
  return copy
}

/** 工作区筛选键：未挂载工作区的会话归到空串。 */
export function workspaceKeyOf(session: InsightSession): string {
  return session.focusRoot ?? ''
}

/** 路径末段（工作区显示名）。 */
export function workspaceNameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed || path
}
