/**
 * 七类 token 的配色与顺序。**单一定义点**——堆叠条、图例、环图、右侧列表全引用这里，
 * 改一处全站一致（上游 `shared/categories.ts` 的做法，本项目照搬这条设计）。
 *
 * 与上游的差别：
 *   · 上游用 Tailwind v4 的 `var(--color-*-500)`（oklch 原值）；Deva 的 tokens.css 里没有这套，
 *     所以色值定义在 `contextview.css` 的 `--cv-cat-*` 变量里（变量名带上游的 token 名便于对照）。
 *   · 深色主题：oklch 的 L 分量在这套色里偏高（浅底上够清楚、深底上会发白），
 *     所以在 `contextview.css` 里用 `[data-theme='dark']` 覆盖同一批变量（L 抬一档、C 略降）。
 *     这里引用变量而不是写死色值 —— 否则覆盖层得在八个地方各写一遍，改完必漏。
 *
 * 派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0），已修改：色值来源与主题适配。
 */

import type { PartsPart, TokenCat } from './types'

interface CatDef {
  key: TokenCat
  /** 上游 token 名（仅供对照，不参与计算）。 */
  upstream: string
  color: string
}

export const CATS: CatDef[] = [
  // --color-indigo-500 / oklch(58.5% 0.233 277.117)
  { key: 'system', upstream: 'indigo-500', color: 'var(--cv-cat-system)' },
  // --color-amber-500 / oklch(76.9% 0.188 70.08)
  { key: 'tools', upstream: 'amber-500', color: 'var(--cv-cat-tools)' },
  // --color-green-500 / oklch(72.3% 0.219 149.579)
  { key: 'user', upstream: 'green-500', color: 'var(--cv-cat-user)' },
  // --color-purple-500 / oklch(62.7% 0.265 303.9)
  { key: 'inject', upstream: 'purple-500', color: 'var(--cv-cat-inject)' },
  // --color-orange-500 / oklch(70.5% 0.213 47.604)
  { key: 'skill', upstream: 'orange-500', color: 'var(--cv-cat-skill)' },
  // --color-blue-500 / oklch(62.3% 0.214 259.815)
  { key: 'assistant', upstream: 'blue-500', color: 'var(--cv-cat-assistant)' },
  // --color-teal-500 / oklch(70.4% 0.14 182.503)
  { key: 'tool', upstream: 'teal-500', color: 'var(--cv-cat-tool)' },
  // 推理（2026-12-10 新增，上游 dsh-context 的 reasoning 一类）：
  // 用 --color-fuchsia-500 / oklch(66.7% 0.295 322.15)。选它是因为要跟 inject 的紫色
  // （purple-500，hue 303.9）拉开差距 —— 两者都是「模型看得到但用户没直接写的字」，容易混。
  { key: 'reasoning', upstream: 'fuchsia-500', color: 'var(--cv-cat-reasoning)' }
]

export const CAT_COLOR = Object.fromEntries(CATS.map((c) => [c.key, c.color])) as Record<TokenCat, string>

/**
 * 参与「按比例分摊 messages 总量」的消息类（基础五类）。
 *
 * ⚠ **推理不在这个常量里**：它**只在真的进了上下文时**才参与分摊（2026-12-18 改）。
 *   · 默认（「轮次内保留思考」关）＝不回传思考（适配器只发 text）→ 推理不计入；
 *   · 开关开 ＋ 模型认 `reasoning_content`（DeepSeek 系）→ 轮次内的思考随请求回传、进了 prompt →
 *     这部分**计入**。判定与量化在主进程（`services/message-mix.ts` 的 `billedMixOf`），
 *     这里只按它给的 `reasoning > 0` 决定要不要把 reasoning 当第六类摊。
 * 「实际检测：进了就有，不进就没」——不再是「一律不计入」的硬编码。
 */
export const MESSAGE_CATS: readonly TokenCat[] = ['user', 'inject', 'skill', 'assistant', 'tool']

/**
 * 这一次要摊的类：基础五类 + 推理（当 `reasoning > 0`，即它真的被回传进了上下文）。
 * billedParts / 时间线都按它分摊，保证「不计入时推理那一格是空的、计入时它是正常一类」。
 */
export function billedCats(folded: Partial<Record<TokenCat, number>>): readonly TokenCat[] {
  return (folded.reasoning ?? 0) > 0 ? [...MESSAGE_CATS, 'reasoning'] : MESSAGE_CATS
}

/**
 * 读 messageMix 里「推理」的两分：`billed` = 计入上下文的（回传进 prompt 的），`aside` = 没计入的。
 * 2026-12-18 起主进程同时给 `reasoning`（billed）与 `reasoningAside`；**旧快照只有 `reasoning`（那是全部思考）
 * → 一律按「不计入」读**（旧会话里从来没有回传过）。
 */
export function reasoningSplit(mix?: { reasoning?: number; reasoningAside?: number }): { billed: number; aside: number } {
  if (!mix) return { billed: 0, aside: 0 }
  if (mix.reasoningAside === undefined) return { billed: 0, aside: Math.max(0, mix.reasoning ?? 0) }
  return { billed: Math.max(0, mix.reasoning ?? 0), aside: Math.max(0, mix.reasoningAside) }
}

/** 中文名。放这里而不是 i18n 字典，是因为它只在本目录用；要翻译再加 key。 */
export const CAT_LABEL: Record<TokenCat, string> = {
  system: '系统提示词',
  tools: '工具定义',
  user: '用户消息',
  inject: '注入内容',
  skill: '技能注入',
  assistant: '助手消息',
  tool: '工具结果',
  reasoning: '推理'
}

export function catLabel(key: string): string {
  return CAT_LABEL[key as TokenCat] ?? key
}

/**
 * 把一份「七类计数」铺成 `PartsPart[]`（堆叠条 / 图例的入参）。
 *
 * 推理这一格：**只有它真的进了上下文才摆**（`counts.reasoning > 0`，见 billedCats）。
 * 没进的时候摆一个恒 0 的「推理 0%」既不说明事、又让人以为它本该在上下文里。
 */
export function partsOf(counts: Record<TokenCat, number>): PartsPart[] {
  const showReasoning = (counts.reasoning ?? 0) > 0
  return CATS.filter((c) => c.key !== 'reasoning' || showReasoning).map((c) => ({
    key: c.key,
    color: c.color,
    value: Math.max(0, counts[c.key] || 0),
    raw: Math.max(0, counts[c.key] || 0),
    label: CAT_LABEL[c.key]
  }))
}

/**
 * **核心缩放算法**（上游 `officialParts` + `anchoredParts` 的合并简化版）。
 *
 * 为什么需要它：Deva 的 `parts` 只有三项（system / tools / messages），后五项（用户/注入/技能/
 * 助手/工具结果）没有现成数据，得从会话消息自己估。但「自己估」和「provider 回报的真实总量」
 * 必然对不上 —— 直接摆出来就是两套数、用户一眼看出矛盾。
 *
 * 做法（与上游一致）：**形状用估算、总量锚到真实**。
 *   ① system / tools 直接用 Deva 给的 `parts`（它已经是「按真实总量等比缩放过的」）；
 *   ② 五类消息按本地估算的**比例**去分 `parts.messages` 这个总数，零头补给最大的那类
 *      （否则四舍五入会少几个 token，图例加不上总数）；
 *   ③ 结果七项之和恒等于 `used`（= 真实输入总量），不会出现「分项加起来对不上」的怪账。
 *
 * @param real   Deva 的 `contextUsage.parts`（已缩放的三项）
 * @param folded 本地估出来的五类消息 token（未缩放）
 */
export function billedParts(real: { system: number; tools: number; messages: number }, folded: Record<TokenCat, number>): Record<TokenCat, number> {
  const out: Record<TokenCat, number> = {
    system: Math.max(0, real.system),
    tools: Math.max(0, real.tools),
    user: 0,
    inject: 0,
    skill: 0,
    assistant: 0,
    tool: 0,
    reasoning: 0
  }
  // 这一次要摊的类：基础五类 + 推理（只有真的进了上下文时才算它，见 billedCats）。
  const cats = billedCats(folded)
  let foldedTotal = 0
  for (const cat of cats) foldedTotal += Math.max(0, folded[cat] || 0)

  if (foldedTotal <= 0 || real.messages <= 0) {
    // 没有消息可拆（空会话 / 估算缺失）：整笔挂到 user，保证七项之和仍等于真实总量。
    out.user = Math.max(0, real.messages)
    return out
  }

  let assigned = 0
  let largest: TokenCat = 'user'
  for (const cat of cats) {
    const v = Math.max(0, folded[cat] || 0)
    const share = Math.round(real.messages * (v / foldedTotal))
    out[cat] = share
    assigned += share
    if (v > Math.max(0, folded[largest] || 0)) largest = cat
  }
  // 零头补给最大的一类：否则四舍五入会让「图例加起来」比胶囊上的数字少几 token。
  out[largest] = Math.max(0, out[largest] + (real.messages - assigned))
  return out
}

/** 七项之和（用于校验与显示「已用总量」）：推理只在它计入时（> 0）算进来。 */
export function totalOf(counts: Record<TokenCat, number>): number {
  let sum = 0
  for (const cat of MESSAGE_CATS) sum += Math.max(0, counts[cat] || 0)
  sum += Math.max(0, counts.reasoning ?? 0)
  return Math.max(0, counts.system) + Math.max(0, counts.tools) + sum
}
