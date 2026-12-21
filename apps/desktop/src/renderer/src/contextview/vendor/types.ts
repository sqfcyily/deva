/**
 * 上下文透视 —— 本目录代码派生自 bowenliang123/dsh-context v0.87.1（Apache-2.0）。
 *
 * **来源与修改（Apache-2.0 §4(b) 要求的显著标注）**
 *   · 上游：https://github.com/bowenliang123/dsh-context  commit c678ba85
 *   · 原作者：bowenliang123；许可证全文见本目录 ./LICENSE（Apache-2.0，无 NOTICE 文件）
 *   · 已修改：① 去掉宿主耦合（cordis 插件、sessionProjections 投影、`@deepseek-ai/*` 类型、
 *     插槽/席位注册）；② 样式变量 `--color-*` / `--dsw-alias-*` 换成 Deva 的 `--bg/--fg/...`
 *     与本地 `--cv-*` 色板（见 contextview.css）；③ 输入适配层：把 Deva 的
 *     `lastPromptParts` + 会话消息换成上游的 `PartsPart[]` 形状；④ token 估算改调 Deva 的
 *     `estimateTextTokens`（3.5 字符 + CJK 逐字），不用上游的 4 字符/token。
 *   · 未包含上游的 host 半（投影/路由/磁盘分片缓存）与 Fleet、洞察页、时间线等组件。
 *
 * **为什么 vendor 源码而不是装 npm 包**：上游 npm 包 `lib/client.js` 是
 * `window.__ModuleLoader__` 的闭包 CJS（DSH 浏览器专用），`lib/index.js` 是 cordis 插件，
 * 离开宿主无法 import；仓库是单包，没有可单独安装的纯函数子包。
 */

/** 估算常数：与上游同名，但**只作结构占位**，实际计算走 estimateTextTokens（见 tokens.ts）。 */
export const ROLE_OVERHEAD = 4
export const BLOCK_OVERHEAD = 4

/** 七类 token 的键（上游 `CATS` 的键集合）。 */
export type TokenCat = 'system' | 'tools' | 'user' | 'inject' | 'skill' | 'assistant' | 'tool' | 'reasoning'

/** 堆叠条 / 图例的一项。上游 `PartsPart` 同形，多保留 `raw`（未缩放的真实估算值）。 */
export interface PartsPart {
  key: string
  color: string
  value: number
  raw?: number
  label?: string
  group?: string
}

/** 压缩预留几何：条尾两段斜线 + 触发线。上游 `ContextReserve` 同形。 */
export interface ContextReserve {
  threshold: number
  headroom: number
  output: number
}
