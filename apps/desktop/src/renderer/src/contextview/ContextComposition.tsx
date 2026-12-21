/**
 * 上下文透视面板 —— 挂在会话顶部栏的「上下文透视」图标展开的面板里（见 redesign/ContextButton.tsx）。
 *
 * 数据来源（全部现成，不改主进程）：
 *   · `contextUsage`（chat:context-usage 推来的快照）：used / window / compactAt / parts 三项 / cacheRead / cacheWrite
 *   · `chat.messages`（渲染层已有）：用来把 messages 那一项拆成五类
 *
 * 这里只负责组装与展示；算法都在 vendor/ 下（每个文件头都写了派生来源与改动点）。
 */

import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { Database, Gauge } from 'lucide-react'
import { useChatState, useChatStream } from '../store/chat'
import { findActive, useModels } from '../store/models'
import { clampEffort, isToggleEffort, supportedEffortLevels, type EffortAdapter } from '../../../shared/effort'
import { REQUEST_LOG_LIMIT } from '../../../shared/limits'
import { useI18n } from '../i18n/i18n'
import { Legend, StackedBar } from './StackedBar'
import { Donut } from './Donut'
import { SliceList, type SliceRow } from './SliceList'
import { TimelineChart } from './TimelineChart'
import { ThinkingChart } from './ThinkingChart'
import type { ThinkingStep } from './vendor/thinking'
import { TimingPanel } from './TimingPanel'
import { ContextBrowser } from './ContextBrowser'
import { SessionStats } from './SessionStats'
import { ContextEvents } from './ContextEvents'
import { FileActivityCard } from './FileActivityCard'
import { CommandCard } from './CommandCard'
import { NoteFold } from './NoteFold'
import { collectCommands, collectFiles, summarize } from './session-activity'
import './activity.css'
import './layout.css'
import './thinking.css'
import { CATS, billedParts, catLabel, partsOf, reasoningSplit, totalOf } from './vendor/categories'
import { foldMessages } from './vendor/tokens'
import { reserveGeometry } from './vendor/reserve'
import { cacheHitPercent, fmt, fmtShare, occupancyPercent } from './vendor/format'
import type { PartsPart } from './vendor/types'

/** 最大输出预留：Deva 的 OUTPUT_RESERVE_UNKNOWN = 20000（与 compaction.ts 同值）。 */
const OUTPUT_RESERVE_UNKNOWN = 20_000

/**
 * 累计口径的关键常量：主进程的 requestLog 只留最近 `REQUEST_LOG_LIMIT` 条（唯一来源 shared/limits.ts）。
 * 所以「整个会话累计用量」在长会话里其实是「最近 N 次请求的累计」—— 界面上必须说清这个口径，
 * 不能让它看起来像精确的会话总量。
 */
const REQUEST_LOG_CAP = REQUEST_LOG_LIMIT

/**
 * 把「当前上下文的七类比例」锚到「累计输入总量」上（照 DSH 的 `billedParts` 的两步：
 * `officialParts` → `anchoredParts`）。
 *
 * 为什么只能这么投影：Deva 没有「整个会话累计的七类分项」这种数据。能拿到的只有
 *   ① 当前快照的七类（`counts`，就是「这一次请求时窗口里各占多少」）；
 *   ② requestLog 的逐请求 input 之和（累计计费输入）。
 * 所以拿 ① 的**相对形状**去分 ② 的**总量**，得到的是「假如这一路的结构一直如此，累计该是这么多」——
 * 是推算值、不是实测值，界面统一标 `≈`，tooltip 写明。
 *
 * 与 DSH 的一处差别：DSH 还会把输出侧（thinking / answers / toolCalls）从 output 总量里再摊一次，
 * 我们不做——Deva 没有「本轮思考多少 token、回复多少 token」的切分，硬摊就是编数。
 * 生成侧只体现在「累计总量 = 累计输入 + 累计输出」这个总数里，脚注说明。
 */
function anchorToTotal(current: Record<string, number>, target: number): Record<string, number> {
  let base = 0
  for (const c of CATS) base += Math.max(0, current[c.key] || 0)
  if (base <= 0 || target <= 0) return { ...current }
  const out: Record<string, number> = {}
  let assigned = 0
  let largest = CATS[0].key
  let largestVal = -1
  for (const c of CATS) {
    const v = Math.max(0, current[c.key] || 0)
    const share = Math.round(target * (v / base))
    out[c.key] = share
    assigned += share
    if (v > largestVal) {
      largestVal = v
      largest = c.key
    }
  }
  // 零头补给最大的一类，保证七项之和恰好等于目标总数（否则列表加起来对不上环图中心）。
  out[largest] = Math.max(0, (out[largest] ?? 0) + (target - assigned))
  return out
}

export function ContextComposition(): ReactElement | null {
  const { contextUsage, currentBinding, currentSessionId, streaming } = useChatState()
  // messages 在 ChatStream 里（每帧都可能变），不在 ChatState 里 —— 分开取。
  const { messages } = useChatStream()
  const { activeModel, providers } = useModels()
  const { t } = useI18n()
  const [hoverKey, setHoverKey] = useState<string | null>(null)
  /**
   * 「思考随步骤的增添」的数据（2026-12-17 新增）：每步的思考 token。
   * `undefined` = 还没取到（面板刚开）；[] = 取到、没有思考文本。
   * 按会话 id 取一次；会话变了重取（否则切会话后图还挂着上一个会话的数）。
   */
  const [reasoningSteps, setReasoningSteps] = useState<ThinkingStep[] | undefined>(undefined)
  const stepsFor = useRef<string>('')
  useEffect(() => {
    if (!currentSessionId) return
    if (stepsFor.current === currentSessionId) return
    stepsFor.current = currentSessionId
    setReasoningSteps(undefined)
    let alive = true
    void window.deva.chat
      .contextReasoningSteps(currentSessionId)
      .then((r) => {
        if (alive) setReasoningSteps(r.steps)
      })
      .catch(() => {
        if (alive) setReasoningSteps([])
      })
    return () => {
      alive = false
    }
  }, [currentSessionId])

  // 「这一步是会话的第几轮」（2026-12-20）：思考图的每步带全史轮次（turn）与对齐的请求时刻（at），
  // 建成 at→turn 给时间线用 —— 两张图的轮次编号才对得上（时间线原来从 1 数「最近 1000 条里的第几轮」）。
  const turnOfAt = useMemo(() => {
    const m = new Map<number, number>()
    for (const s of reasoningSteps ?? []) if (s.at !== undefined) m.set(s.at, s.turn)
    return m
  }, [reasoningSteps])

  // 「当前上下文」卡标题右侧的副标题：「模型名 (思考等级)」（照 redesign/ModelPanel.tsx:45-53 的解析方式）。
  // 本对话已选 → 否则回落「最近使用」（activeModel），与主进程 resolveModelRef 的兜底一致；
  // 档位按该模型支持的档收敛（clampEffort，与实际发送的一致）。拿不到就返回 null —— 不写假副标题。
  const modelSubtitle = useMemo(() => {
    const active = findActive(providers, currentBinding.model ?? null) ?? activeModel
    if (!active) return null
    const adapter = active.provider.adapter as EffortAdapter | undefined
    const modelId = active.model.id
    const levels = adapter && modelId ? supportedEffortLevels(adapter, modelId) : []
    // 只有「能调档」的模型才写等级：不能调的那种强行写「默认」会让人以为有得选。
    let effortText = ''
    if (adapter && modelId && levels.length > 0) {
      const lv = clampEffort(adapter, modelId, currentBinding.effort ?? 'default')
      effortText = isToggleEffort(adapter, modelId) && lv !== 'default' ? t('chat.effort.on') : t(`chat.effort.levels.${lv}`)
    }
    const name = active.model.name || active.model.id
    return effortText !== '' ? `${name} (${effortText})` : name
  }, [providers, currentBinding.model, currentBinding.effort, activeModel, t])

  // 会话活动（轮次 / 步数 / 事件 / 文件 / 命令）：四张新卡片（2026-12-15）共用这一份。
  // summarize 是标量累加（按消息对象缓存过，实测约 0.6 ms）；文件与命令的明细表只在「结构」变了时才重建
  // （流式打字不改结构，见 session-activity.ts 的 structure）。
  const activity = useMemo(() => summarize(messages, contextUsage), [messages, contextUsage])
  const detailRef = useRef<{ key: string; files: ReturnType<typeof collectFiles>; commands: ReturnType<typeof collectCommands> } | null>(null)
  const detail = useMemo(() => {
    if (detailRef.current !== null && detailRef.current.key === activity.structure) return detailRef.current
    const next = {
      key: activity.structure,
      files: collectFiles(messages, contextUsage),
      commands: collectCommands(messages, contextUsage)
    }
    detailRef.current = next
    return next
  }, [activity.structure, messages, contextUsage])

  const computed = useMemo(() => {
    if (!contextUsage || contextUsage.window <= 0) return null
    const { window, compactAt, parts } = contextUsage
    // used 在「会话还没有任何消息」时是 null（主进程的快照口径，胶囊那边同样按 null 处理）：
    // 面板里一律当 0 读，免得整块降级不显示。
    const used = contextUsage.used ?? 0

    // parts 缺失（会话从未跑过 / 旧会话没这项）时：整笔挂到系统提示词，仍能画出条但与实际不符，
    // 所以宁可不显示分项 —— 返回 null 由调用方降级。
    if (!parts) return null

    const folded = contextUsage.messageMix ? null : foldMessages(messages)
    // 优先用主进程算好的五类分项（O(1) 读字段）；只有旧会话没有 messageMix 时才退回本地遍历。
    // 这条优先顺序很重要：流式时 messages 每帧都变，本地遍历实测 4~10 ms/帧，是 renderer CPU 的主要来源之一。
    const mix = contextUsage.messageMix
    // 推理（reasoning）只算真的回传进上下文的那一部分：`reasoningSplit` 区分 billed（计入）与 aside（不计入），
    // 旧快照（没有 reasoningAside）一律按「不计入」读 —— 见 categories.ts 的 reasoningSplit。
    const foldedMix = mix
      ? { system: 0, tools: 0, user: mix.user, inject: mix.inject, skill: mix.skill, assistant: mix.assistant, tool: mix.tool, reasoning: reasoningSplit(mix).billed }
      : (folded as ReturnType<typeof foldMessages>)
    const counts = billedParts(parts, foldedMix)
    const list: PartsPart[] = partsOf(counts)
    const reserve = reserveGeometry(window, compactAt, OUTPUT_RESERVE_UNKNOWN)
    // 原样带出 contextUsage：下面画时间线要用它的 requestLog / parts / compactAt，
    // 而 computed 已经判过 null，从这里起就能安全解引用。
    //
    // **注意别在这里引用下面那个 `win`**：它由底部的 `const { ... win } = computed` 声明，
    // 而本回调在首帧就立即执行，那时 `win` 仍在 TDZ 里 —— 会抛
    // `ReferenceError: Cannot access 'win' before initialization`，界面直接白屏。
    // 实测踩过（2026-11-28）：typecheck 不报（TS 只检查同作用域，不管嵌套闭包的 TDZ），
    // 所以这里一律用 useMemo 作用域内已有的名字（`window` 那个解构值）。
    return { used, win: window, counts, list, reserve, cu: contextUsage }
  }, [contextUsage, messages])

  if (computed === null) return null
  const { used, win, counts, list, reserve, cu } = computed
  const total = totalOf(counts)
  const pct = occupancyPercent(used, win)

  // 缓存命中率（照 DSH 的 StatsTokens 标题右侧那行）：取 requestLog 的累计 cacheRead / input。
  // requestLog 最多只留最近 REQUEST_LOG_LIMIT 条（主进程上限），所以这是「最近 N 次请求」的口径 —— 标题
  // tooltip 已写明。没有任何缓存读数时为 null（不显示，不写 0% 假装测过）。
  const reqLog = cu.requestLog ?? []
  let cacheIn = 0
  let cacheRead = 0
  let outTokens = 0
  for (const r of reqLog) {
    cacheIn += r.input
    cacheRead += r.cacheRead ?? 0
    outTokens += r.output ?? 0
  }
  const cacheHit = cacheIn > 0 && cacheRead > 0 ? cacheHitPercent(cacheRead, cacheIn) : null

  // ── Token 统计卡：改成 DSH 的「整个会话累计用量」口径（2026-12-15）──
  //
  // 为什么必须改：原来这张卡的环图中心写的是「≈已用上下文」，右侧七行也是「当前窗口的七类」——
  // 与下面「当前上下文」卡的图例是**同一份八个数字摆两遍**（AGENTS.md 4.9「同一个数据在一屏里摆两遍也是 bug」）。
  // 改成累计口径后，两张卡才各说一件事：这张说「这个会话总共烧了多少」，那张说「现在窗口里占着什么」。
  //
  // 数据只有 requestLog（最近 REQUEST_LOG_LIMIT 条）能给出累计 input / output；七类分项没有累计版，
  // 所以用「当前七类的比例」摊到「累计 input」，标 ≈ 与 tooltip 写明是推算值。
  const cumulative = cacheIn > 0 ? anchorToTotal(counts, cacheIn) : null
  // 推理这一行：只有它真的进了上下文（counts.reasoning > 0，见 billedCats）才摆；
  // 不计入时（恒 0）摆出来会是一行「推理 · 0% · ≈0」，像是这一类丢了（2026-12-17）。
  const showReasoning = (counts.reasoning ?? 0) > 0
  const cumRows: SliceRow[] =
    cumulative === null
      ? []
      : CATS.filter((c) => c.key !== 'reasoning' || showReasoning).map((c) => ({
          key: c.key,
          color: c.color,
          label: catLabel(c.key),
          pct: fmtShare(cumulative[c.key], cacheIn),
          count: `≈${fmt(cumulative[c.key])}`,
          tip: `${catLabel(c.key)}：≈${fmt(cumulative[c.key])} token（按当前七类比例摊到累计计费输入的推算值）`
        }))
  const capped = reqLog.length >= REQUEST_LOG_CAP

  // 「当前上下文」卡不画环图（DSH 那张卡本来就是「大数字 + 堆叠条 + 图例」的组合），
  // 七类分项由 StackedBar 的 Legend 承载；环图那一份在 Token 统计卡里，两份已不是一个口径。

  return (
    <div className="cv-root">
      {/* 第 1 行：会话统计（轮次 / 步数 / 技能 / 事件）。内容少，占满整行。
          DSH 这一行是 StatsContext（占 3 份）+ 右侧一列（插件信息 / 推荐），我们没有后两样，故整行。 */}
      <div className="cv-cols cv-cols--wide">
        <div className="cv-card">
          <div className="cv-card-title">
            <span className="cv-card-title-text">会话统计</span>
          </div>
          <SessionStats
            summary={activity}
            fileReads={detail.files.reduce((n, f) => n + f.reads, 0)}
            fileWrites={detail.files.reduce((n, f) => n + f.writes, 0)}
            fileSearches={detail.files.reduce((n, f) => n + f.searches, 0)}
            commandRuns={detail.commands.rows.length}
            commandPrograms={detail.commands.programs}
          />
        </div>
      </div>

      {/* 第 2~3 行合并成一个「两列瀑布」（2026-12-16）。
          原来它们是两个独立的 flex 行（.cv-cols），行内两列 align-items: stretch，于是
          Token 统计（145px）被拉满到与「耗时统计」（500px）齐高，卡底下撑出 350px 假空白 ——
          不是真留白，是卡片被拉高、内容都堆在顶部（用户反馈「板块还是很长，下面都够把短卡放进去了」）。
          改成两列各装几张卡后，每张卡按自己的内容取高度，Token 统计下面紧接「当前上下文」：
            左列：Token 统计（≈145）→ 当前上下文（≈160）→ 上下文浏览器（高，内部滚动）
            右列：耗时统计（≈500）→ 上下文时间线（≈250）
          左列 ≈145+12+160+12+浏览器，右列 ≈500+12+250=762 —— 两列大致平衡，
          浏览器又吃掉了左列剩下的高度，所以两列尾部基本齐平。
          420px 以下（.cv-col 的 flex-basis 是 min(320px,100%)）自动堆成一列。
          ⚠ 列容器用 align-items: flex-start（见 layout.css 的 .cv-flow），不 stretch —— 这是治本的那一句。 */}
      <div className="cv-flow">
        <div className="cv-col cv-col--browser">
          <div className="cv-card">
            <div className="cv-card-title">
              <span className="cv-card-title-text">
                <Database size={13} aria-hidden="true" />
                Token 统计
              </span>
              {cacheHit !== null && (
                <span
                  className="cv-card-rate"
                  title={`整个会话累计的缓存读取占计费输入的比例（按最近 ${REQUEST_LOG_CAP} 次请求统计）`}
                >
                  {`缓存命中 ${cacheHit}%`}
                </span>
              )}
            </div>
            {/* 累计口径（2026-12-15 照 DSH 的 statsTokens）：环心 = 累计用量（输入+输出）。
                没有 requestLog 的旧会话（或从未跑过）时退回一句话说明，不画空环。 */}
            {cumulative === null ? (
              <div className="cv-tok-empty">本对话还没有累计用量记录（requestLog 为空；跑一轮后就有了）。</div>
            ) : (
              <>
                <div className="cv-donut-row cv-donut-row--tok">
                  <Donut
                    segments={cumRows
                      .filter((r) => cumulative[r.key] > 0)
                      .map((r) => ({ key: r.key, color: r.color, value: cumulative[r.key] }))}
                    centerTop={fmt(cacheIn + outTokens)}
                    centerSub="Token 用量"
                    size={96}
                    hoverKey={hoverKey}
                    onHoverKey={setHoverKey}
                  />
                  {/* 外面这层只为换「更小的列宽」（2026-12-16）：
                      这张卡在 820px 弹层里约 390px 宽，环图 96 + gap 后只剩约 250px，
                      按 .cv-sl 默认的 minmax(min(150px)) 只能排成 1 列 × 8 行，卡片被撑得比右侧
                      「耗时统计」高出一大截。改用 116px 的列宽下限后能排 2 列 × 4 行
                      （2×116+8=240 ≤ 250），高度砍掉近一半。
                      包一层 div 而不是给 .cv-sl 加类：SliceList 是耗时卡也在用的公共组件，
                      不动它（0 改动的公共件最省事）。 */}
                  <div className="cv-tok-sl">
                    <SliceList rows={cumRows} hoverKey={hoverKey} onHoverKey={setHoverKey} />
                  </div>
                </div>
                {/* 口径说明默认折叠（2026-12-17 用户要求）：不摊在屏幕上，点「说明 ▾」才看。 */}
                <NoteFold label="说明" title="Token 统计的口径（累计口径、七类怎么摊、为什么不拆思考/回复）">
                  <div className="cv-tok-note">
                    {`累计用量 = 最近 ${capped ? `${REQUEST_LOG_CAP} 次请求（已达 requestLog 的 ${REQUEST_LOG_CAP} 条上限，更早的请求未计入）` : `${fmt(reqLog.length)} 次请求`}的计费输入 ${fmt(cacheIn)} + 生成 ${fmt(outTokens)}。`}
                    {' '}
                    {'七类分项：Deva 没有「整个会话累计的七类分项」这项数据，所以是把当前七类的比例摊到累计输入所得的推算值（标 ≈），不是实测。'}
                    {' '}
                    {'生成侧（思考 / 回复）不单独分摊：Deva 没有「本轮思考多少 token、回复多少 token」的切分。'}
                  </div>
                </NoteFold>
              </>
            )}
          </div>

          <div className="cv-card">
            <div className="cv-card-title">
              <span className="cv-card-title-text">
                <Gauge size={13} aria-hidden="true" />
                当前上下文
              </span>
              {/* DSH 的 lc-card-sub：模型名 + 思考等级。拿不到（未选模型 / 模型已删）时不写。 */}
              {modelSubtitle !== null ? (
                <span className="cv-card-sub" title="本对话生效的模型与思考等级（与输入框模型面板同源）">
                  {modelSubtitle}
                </span>
              ) : null}
            </div>
            <div className="cv-overview-num">
              <b>{`≈${fmt(used)}`}</b>
              <span>{` / ${fmt(win)} tokens`}</span>
              <span className="cv-overview-pct">
                <b>{`${pct}%`}</b>
                上下文已用
              </span>
            </div>
            <StackedBar
              parts={list}
              max={win}
              used={used}
              height={16}
              minBand={1.5}
              hoverKey={hoverKey}
              onHoverKey={setHoverKey}
              reserve={reserve}
            />
            {/* DSH 的 Legend：堆叠条下方的图例（8×8 色块 + 类别名 + ≈token + 百分比）。
                这一份是「当前窗口」的；上面 Token 统计卡那一份是「整个会话累计」的推算值 ——
                两张卡从此各说一件事，不再是同一份数据摆两遍。 */}
            <Legend parts={list} hoverKey={hoverKey} onHoverKey={setHoverKey} />
          </div>

          {/* 浏览器放左列末尾：它是这 5 张里最高的，「吃掉剩余高度」正是它该干的活。
              七类可折叠 → 单条；默认全折叠，点开某一类才遍历消息（性能约束，见 vendor/browser.ts）。 */}
          <ContextBrowser
            counts={counts}
            toolChars={cu.toolSpecChars}
            toolText={cu.toolSpecText}
            systemText={cu.systemText}
            total={total}
            hoverKey={hoverKey}
            onHoverKey={setHoverKey}
          />
        </div>

        <div className="cv-col">
          {/* 时间账（2026-12-10 新增）：回答「这次任务花了多久、慢在哪」，
              与「占了窗口多少」是两回事（token vs 毫秒），故独立一张卡。 */}
          <TimingPanel usage={cu} streaming={streaming} />
          <TimelineChart
            log={cu.requestLog ?? []}
            real={cu.parts}
            mix={cu.messageMix}
            messages={messages}
            compactAt={cu.compactAt}
            compactions={cu.compactLog}
            turnOfAt={turnOfAt}
          />
          {/* 思考随步骤的增添（2026-12-17 新增）：与上下文时间线同格式的另一张图。
              数据源在主进程（thinking 在 p.thinking 上，渲染层看不到），按需取一次。 */}
          <ThinkingChart
            steps={reasoningSteps}
            since={
              reasoningSteps !== undefined && reasoningSteps.length > 0
                ? `含压缩前历史（共 ${reasoningSteps[reasoningSteps.length - 1].turn} 轮）`
                : undefined
            }
          />
        </div>
      </div>

      {/* 第 4 行：上下文事件 × 文件活动（两列）。 */}
      <div className="cv-cols">
        {/* 会话活动卡片（2026-12-15）：上下文窗口何时变（压缩 / 清空 / 注入）、Agent 动了哪些文件。
            两张卡照 DSH 的 events / fileCard 版式重做：标题右侧筛选 chips、条纹行、可展开的操作明细。 */}
        <ContextEvents usage={cu} messages={messages} injectFallback={activity.injects} />
        <FileActivityCard rows={detail.files} />
      </div>

      {/* 第 5 行：命令执行 —— 整行。 */}
      <div className="cv-cols cv-cols--wide">
        <CommandCard activity={detail.commands} />
      </div>

      <NoteFold label="分项口径" title="分项是怎么算的">
        <div className="cv-foot">
          分项为本地估算：系统提示词与工具定义取主进程上报的三项，后五类按消息字符比例分摊「对话消息」那一项，
          故七项之和恒等于上面的总占用量。中文按 1 字 ≈ 1 token、其余 3.5 字符 ≈ 1 token。
        </div>
      </NoteFold>
    </div>
  )
}
