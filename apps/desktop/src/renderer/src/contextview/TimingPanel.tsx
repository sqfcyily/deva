/**
 * 耗时统计（「耗时统计」卡）—— 照 dsh-context 的 `statsTiming.tsx` 版式重做（2026-12-15）。
 *
 * 版式（与 DSH 一致）：
 *   标题「耗时统计」+ 右侧小字（输出速度 / 活跃时长口径）；
 *   左环图（96px，中心 = 活跃时长）· 右六行列表（色点 + 名称 + 百分比 + 「时长 · N 次」）；
 *   底部一条横向时间带（timingStrip）—— 按时间顺序把每段按 kind 上色铺开，下方刻度；
 *   再往下保留原来那三个标签页（逐任务 / 逐步 / 等待明细）。
 *
 * ── 六行怎么映射到 Deva 的数据 ──────────────────────────────────────────────
 * DSH 的六行是 ttft / reasoning / text / toolarg / tools / other，它的数据来自宿主事件流（每段都有
 * 起止时间戳）。Deva 没有事件流，只有三样东西：`requestLog`（逐请求用量）、`toolSpans`（逐工具耗时）、
 * `turnStats`（逐回合时间账）。能对上的是这些：
 *
 *   1. 模型等待  = Σ requestLog.ttft                 ← **有**（ttft = 发出请求 → 首个内容增量）
 *   2. 模型生成  = Σ (stepMs − ttft)                 ← **有（近似）**
 *       为什么不走 output / tps：`tps` 的口径不唯一（解码跨度 ≥400ms 时是「首字→结束」的解码速度，
 *       跨度不足 400ms 时退化成「整步平均」，分母含 ttft 与思考），用它反推生成时长会与 stepMs 打架。
 *       stepMs − ttft 是同一份观测里的减法，不会出现两项之和超过总量的问题，所以取这个。
 *       **思考 / 回复的拆分拿不到**（Deva 没有「思考块结束」与「首字」两个时刻），故合成一行「模型生成」。
 *   3. 工具执行  = Σ toolSpans.ms（只算 requestLog 覆盖到的回合）← **有**（但只留最近 400 条）
 *   4. 其他开销  = 已覆盖回合的活跃时长 − 等待 − 生成 − 工具 ← **有**（残差：消息组装、落盘、IPC 等）
 *   5. 更早回合  = 活跃时长 − 已覆盖回合的活跃时长      ← **有**（2026-12-16 新增，见下）
 *   6. 等你回话  = Σ turnStats.waitMs                ← **有**（DSH 没有这一项；它是用户自己的时间，
 *       不是「开销」，所以单独一行而不是折进「其他开销」，否则用户会把它当成软件慢）
 *   7. 工具参数  = 无                                ← **没有**（工具参数的生成时间戳 Deva 不记）→ 不列假行
 *
 * ★ 为什么要有「更早回合」这一行（2026-12-16 用户反馈「其他开销到底是什么」）：
 *
 *   原来 `其他开销 = 活跃时长(全部回合) − 模型 − 工具`，而模型/工具那两项**只能来自 requestLog 与
 *   toolSpans** —— 两者都有条数上限（200 / 400）。于是早回合的模型时间根本没被减掉，
 *   全被算成了「其他开销」。实测 sess_mwf11tar_83：43 个回合 Σ 7h14m，而 requestLog 200 条只覆盖
 *   其中 2 个回合（1h30m）—— 旧口径算出「其他开销 5h36m、占 27%」，用户看着当然一头雾水。
 *
 *   改法：把「活跃时长」拆成两段 ——
 *   · **已覆盖**（requestLog 里出现过 turnId 的回合）→ 能拆出模型/工具/其他三项；
 *   · **更早回合**（turnId 不在 requestLog 里的回合）→ 逐请求记录已被上限挤出，**无法再拆**，
 *     只报一个总时长，不去猜它里面有多少是模型、多少是工具。
 *   于是「其他开销」变回它本来的意思（一次回合内没被计时器单独覆盖的开销），
 *   「更早回合」如实说「这部分拆不了」。覆盖为 0 时（回合全在覆盖范围内）该行自动不显示。
 *
 * 活跃时长 = Σ turnStats.totalMs（主进程已扣掉等用户的时间）。进行中的回合用 requestLog 现场估下界
 * （与下面的「逐任务」表同一套逻辑），所以环图中心在跑回合时也是活的。
 *
 * ── timingStrip 用哪些数据 ──────────────────────────────────────────────────
 * 按**发生顺序**把有时间的段排成一条带子，宽度 = 该段耗时占比（与 DSH 的「紧凑铺排」同口径：
 * DSH 是把各 span 首尾相接铺，不按真实时钟留空隙，我们照做）：
 *   · 模型等待 ← requestLog 每条的 [at − stepMs, at − stepMs + ttft]
 *   · 模型生成 ← requestLog 每条的 [at − stepMs + ttft, at]
 *   · 工具执行 ← toolSpans 每条的 [startedAt, startedAt + ms]
 *   · 等你回话 ← turnWaits 每条（at / ms）
 * 没有起止时间的东西（「其他开销」是残差）不上色带 —— 带子只画能定位的那几段，脚注写明。
 */

import { useMemo, useState, type CSSProperties, type ReactElement } from 'react'
import { Clock } from 'lucide-react'
import type { ContextUsage } from '../../../preload'
import { Donut } from './Donut'
import { SliceList, type SliceRow } from './SliceList'
import { fmt } from './vendor/format'
import { NoteFold } from './NoteFold'
import { REQUEST_LOG_LIMIT } from '../../../shared/limits'

/** 毫秒 → 「1 小时 23 分」/「5 分 12 秒」/「800 毫秒」，按量级选单位。 */
function human(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const rs = s % 60
  if (m < 60) return rs ? `${m} 分 ${rs} 秒` : `${m} 分`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`
}

/** 环图 / 时间带刻度用的紧凑写法：`5m41s`、`18.9s`、`848ms`（照 DSH 的 fmtDuration）。 */
function compact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? (Math.round(s * 10) / 10).toString() : String(Math.round(s))}s`
  const m = Math.floor(s / 60)
  const rs = Math.round(s % 60)
  if (m < 60) return rs > 0 ? `${m}m${rs}s` : `${m}m`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm > 0 ? `${h}h${rm}m` : `${h}h`
}

/** 百分比串（两位有效数字以内，照 DSH 的 fmtShare 的观感）。 */
function share(part: number, total: number): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return '—'
  if (part <= 0) return '0.0%'
  const p = Math.min(1, part / total) * 100
  if (p < 0.1) return '<0.1%'
  return `${p.toFixed(1)}%`
}

/** 各段的颜色（Deva token / contextview.css 的变量，映射照任务说明：等待蓝 / 生成紫 / 工具绿 / 其他灰 / 等你琥珀）。
 *
 * 生成与「等你」用 `--cv-aux-*` 而不是写死十六进制：这两个色在浅底/深底上要求不同
 * （#8b5cf6 在深底偏弱、#e0a34a 在白底只有约 2.4:1），变量在 contextview.css 里按主题各给一份。
 * `var(--...)` 直接当 SVG/背景色用没问题（浏览器会解析成实际颜色）。
 *
 * `rest`（更早回合，2026-12-16 新增）用 `--fg-subtle` 而不是 `--fg-muted`：它表示「这部分已经拆不动了」，
 * 要比「其他开销」（--fg-muted）更弱一档，两行颜色撞在一起就分不出来。 */
const COLOR = {
  ttft: 'var(--info)',
  gen: 'var(--cv-aux-violet)',
  tools: 'var(--success)',
  other: 'var(--fg-muted)',
  rest: 'var(--fg-subtle)',
  wait: 'var(--cv-aux-amber)'
} as const

type SegKey = keyof typeof COLOR

/** 时间带上的一段。left/width 都是占「整条带子」的百分比。 */
interface StripBand {
  key: number
  kind: SegKey
  leftPct: number
  widthPct: number
  tip: string
}

const TICK_FRACS: readonly number[] = [0, 0.25, 0.5, 0.75, 1]

/** 时间带的 DOM 段数上限（DSH 的 TIMING_DOM_MAX 同值）。超了就只画最长的那些，脚注注明。 */
const STRIP_DOM_MAX = 600

/** 一段原始的起止区间（还没算成百分比）。 */
interface RawSpan {
  kind: SegKey
  start: number
  end: number
  tip: string
}

interface Props {
  usage: ContextUsage | null
  /** 本会话此刻是否正有一轮在跑（chat store 的 streaming；2026-12-21 加）。 */
  streaming?: boolean
}

export function TimingPanel({ usage, streaming }: Props): ReactElement | null {
  // 三个子块（逐任务 / 逐步 / 等待明细）的标签页选择（2026-12-15）。
  const [tmTab, setTmTab] = useState<'tasks' | 'steps' | 'waits'>('tasks')
  const [hoverKey, setHoverKey] = useState<string | null>(null)
  // 「显示全部」开关：三个 tab 各一个 state（切换 tab 不影响另一个 tab 的展开态）。
  // 默认都收起（列表可能几百条，全渲染会拖慢打开面板），用户点了才全部渲染（2026-12-16）。
  const [allTasks, setAllTasks] = useState(false)
  const [allSteps, setAllSteps] = useState(false)
  const [allWaits, setAllWaits] = useState(false)
  // 逐任务排序（2026-12-20）：'new' 最新在前（默认，与「逐步」「等待明细」两个 tab 一致），'slow' 最慢在前。
  // **进行中的任务永远置顶**（两边都是）—— 它在跑，是此刻最该看到的一行。
  const [taskSort, setTaskSort] = useState<'new' | 'slow'>('new')

  const stat = useMemo(() => {
    if (!usage) return null
    const stored = usage.turnStats ?? []
    const spans = usage.toolSpans ?? []
    const log = usage.requestLog ?? []
    const waits = usage.turnWaits ?? []
    // 没有任何时间数据（旧会话）就不显示，由调用方降级为一句说明。
    if (stored.length === 0 && log.length === 0) return null

    // ★ 进行中的回合也要能看（2026-12-11 修）：
    //   `turnStats` 只在**回合结束**时由主进程写入（chat-turns.ts 的 finishDuration），
    //   而用户经常长时间停在同一个回合里 —— 那一轮已经发了上百次请求、调了几十次工具，
    //   「逐任务」却显示 0 条，看起来像算错了。
    //   所以这里用 `requestLog` 的 `turnId` 现场聚合出「进行中」的临时任务，
    //   与已落盘的合并后一起展示（`running: true` 的那种在表里标「进行中」）。
    const known = new Set(stored.map((t) => t.turnId))
    const running = new Map<string, { startAt: number; lastAt: number; steps: number; output: number }>()
    for (const r of log) {
      const id = r.turnId
      if (!id || known.has(id)) continue // 已落盘的以 turnStats 为准，不重复计
      const cur = running.get(id) ?? { startAt: r.at, lastAt: r.at, steps: 0, output: 0 }
      cur.steps += 1
      cur.output += r.output ?? 0
      if (r.at < cur.startAt) cur.startAt = r.at
      if (r.at > cur.lastAt) cur.lastAt = r.at
      running.set(id, cur)
    }
    // 进行中那一轮的工具次数同样现场数（toolSpans 是实时写入的，比 turnStats 早得多）
    //
    // ★ 「requestLog 有、turnStats 没有」的**不一定是进行中**（2026-12-21 修）：
    //   被中断 / 被杀掉的轮次不写 turnStats（实测本会话有 5 条这样的历史轮：12-18 19:53、20:02、
    //   20:13、22:33、12-20 22:14 —— 22:14 那条是装机被杀的那轮）。原来一律 running:true，加上
    //   「进行中置顶」后它们全被钉在最上面（用户看到 6 行 ● 全是几小时前的）。
    //   真正在跑的只有：**本会话此刻 streaming**、且是 requestLog 里**最后一条**的那个 turnId。
    const lastTurnId = log.length > 0 ? log[log.length - 1].turnId : undefined
    const liveTurns = [...running.entries()].map(([id, v]) => {
      const calls = spans.filter((s) => s.turnId === id).length
      return {
        turnId: id,
        startedAt: v.startAt,
        // 净耗时取「最后一条请求的时刻 − 第一条」：回合没结束拿不到准确值，
        // 但这个下界已经能说明「这一轮跑了多久」，比显示 0 有用。
        totalMs: Math.max(0, v.lastAt - v.startAt),
        waitMs: 0,
        steps: v.steps,
        toolCalls: calls,
        outputTokens: v.output,
        running: streaming === true && id === lastTurnId
      }
    })
    const turns = [...stored, ...liveTurns]

    // 六行里能算的四项 + 等你回话。
    //
    // · 模型等待 = Σ ttft（缺 ttft 的请求按 0 计；这些请求的「生成」就用整步 stepMs）。
    // · 模型生成 = Σ (stepMs − ttft)，逐条夹到 [0, ∞)：个别请求的 ttft 可能大于 stepMs（时钟抖动），
    //   不夹会算出负数、把占比搅乱。
    // · 工具执行 = Σ toolSpans.ms。
    // · 活跃时长 = Σ turnStats.totalMs（已扣等用户）；一条 turnStats 都没有的旧会话退回
    //   「模型等待 + 生成 + 工具」当总量（那时「其他开销」一定是 0，如实显示）。
    // · 等你回话 = Σ waitMs（来自 turnStats 与进行中的临时任务，后者恒 0）。
    let ttftMs = 0
    let genMs = 0
    let modelMs = 0
    let requests = 0
    for (const r of log) {
      const stepMs = r.stepMs ?? 0
      if (stepMs <= 0) continue
      requests += 1
      modelMs += stepMs
      const ttft = r.ttft !== undefined && r.ttft > 0 ? Math.min(r.ttft, stepMs) : 0
      ttftMs += ttft
      genMs += Math.max(0, stepMs - ttft)
    }
    const toolMs = spans.reduce((n, t) => n + (t.ms ?? 0), 0)
    const waitMs = turns.reduce((n, t) => n + (t.waitMs ?? 0), 0)
    const activeMs = turns.length > 0 ? turns.reduce((n, t) => n + (t.totalMs ?? 0), 0) : modelMs + toolMs

    // ── 按「requestLog 覆盖到的回合」拆分活跃时长（2026-12-16 修「其他开销」口径）──
    //
    // covered = requestLog 里出现过的 turnId。模型等待 / 生成两项只能来自 requestLog，
    // 所以「其他开销」必须只在 covered 回合里算，否则早回合的模型时间会被误算成「其他开销」
    // （详见文件头的 ★ 段落与实测数字）。
    const covered = new Set(log.map((r) => r.turnId).filter((id): id is string => id !== undefined))
    // 进行中那一轮（liveTurns）的 turnId 本来就在 log 里，天然属于 covered。
    let activeCovered = 0
    let activeUncovered = 0
    let uncoveredTurns = 0
    for (const t of turns) {
      if (covered.has(t.turnId)) activeCovered += t.totalMs ?? 0
      else {
        activeUncovered += t.totalMs ?? 0
        uncoveredTurns += 1
      }
    }
    // 同样只算 covered 回合的工具耗时（非 covered 回合的工具记录也可能已超出 400 条上限，不可靠）
    const toolCovered = spans.reduce((n, t) => n + (covered.has(t.turnId) ? t.ms ?? 0 : 0), 0)
    const toolUncovered = toolMs - toolCovered

    // ── 环图各段要按 activeCovered 裁剪（照 DSH 的 ttftRing / genRing / toolRing 三行）──
    //
    // 为什么必须裁：`toolSpans.ms` 与 `requestLog.stepMs` 的统计区间**会重叠** —— 工具在跑的同时
    // 模型可能还在接收上一段输出（实测 sess_mwfy9nl3_78 四项之和 2h2m > 覆盖内活跃 1h，重叠 1h1m）。
    // 不裁的话环图的百分比加起来超过 100%，看着就是算错了。
    // 裁的顺序照 DSH：等待 → 生成 → 工具，后者只拿前面剩下的额度；「其他开销」拿最后的残差。
    // **列表里显示的时长仍是各段的真实 ms**（DSH 也是这么分的：`ring` 算百分比、`slice.ms` 显示时长）。
    //
    // 分母口径同 DSH：裁剪以「覆盖内活跃时长」为上限，「更早回合」拿它自己的 activeUncovered
    // （不与前面几项竞争额度，因为那部分根本没有模型/工具读数可竞争），「等你」同理。
    const ttftRing = Math.min(ttftMs, activeCovered)
    const genRing = Math.max(0, Math.min(genMs, activeCovered - ttftRing))
    const toolRing = Math.max(0, Math.min(toolCovered, activeCovered - ttftRing - genRing))
    const otherRing = Math.max(0, activeCovered - ttftRing - genRing - toolRing)
    // 「其他开销」的真实时长（列表里显示的那个 ms）= 覆盖内活跃 − 等待 − 生成 − 覆盖内工具（残差；有重叠时夹到 0）。
    // **必须在这里声明**：组件体里那一行 `const { otherMs } = stat` 是同一名字的同域绑定，
    // 本回调在 render 时先于它执行 —— 引它就会 TDZ 报 `Cannot access 'otherMs' before initialization`，
    // 整个透视面板被错误边界兜住（2026-12-16 实测踩到，tsc 不报：嵌套函数里引用后声明的同域变量合法）。
    const otherMs = Math.max(0, activeCovered - ttftMs - genMs - toolCovered)
    // 重叠量 = 覆盖内的四项真实时长之和 − 覆盖内活跃时长。
    // **改成用 activeCovered 而不是 activeMs**（2026-12-16）：早回合没有模型读数，
    // 用全量 active 做减法会被那部分时间稀释，出现「几乎不重叠」的假象。
    const overlap = Math.max(0, modelMs + toolCovered - activeCovered)
    // 「等你回话」不在活跃时长里（主进程的 totalMs 已扣掉它），所以它不与上面几段重叠、无需裁剪。
    const ringTotal = Math.max(1, activeCovered + activeUncovered + waitMs)

    // ── 时间带：把有起止时间的段按发生顺序铺开 ──
    const raw: Array<{ kind: SegKey; start: number; end: number; tip: string }> = []
    for (const r of log) {
      const stepMs = r.stepMs ?? 0
      if (stepMs <= 0) continue
      const start = r.at - stepMs
      const ttft = r.ttft !== undefined && r.ttft > 0 ? Math.min(r.ttft, stepMs) : 0
      if (ttft > 0) {
        raw.push({
          kind: 'ttft',
          start,
          end: start + ttft,
          tip: `模型等待 ${compact(ttft)} · ${clockOf(start)}`
        })
      }
      const genStart = start + ttft
      if (r.at > genStart) {
        raw.push({
          kind: 'gen',
          start: genStart,
          end: r.at,
          tip: `模型生成 ${compact(r.at - genStart)} · ${clockOf(genStart)}`
        })
      }
    }
    for (const t of spans) {
      if (!(t.ms > 0)) continue
      raw.push({ kind: 'tools', start: t.startedAt, end: t.startedAt + t.ms, tip: `工具执行 ${compact(t.ms)} · ${t.name} · ${clockOf(t.startedAt)}` })
    }
    for (const w of waits) {
      if (!(w.ms > 0)) continue
      raw.push({ kind: 'wait', start: w.at, end: w.at + w.ms, tip: `等你回话 ${compact(w.ms)} · ${clockOf(w.at)}` })
    }
    // 按开始时刻排（同时刻的按结束时刻，稳定顺序）。
    raw.sort((a, b) => a.start - b.start || a.end - b.end)
    // 紧凑铺排（DSH 同口径）：不按真实时钟留空隙，各段首尾相接。
    // 段太多时只保留最长的 600 段（DOM 上限，DSH 的 TIMING_DOM_MAX 也是 600，超了它改画全宽渐变），
    // 这里直接截断 + 去掉被丢掉的段，脚注说明「只画了最长的 600 段」。
    let bands: StripBand[] = []
    let stripMs = 0
    let dropped = 0
    if (raw.length > 0) {
      // 段数超上限时只画最长的那些（按下标挑，不按引用比，结果稳定、代码也直白）。
      let kept: RawSpan[] = raw
      if (raw.length > STRIP_DOM_MAX) {
        const order = raw.map((s, i) => ({ i, len: s.end - s.start })).sort((a, b) => b.len - a.len)
        const pick = new Set(order.slice(0, STRIP_DOM_MAX).map((x) => x.i))
        kept = raw.filter((_, i) => pick.has(i))
        dropped = raw.length - kept.length
      }
      let total = 0
      for (const s of kept) total += s.end - s.start
      stripMs = total
      let cursor = 0
      bands = kept.map((s, i) => {
        const len = s.end - s.start
        const leftPct = (cursor / Math.max(1, total)) * 100
        cursor += len
        return {
          key: i,
          kind: s.kind,
          leftPct,
          widthPct: (len / Math.max(1, total)) * 100,
          tip: s.tip
        }
      })
    }

    // 输出速度：累计解码输出 ÷ 累计解码时长。DSH 用的是它自己的 speedMs/speedTokens；
    // 我们只有 ttft 与 stepMs，所以分母取「生成时长」（= Σ(stepMs − ttft)），
    // 与「模型生成」那一行同源，两个数不会互相矛盾。没有生成时长时不显示。
    const outTokens = log.reduce((n, r) => n + (r.output ?? 0), 0)
    const speed = genMs > 0 && outTokens > 0 ? outTokens / (genMs / 1000) : null

    // 逐任务表：按耗时降序，最多显示 20 条（其余折进「还有 N 条」）。
    const byTurn = [...turns].sort((a, b) => b.totalMs + b.waitMs - (a.totalMs + a.waitMs))

    return {
      turns,
      byTurn,
      spans,
      log,
      waits,
      requests,
      ttftMs,
      genMs,
      modelMs,
      toolMs,
      toolCovered,
      toolUncovered,
      waitMs,
      otherMs,
      activeMs,
      activeCovered,
      activeUncovered,
      uncoveredTurns,
      coveredTurns: covered.size,
      ringTotal,
      overlap,
      rings: { ttft: ttftRing, gen: genRing, tools: toolRing, other: otherRing },
      bands,
      stripMs,
      dropped,
      speed,
      running: turns.some((x) => (x as { running?: boolean }).running),
      outTokens
    }
  }, [usage])

  if (!stat) {
    return (
      <div className="cv-card cv-tm">
        <div className="cv-tm-empty">
          本对话还没有时间记录（这个功能 2026-12-10 才有，旧对话没有历史数据；新开一轮就会开始记）。
        </div>
      </div>
    )
  }

  const { turns, spans, log, waits, ttftMs, genMs, toolMs, toolCovered, waitMs, otherMs, activeMs, activeCovered, activeUncovered, uncoveredTurns, ringTotal, overlap, rings, bands, stripMs, dropped, speed, running } = stat

  // 逐任务排序（2026-12-20）：进行中永远置顶；其余按所选（最新在前 / 最慢在前）。
  const taskOrder = useMemo(() => {
    // `turns` 里既有 turnStats 的原样行（TurnStatItem），也有上面临时拼的「进行中」行（带 running: true）——
    // 类型上只认前者，故这里按 unknown 读一下。
    const isRun = (t: unknown): boolean => (t as { running?: boolean }).running === true
    return [...turns].sort((a, b) => {
      const d = Number(isRun(b)) - Number(isRun(a))
      if (d !== 0) return d
      if (taskSort === 'slow') return b.totalMs + b.waitMs - (a.totalMs + a.waitMs)
      return b.startedAt - a.startedAt
    })
  }, [turns, taskSort])

  // 列（能算的那几项；「工具参数」「思考/回复拆分」我们拿不到，不列假行，脚注写明）。
  // times 是 DSH 里每行下面那行小字（「N 次」），我们只填能数准的。
  // **ms = 该段的真实时长（列表显示用）；ring = 它在分母里占到的那部分（百分比与环图用）。**
  // 两者在「有重叠」时不等：实测某会话工具耗时 43m20s，但其中大部分与模型时间重叠、被裁掉。
  //
  // 「更早回合」只在真的存在时出现（activeUncovered > 0）：回合全在 requestLog 覆盖范围内时
  // 放一个 0 的假行会让用户以为「这里本来该有东西」。
  const slices: Array<{ key: SegKey; label: string; ms: number; ring: number; times?: string; tip?: string }> = [
    { key: 'ttft', label: '模型等待', ms: ttftMs, ring: rings.ttft, ...(stat.requests > 0 ? { times: `${fmt(stat.requests)} 次` } : {}) },
    { key: 'gen', label: '模型生成', ms: genMs, ring: rings.gen, ...(stat.requests > 0 ? { times: `${fmt(stat.requests)} 次` } : {}) },
    {
      key: 'tools',
      label: '工具执行',
      ms: toolCovered,
      ring: rings.tools,
      ...(spans.length > 0 ? { times: `${fmt(spans.length)} 次` } : {}),
      tip: `工具执行：${human(toolCovered)}，占 ${share(rings.tools, ringTotal)}`
    },
    {
      key: 'other',
      label: '其他开销',
      ms: otherMs,
      ring: rings.other,
      tip: `其他开销：${human(otherMs)}。已覆盖回合的活跃时长扣掉模型等待、模型生成、工具执行之后剩下的时间（消息组装、会话落盘、IPC 等没被计时器单独覆盖的开销）`
    },
    ...(activeUncovered > 0
      ? [
          {
            key: 'rest' as SegKey,
            label: '更早回合',
            ms: activeUncovered,
            ring: activeUncovered,
            times: `${fmt(uncoveredTurns)} 个回合`,
            tip: `更早回合：${human(activeUncovered)}、共 ${fmt(uncoveredTurns)} 个回合。这些回合的逐请求记录已超出 requestLog 保留上限（${REQUEST_LOG_LIMIT} 条），无法拆出模型等待 / 生成 / 工具各占多少`
          }
        ]
      : []),
    { key: 'wait', label: '等你回话', ms: waitMs, ring: waitMs, ...(waits.length > 0 ? { times: `${fmt(waits.length)} 次` } : {}) }
  ]

  const segments = slices
    .filter((s) => s.ring > 0)
    .map((s) => ({ key: s.key, color: COLOR[s.key], value: s.ring / ringTotal }))
  const rows: SliceRow[] = slices.map((s) => ({
    key: s.key,
    color: COLOR[s.key],
    label: s.label,
    pct: share(s.ring, ringTotal),
    // 「时长 · N 次」——时长用真实值（不是被裁过的份额），否则用户对不上下面「工具合计」那行脚注。
    count: s.ms > 0 ? (s.times !== undefined ? `${human(s.ms)} · ${s.times}` : human(s.ms)) : s.times !== undefined ? s.times : '—',
    tip:
      s.tip ??
      `${s.label}：${human(s.ms)}，占 ${share(s.ring, ringTotal)}` +
        (s.ring < s.ms ? `（另有 ${human(s.ms - s.ring)} 与其它段重叠，不计入占比）` : '')
  }))

  const tmTabs: Array<{ key: 'tasks' | 'steps' | 'waits'; label: string; n: string }> = [
    { key: 'tasks', label: '逐任务', n: fmt(turns.length) },
    { key: 'steps', label: '逐步', n: fmt(log.length) },
    { key: 'waits', label: '等待明细', n: fmt(waits.length) }
  ]
  // 三个 tab 各自「默认显示多少」与「展示哪些」（2026-12-16：在默认条数之外再给一个「显示全部」按钮）。
  const TASKS_DEFAULT = 20
  const STEPS_DEFAULT = 15
  const WAITS_DEFAULT = 8
  const shownTasks = allTasks ? taskOrder : taskOrder.slice(0, TASKS_DEFAULT)
  // 逐步 / 等待明细取「最近 N 条」，所以是从尾部切。
  const shownSteps = (allSteps ? log : log.slice(-STEPS_DEFAULT)).slice().reverse()
  const shownWaits = (allWaits ? waits : waits.slice(-WAITS_DEFAULT)).slice().reverse()

  return (
    <div className="cv-card cv-tm">
      <div className="cv-card-title cv-tm-head">
        <span className="cv-card-title-text cv-tm-title">
          <Clock size={13} aria-hidden="true" />
          耗时统计
        </span>
        {speed !== null ? (
          <span className="cv-card-rate" title="输出速度：累计输出 tokens ÷ 模型生成时长（与上面「模型生成」同一份数据）">
            {`输出速度 ${speed >= 10 ? Math.round(speed) : Math.round(speed * 10) / 10} tok/s`}
          </span>
        ) : null}
      </div>

      {/* 环图 + 六行列表（DSH 的 lc-donut-row）。 */}
      <div className="cv-tm-ring">
        <Donut
          segments={segments}
          size={96}
          centerTop={activeMs > 0 ? compact(activeMs) : '—'}
          centerSub="活跃时长"
          hoverKey={hoverKey}
          onHoverKey={setHoverKey}
        />
        <SliceList rows={rows} hoverKey={hoverKey} onHoverKey={setHoverKey} />
      </div>

      {/* 时间带（DSH 的 timingStrip）：按发生顺序铺开，宽 = 该段耗时占比。 */}
      {bands.length > 0 ? (
        <div className="cv-tm-strip" role="img" aria-label="耗时时间轴：各段按发生次序紧凑铺排，宽度为耗时占比">
          <div className="cv-tm-strip-bar">
            {bands.map((b) => (
              <i
                key={b.key}
                className={`cv-tm-band${hoverKey === b.kind ? ' is-on' : ''}${hoverKey !== null && hoverKey !== b.kind ? ' is-dim' : ''}`}
                style={{ left: `${b.leftPct}%`, width: `${b.widthPct}%`, background: COLOR[b.kind] } as CSSProperties}
                title={b.tip}
                onMouseEnter={() => setHoverKey(b.kind)}
              />
            ))}
          </div>
          <div className="cv-tm-strip-axis">
            {TICK_FRACS.map((frac, i) => (
              <span
                key={frac}
                className={`cv-tm-tick${i === 0 ? ' is-first' : i === TICK_FRACS.length - 1 ? ' is-last' : ''}`}
                style={{ left: `${frac * 100}%` }}
              >
                {stripMs * frac === 0 ? '0' : compact(stripMs * frac)}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {/* 三个子块的标签页（逐任务 / 逐步 / 等待明细）保留在卡片下半部分（2026-12-15）。 */}
      <div className="cv-tm-tabs" role="tablist" aria-label="耗时明细">
        {tmTabs.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tmTab === t.key}
            className={`cv-tm-tab${tmTab === t.key ? ' is-on' : ''}`}
            onClick={() => setTmTab(t.key)}
          >
            {t.label}
            <em>{t.n}</em>
          </button>
        ))}
      </div>

      {tmTab === 'tasks' && (
        <>
          <div className="cv-tm-legendhead">
            <span className="cv-tm-title">逐任务</span>
            <span className="cv-tm-sort" role="group" aria-label="逐任务排序">
              <button
                type="button"
                className={`cv-tm-sortbtn${taskSort === 'new' ? ' is-on' : ''}`}
                aria-pressed={taskSort === 'new'}
                title="最新的任务在最上面（进行中的永远置顶）"
                onClick={() => setTaskSort('new')}
              >
                最新
              </button>
              <button
                type="button"
                className={`cv-tm-sortbtn${taskSort === 'slow' ? ' is-on' : ''}`}
                aria-pressed={taskSort === 'slow'}
                title="最慢的任务在最上面（进行中的永远置顶）"
                onClick={() => setTaskSort('slow')}
              >
                最慢
              </button>
            </span>
            <span className="cv-tm-sub">
              {taskSort === 'new' ? '最新在上' : '按耗时降序'}
              {`，共 ${turns.length} 条`}
              {running ? '（● 进行中，置顶）' : ''}
            </span>
          </div>
          <div className="cv-tm-table">
            <div className="cv-tm-row cv-tm-row--head">
              <span>开始</span>
              <span>净耗时</span>
              <span>等你</span>
              <span>步</span>
              <span>工具</span>
              <span>输出</span>
            </div>
            {shownTasks.map((t) => (
              <div className={`cv-tm-row${(t as { running?: boolean }).running ? ' cv-tm-row--run' : ''}`} key={t.turnId}>
                <span title={new Date(t.startedAt).toLocaleString()}>
                  {new Date(t.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                  {(t as { running?: boolean }).running ? ' ●' : ''}
                </span>
                <span>{human(t.totalMs)}</span>
                <span className={t.waitMs > 0 ? 'cv-tm-wait' : ''}>{t.waitMs > 0 ? human(t.waitMs) : '—'}</span>
                <span>{t.steps || '—'}</span>
                <span>{t.toolCalls || '—'}</span>
                <span>{t.outputTokens ? `${Math.round(t.outputTokens / 1000)}k` : '—'}</span>
              </div>
            ))}
            {taskOrder.length > TASKS_DEFAULT && (
              <div className="cv-tm-more">
                {allTasks ? (
                  <>
                    {`已显示全部 ${fmt(taskOrder.length)} 个任务`}
                    <MoreToggle onClick={() => setAllTasks(false)} label="收起" />
                  </>
                ) : (
                  <>
                    {`还有 ${taskOrder.length - TASKS_DEFAULT} 个任务未显示（当前只列前 ${TASKS_DEFAULT} 个）`}
                    <MoreToggle onClick={() => setAllTasks(true)} label={`显示全部 ${fmt(taskOrder.length)} 个`} />
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {tmTab === 'steps' && (
        <>
          <div className="cv-tm-legendhead">
            <span className="cv-tm-title">逐步</span>
            <span className="cv-tm-sub" title="按时间倒序：最新的在最上；默认只列最近 15 步">
              {`最近 ${Math.min(log.length, 15)} 步（共 ${log.length} 步）· 最新在上`}
            </span>
          </div>
          <div className="cv-tm-table">
            <div className="cv-tm-row cv-tm-row--steps cv-tm-row--head">
              <span>时刻</span>
              <span>等首字</span>
              <span>整步</span>
              <span>速度</span>
              <span>输入</span>
              <span>输出</span>
            </div>
            {shownSteps.map((r, i) => (
              <div className="cv-tm-row cv-tm-row--steps" key={`${r.at}-${i}`}>
                <span>{new Date(r.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
                <span>{r.ttft !== undefined ? human(r.ttft) : '—'}</span>
                <span>{r.stepMs !== undefined ? human(r.stepMs) : '—'}</span>
                <span>{r.tps !== undefined ? `${r.tps} tok/s` : '—'}</span>
                <span>{`${Math.round(r.input / 1000)}k`}</span>
                <span>{r.output}</span>
              </div>
            ))}
            {log.length > STEPS_DEFAULT && (
              <div className="cv-tm-more">
                {allSteps ? (
                  <>
                    {`已显示全部 ${fmt(log.length)} 步`}
                    <MoreToggle onClick={() => setAllSteps(false)} label="收起" />
                  </>
                ) : (
                  <>
                    {`还有 ${log.length - STEPS_DEFAULT} 步未显示（当前只列最近 ${STEPS_DEFAULT} 步）`}
                    <MoreToggle onClick={() => setAllSteps(true)} label={`显示全部 ${fmt(log.length)} 步`} />
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {tmTab === 'waits' && (
        <>
          <div className="cv-tm-legendhead">
            <span className="cv-tm-title">等待明细</span>
            <span className="cv-tm-sub" title="按时间倒序：最新的在最上">
              {`共 ${waits.length} 次 · 最新在上${allWaits ? '（已显示全部）' : `（当前只列最近 ${Math.min(waits.length, WAITS_DEFAULT)} 次）`}`}
            </span>
          </div>
          <ul className="cv-tm-waits">
            {shownWaits.map((w, i) => (
              <li key={`${w.at}-${i}`}>
                <span>{new Date(w.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
                <span className="cv-tm-name">
                  {w.why === 'ask_user' ? '等你作答' : w.why === 'plan' ? '等你批准计划' : w.why === 'mount' ? '等你选文件夹' : w.why}
                </span>
                <span className="cv-tm-num">{human(w.ms)}</span>
              </li>
            ))}
            {waits.length > WAITS_DEFAULT && (
              <li className="cv-tm-more">
                {allWaits ? (
                  <>
                    {`已显示全部 ${fmt(waits.length)} 次`}
                    <MoreToggle onClick={() => setAllWaits(false)} label="收起" />
                  </>
                ) : (
                  <>
                    {`还有 ${waits.length - WAITS_DEFAULT} 次未显示（当前只列最近 ${WAITS_DEFAULT} 次）`}
                    <MoreToggle onClick={() => setAllWaits(true)} label={`显示全部 ${fmt(waits.length)} 次`} />
                  </>
                )}
              </li>
            )}
          </ul>
        </>
      )}

      {/* 口径说明默认折叠（2026-12-17 用户要求）：原来 3 段 6 行散文全摊在屏幕上，看数字的人不需要它。
          点「说明 ▾」才展开；内容一字未删。 */}
      <NoteFold label="说明" title="耗时口径说明（数据来源、其他开销、更早回合、时间带）">
      {overlap > 0 && (
        <div className="cv-tm-note">
          {`注：工具耗时与模型耗时统计区间有 ${human(overlap)} 重叠（工具执行期间模型仍在接收），环图占比已按覆盖内活跃时长裁剪，列表里的时长是各段真实值。`}
        </div>
      )}
      {spans.length > 0 && (
        <div className="cv-tm-note">
          {`工具调用 ${spans.length} 次（覆盖内 ${human(toolCovered)}），合计 ${human(toolMs)}；单次最慢 ${human(Math.max(...spans.map((s) => s.ms)))}（${
            spans.reduce((a, b) => (b.ms > a.ms ? b : a)).name
          }）。`}
        </div>
      )}
      <div className="cv-tm-note">
        {`活跃时长 ${human(activeMs)} = 各回合净耗时之和（主进程已扣掉等你回话的时间）；「等你回话」单列一行，它不是软件开销。`}
        {' '}
        {`「其他开销」= 已覆盖回合的活跃时长（${human(activeCovered)}）扣掉模型等待、模型生成、工具执行之后剩的时间，`
        + `也就是消息组装、会话落盘、进程间通信这些没被计时器单独覆盖的开销。`}
        {(activeUncovered > 0
          ? ` 「更早回合」${human(activeUncovered)}（${fmt(uncoveredTurns)} 个回合）无法再拆：这些回合的逐请求记录已被 requestLog 的 ${REQUEST_LOG_LIMIT} 条上限挤出，只报总时长、不猜里面模型与工具各占多少。`
          : '')}
        {' '}
        {`工具参数耗时、模型思考/回复的拆分：Deva 没有对应的时间戳，故不列（不是 0）。时间带只画能定位起止的段${
          dropped > 0 ? `（段太多，只画了最长的 ${fmt(bands.length)} 段，另有 ${fmt(dropped)} 段未画）` : ''
        }；「其他开销」与「更早回合」都没有起止时间，不上带子。`}
      </div>
      </NoteFold>
    </div>
  )
}

/** 「显示全部 / 收起」按钮（2026-12-16）：列表默认只显示少量，点开才全部渲染。
 *
 * 为什么要有它：原来只写一行「还有 N 条未显示」，用户看得到数字却看不到内容，
 * 想问「那 N 条去哪了都看不到」。默认仍然收起（几百条全渲染会拖慢打开面板），
 * 但必须给一个能点开的入口。 */
function MoreToggle({ onClick, label }: { onClick: () => void; label: string }): ReactElement {
  return (
    <button type="button" className="cv-tm-morebtn" onClick={onClick}>
      {label}
    </button>
  )
}

/** 毫秒时间戳 → 「19:44:34」（时间带的悬停提示用）。 */
function clockOf(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}
