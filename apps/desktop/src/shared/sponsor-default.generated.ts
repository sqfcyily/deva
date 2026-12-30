/**
 * 此文件由 scripts/gen-sponsor-default.mjs 根据 sponsor/config.json 自动生成，请勿手改。
 * 修改赞助商内置中转站配置后，重新执行构建 / typecheck 或 `npm run gen:sponsor` 即可更新。
 */
import type { SponsorRelayConfig } from './sponsor'

export const BUNDLED_SPONSOR_PROVIDERS: SponsorRelayConfig[] = [
  {
    "id": "a6api",
    "name": "A6api",
    "badge": "赞助商",
    "description": "🛒 万家渠道一站比价，GPT 倍率低至 0.01，一个 Key 用全网模型 · 🛡 保真渠道假一赔十 · 🎁 每天免费 1000 万 Token",
    "accent": "#2E6BFF",
    "adapter": "openai",
    "apiHost": "https://a6api.cc/v1",
    "docUrl": "https://a6api.ai/?auth=register&aff=VErU",
    "expiresAt": "2027-01-31T15:59:59.000Z",
    "active": true,
    "pinned": true
  }
]
