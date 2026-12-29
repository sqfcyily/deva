/**
 * 跨会话洞察页（左栏「洞察」tab 的整页内容）。
 *
 * 结构（自上而下）：
 *   · 标题栏：标题 + 范围切换（今天 / 7 天 / 30 天）+ 刷新按钮
 *    · KPI 栏（6 格：会话数 / 计费 Token / 缓存命中率 / 轮次 / 工具执行 / 活跃时长）
 *    · 最近 7 天用量柱图 + 8 周活动热力图
 *    · 三张排行卡：工具调用、技能加载、命令执行（滚到这里才拉第二段数据）
 *    · 会话卡片网格（排序 + 搜索 + 按工作区筛选）
 *
 * 数据：`window.deva.insight.overview()`（首屏）+ `window.deva.insight.tallies()`（第二段）。
 * 所有「范围 / 排序 / 搜索 / 工作区筛选」都是纯前端计算（见 aggregate.ts），不走 IPC。
 *
 * 不复用 `ContextComposition` 的单会话数据（那是「当前会话」的上下文快照），
 * 只复用它的 `Donut` 与 `vendor/categories.ts` / `vendor/format.ts`（只读）。
 *
 * 派生自 bowenliang123/dsh-context v0.92.0（Apache-2.0）的 `client/components/overviewPanel.tsx`，
 * 已修改：去掉成本 / 覆盖度 / 自定义日期区间 / 分页 / 按天与按名字筛选 / 余额胶囊 / 更新提示；
 * 默认范围改为 7 天；数据入口换成本地的 `window.deva.insight.*`。
 */

import { REQUEST_LOG_LIMIT } from '../../../shared/limits'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ChartColumn, RefreshCw, Search, X } from 'lucide-react'
import { dayKeysBetween, dayKeysOfRange, shiftDayKey, type InsightOverview, type InsightRange, type InsightTallies } from '../../../shared/insight'
import { ActivityHeatmap } from './ActivityHeatmap'
import { DailyBars } from './DailyBars'
import { KpiBar } from './KpiBar'
import { SessionCards } from './SessionCards'
import { TallyCard } from './TallyCard'
import { AssocPane } from './AssocPane'
import {
  dayTotals,
  sessionRows,
  sortRows,
  summarize,
  workspaceKeyOf,
  workspaceNameOf,
  type SessionSort
} from './aggregate'
import './insight.css'

export interface InsightPaneProps {
  /** 点某张会话卡片：打开那条会话（外壳的 openThread）。 */
  onOpenThread: (id: string) => void
  /** 当前正在看的会话 id（卡片高亮）。 */
  currentSessionId: string
}

/** 时间范围的选择：三个预设 + 自定义日期区间（2026-12-20 加）。 */
type RangeSel = InsightRange | 'custom'
const RANGES: readonly RangeSel[] = ['today', '7d', '30d', 'custom']
const RANGE_LABEL: Record<RangeSel, string> = { today: '今天', '7d': '7 天', '30d': '30 天', custom: '自定义' }
const SORTS: readonly SessionSort[] = ['recent', 'tokens', 'context']
const SORT_LABEL: Record<SessionSort, string> = { recent: '最近活动', tokens: 'Token', context: '上下文大小' }

/** 全部会话都在工作区筛选的「未分组」伞下时用的键。 */
const ALL_WORKSPACES = '\u0000all'

export function InsightPane(props: InsightPaneProps): ReactElement {
  const [range, setRange] = useState<RangeSel>('7d')
  // 页签：总览 = 原洞察页；记忆联想 = memory-assoc 的逐步日志（一步一行，看匹配到什么 + 人工标注）。
  const [tab, setTab] = useState<'overview' | 'assoc'>('overview')
  // 自定义区间（YYYY-MM-DD）：第一次切到「自定义」时用最近 7 天填上（见下面的 effect）。
  const [fromDay, setFromDay] = useState('')
  const [toDay, setToDay] = useState('')
  // 「只看这一天」的高亮（点按天柱图某一根时设；等于 custom 单日的 from=to）。
  const [pickedDay, setPickedDay] = useState<string | null>(null)
  // 「只看这一天」之前的那套范围（再点同一根柱时还原回去）。
  const prePickRef = useRef<{ range: RangeSel; from: string; to: string } | null>(null)
  const [overview, setOverview] = useState<InsightOverview | null>(null)
  const [overviewError, setOverviewError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [sort, setSort] = useState<SessionSort>('recent')
  const [query, setQuery] = useState('')
  const [workspace, setWorkspace] = useState<string>(ALL_WORKSPACES)
  const [tallies, setTallies] = useState<InsightTallies | null>(null)
  const [talliesLoading, setTalliesLoading] = useState(false)
  const [talliesError, setTalliesError] = useState<string | null>(null)
  const talliesRef = useRef<HTMLDivElement | null>(null)

  const loadOverview = useCallback(async (): Promise<void> => {
    setRefreshing(true)
    setOverviewError(null)
    try {
      const next = await window.deva.insight.overview()
      setOverview(next)
    } catch (e) {
      setOverviewError(e instanceof Error ? e.message : String(e))
    } finally {
      setRefreshing(false)
    }
  }, [])

  const loadTallies = useCallback(async (): Promise<void> => {
    setTalliesLoading(true)
    setTalliesError(null)
    try {
      const next = await window.deva.insight.tallies()
      setTallies(next)
    } catch (e) {
      setTalliesError(e instanceof Error ? e.message : String(e))
    } finally {
      setTalliesLoading(false)
    }
  }, [])

  // 首次进入 / 刷新：拉首屏数据。
  useEffect(() => {
    void loadOverview()
  }, [loadOverview])

  // 滚到「工具 / 技能 / 命令」这一块才拉第二段（要额外读 messages 与压缩分片，约 0.3~0.5 秒）。
  useEffect(() => {
    const el = talliesRef.current
    if (el === null || tallies !== null || talliesLoading || talliesError !== null) return
    if (typeof IntersectionObserver === 'undefined') {
      void loadTallies()
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect()
          void loadTallies()
        }
      },
      { rootMargin: '200px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [tallies, talliesLoading, talliesError, loadTallies])

  const refreshAll = (): void => {
    void loadOverview()
    if (tallies !== null || talliesError !== null) {
      void loadTallies()
    } else {
      // 之前没拉到过（还没滚到那块）：把它重置，等滚动触发。
      setTalliesError(null)
    }
  }

  const today = overview?.today ?? ''
  // 第一次拿到「今天」时把自定义区间填成最近 7 天（与默认的「7 天」一致）。
  useEffect(() => {
    if (today === '' || toDay !== '') return
    setToDay(today)
    setFromDay(shiftDayKey(today, -6) ?? today)
  }, [today, toDay])
  // 所选范围覆盖的日键（从早到晚）。预设走 dayKeysOfRange，自定义走 dayKeysBetween。
  const dayKeys = useMemo(
    () => (range === 'custom' ? dayKeysBetween(fromDay, toDay) : dayKeysOfRange(range, today)),
    [range, fromDay, toDay, today]
  )
  const keySet = useMemo(() => new Set(dayKeys), [dayKeys])
  const sessions = overview?.sessions ?? []
  const days = useMemo(() => dayTotals(sessions), [sessions])
  // 有记录的最早一天（日期输入框的 min；没有数据时留空）。
  const earliestDay = useMemo(() => {
    let min: string | null = null
    for (const k of days.keys()) if (min === null || k < min) min = k
    return min
  }, [days])
  const rangeText = range === 'custom' ? (dayKeys.length > 0 ? `${fromDay} → ${toDay}` : '日期范围无效') : RANGE_LABEL[range]
  const summary = useMemo(() => summarize(sessions, keySet), [sessions, keySet])
  const rows = useMemo(() => sessionRows(sessions, keySet), [sessions, keySet])
  const filtered = useMemo(() => sortRows(rows, sort, query), [rows, sort, query])

  // 工作区分组：只列范围内的行。
  const groups = useMemo(() => {
    const map = new Map<string, number>()
    for (const r of rows) {
      const k = workspaceKeyOf(r.session)
      map.set(k, (map.get(k) ?? 0) + 1)
    }
    return [...map.entries()].map(([key, count]) => ({ key, count }))
  }, [rows])
  // 选中的工作区在范围内没有会话了（切了范围）→ 回到「全部」。
  const activeWorkspace = workspace !== ALL_WORKSPACES && !groups.some((g) => g.key === workspace) ? ALL_WORKSPACES : workspace
  const shownRows = useMemo(
    () => (activeWorkspace === ALL_WORKSPACES ? filtered : filtered.filter((r) => workspaceKeyOf(r.session) === activeWorkspace)),
    [filtered, activeWorkspace]
  )

  const clippedSessions = useMemo(() => sessions.filter((s) => s.clipped).length, [sessions])
  const pending = overview === null && overviewError === null
  // 第二段（技能 / 命令）：还没拉到、没报错、也还没在拉 —— 显示「正在统计…」。
  const talliesPending = tallies === null && talliesError === null

  return (
    <main className="ci-page">
      <div className="ci-dragbar" aria-hidden="true" />
      <div className="ci-page__scroll">
        <div className="ci-page__inner">
          <div className="ci-head">
            <div className="ci-head__title">
              <ChartColumn size={18} />
              <span>洞察</span>
              <span className="ci-head__sub">{tab === 'overview' ? '跨会话用量统计' : '记忆主动联想 · 逐步日志'}</span>
              <div className="ci-seg ci-assoc__tabs" role="group" aria-label="页签">
                <button
                  type="button"
                  className={`ci-seg__btn${tab === 'overview' ? ' is-on' : ''}`}
                  aria-pressed={tab === 'overview'}
                  onClick={() => setTab('overview')}
                >
                  总览
                </button>
                <button
                  type="button"
                  className={`ci-seg__btn${tab === 'assoc' ? ' is-on' : ''}`}
                  aria-pressed={tab === 'assoc'}
                  onClick={() => setTab('assoc')}
                >
                  记忆联想
                </button>
              </div>
            </div>
            <div className="ci-head__ctl" style={tab === 'assoc' ? { display: 'none' } : undefined}>
              <div className="ci-seg" role="group" aria-label="时间范围">
                {RANGES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    className={`ci-seg__btn${range === r ? ' is-on' : ''}`}
                    aria-pressed={range === r}
                    title={r === 'custom' ? '自己选起止日期（也可以点「按天用量」里的一根柱只看那一天）' : `${RANGE_LABEL[r]}（含今天）`}
                    onClick={() => {
                      setRange(r)
                      setPickedDay(null)
                    }}
                  >
                    {RANGE_LABEL[r]}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="ci-refresh"
                title="重新扫描会话文件"
                aria-label="刷新"
                onClick={refreshAll}
                disabled={refreshing}
              >
                <RefreshCw size={14} className={refreshing ? 'ci-spin' : undefined} />
              </button>
            </div>
          </div>

          {range === 'custom' && tab === 'overview' && (
            <div className="ci-custom" role="group" aria-label="自定义时间范围">
              <span className="ci-custom__lbl">从</span>
              <input
                type="date"
                className="ci-custom__date"
                aria-label="开始日期"
                value={fromDay}
                min={earliestDay ?? undefined}
                max={toDay || today || undefined}
                onChange={(e) => {
                  const v = e.target.value
                  if (v === '') return
                  setFromDay(v)
                  if (toDay !== '' && v > toDay) setToDay(v)
                  setPickedDay(null)
                }}
              />
              <span className="ci-custom__sep">→</span>
              <input
                type="date"
                className="ci-custom__date"
                aria-label="结束日期"
                value={toDay}
                min={fromDay || undefined}
                max={today || undefined}
                onChange={(e) => {
                  const v = e.target.value
                  if (v === '') return
                  setToDay(v)
                  if (fromDay !== '' && v < fromDay) setFromDay(v)
                  setPickedDay(null)
                }}
              />
              <span className="ci-custom__n">
                {dayKeys.length > 0 ? `共 ${dayKeys.length} 天` : '日期范围无效（结束早于开始，或超过 400 天）'}
              </span>
              <button
                type="button"
                className="ci-custom__quick"
                title="把区间改回最近 7 天"
                onClick={() => {
                  setToDay(today)
                  setFromDay(shiftDayKey(today, -6) ?? today)
                  setPickedDay(null)
                }}
              >
                最近 7 天
              </button>
            </div>
          )}

          {tab === 'assoc' ? (
            <AssocPane />
          ) : overviewError !== null && overview === null ? (
            <div className="ci-empty">读取会话用量失败：{overviewError}</div>
          ) : (
            <>
              <KpiBar summary={summary} clippedSessions={clippedSessions} pending={pending} />

              {overview !== null && overview.unreadable > 0 && (
                <div className="ci-warn">有 {overview.unreadable} 个会话文件读取失败，未计入以上统计。</div>
              )}

              <div className="ci-row ci-row--two">
                <DailyBars
                  keys={dayKeys}
                  days={days}
                  pending={pending}
                  rangeText={rangeText}
                  pickedDay={pickedDay}
                  onPickDay={(key) => {
                    // 点某根柱 = 只看这一天（切成自定义单日）；再点同一根 → 回到点之前的那套范围。
                    if (pickedDay === key) {
                      const prev = prePickRef.current
                      setPickedDay(null)
                      if (prev !== null) {
                        setRange(prev.range)
                        setFromDay(prev.from)
                        setToDay(prev.to)
                      }
                      return
                    }
                    prePickRef.current = { range, from: fromDay, to: toDay }
                    setPickedDay(key)
                    setRange('custom')
                    setFromDay(key)
                    setToDay(key)
                  }}
                />
                <ActivityHeatmap today={today} days={days} pending={pending} />
              </div>

              <div className="ci-tallies" ref={talliesRef}>
                <TallyCard
                  title="工具调用"
                  icon={<span className="ci-ic" aria-hidden="true">🛠</span>}
                  note="toolSpans · 每会话最多留最近 400 条"
                  items={overview?.tools ?? []}
                  showLast
                  pending={pending}
                />
                <TallyCard
                  title="技能加载"
                  icon={<span className="ci-ic" aria-hidden="true">📚</span>}
                  note="messages 里的 skill 调用 · 无时间记录"
                  items={tallies?.skills ?? []}
                  pending={talliesPending}
                />
                <TallyCard
                  title="命令执行"
                  icon={<span className="ci-ic" aria-hidden="true">⌘</span>}
                  note="run_command 的命令文本"
                  items={tallies?.cmds ?? []}
                  pending={talliesPending}
                  footnote="只取每段第一个程序名：cd 开头会跳过，管道 / 分号之后的子命令不单独计；含变量的写法可能计不到。"
                />
              </div>
              {talliesError !== null && (
                <div className="ci-warn">技能 / 命令统计读取失败：{talliesError}</div>
              )}

              <div className="ci-list">
                <div className="ci-list__head">
                  <span className="ci-list__title">会话</span>
                  <span className="ci-list__count">{shownRows.length}</span>
                  <div className="ci-search">
                    <Search size={13} className="ci-search__icon" />
                    <input
                      className="ci-search__input"
                      type="text"
                      value={query}
                      placeholder="搜索标题 / 工作区 / 会话 id"
                      aria-label="搜索会话"
                      onChange={(e) => setQuery(e.target.value)}
                    />
                    {query !== '' && (
                      <button type="button" className="ci-search__clear" aria-label="清除搜索" onClick={() => setQuery('')}>
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  <div className="ci-seg" role="group" aria-label="排序">
                    {SORTS.map((s) => (
                      <button
                        key={s}
                        type="button"
                        className={`ci-seg__btn${sort === s ? ' is-on' : ''}`}
                        aria-pressed={sort === s}
                        onClick={() => setSort(s)}
                      >
                        {SORT_LABEL[s]}
                      </button>
                    ))}
                  </div>
                </div>

                {groups.length > 0 && (
                  <div className="ci-groups" role="group" aria-label="按工作区筛选">
                    <button
                      type="button"
                      className={`ci-chip${activeWorkspace === ALL_WORKSPACES ? ' is-on' : ''}`}
                      onClick={() => setWorkspace(ALL_WORKSPACES)}
                    >
                      全部<span className="ci-chip__n">{rows.length}</span>
                    </button>
                    {groups.map((g) => (
                      <button
                        key={g.key || '\u0000none'}
                        type="button"
                        className={`ci-chip${activeWorkspace === g.key ? ' is-on' : ''}`}
                        title={g.key === '' ? '未挂载工作区' : g.key}
                        onClick={() => setWorkspace(activeWorkspace === g.key ? ALL_WORKSPACES : g.key)}
                      >
                        {g.key === '' ? '未挂载' : workspaceNameOf(g.key)}
                        <span className="ci-chip__n">{g.count}</span>
                      </button>
                    ))}
                  </div>
                )}

                {pending ? (
                  <div className="ci-empty">正在统计会话用量…</div>
                ) : shownRows.length === 0 ? (
                  <div className="ci-empty">
                    {rows.length === 0 ? `${rangeText} 内没有会话用量记录` : '没有匹配的会话'}
                  </div>
                ) : (
                  <SessionCards rows={shownRows} onOpen={props.onOpenThread} currentId={props.currentSessionId} />
                )}
              </div>

              <div className="ci-foot">
                口径：计费 Token = 每次请求的输入 + 输出（输入已含缓存命中/写入）；按请求发生的那天归属。
                每个会话的请求记录只保留最近 {REQUEST_LOG_LIMIT} 条（requestLog），更早的请求未计入。
                轮次 / 活跃时长来自 turnStats（2026-12-10 起记录）；工具执行来自 toolSpans（每会话最近 400 条）。
                成本估算未提供：配置里没有模型单价。
              </div>
            </>
          )}
        </div>
      </div>
    </main>
  )
}
