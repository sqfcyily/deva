# 赞助商配置

这里放赞助商相关的公开数据，由 `pnpm sponsor:sync` 同步到 Cloudflare 手机中转的静态资源里，
供 README、客户端后续读取。

## 目录

- `config.json`：赞助商列表与展示信息
- `logos/`：赞助商 Logo（`config.json` 里的 `logo` 使用相对此目录的路径，如 `logos/tencent-cloud.svg`）

## 字段

| 字段 | 说明 |
| --- | --- |
| `version` | 配置结构版本 |
| `updatedAt` | 最后更新时间（YYYY-MM-DD） |
| `sponsors` | 赞助商数组，按展示顺序排列 |
| `sponsors[].id` | 稳定标识 |
| `sponsors[].name` | 展示名称 |
| `sponsors[].badge` | 徽标文案（如「赞助商」） |
| `sponsors[].logo` | Logo 相对路径，对应本目录下的文件 |
| `sponsors[].url` | 跳转链接（注册 / 活动 / 官网） |
| `sponsors[].description` | 简介文案 |
| `sponsors[].active` | 是否展示 |
| `sponsors[].pinned` | 是否置顶 |
| `provider` | 可选：赞助商内置中转站配置，客户端首次引导与「设置 › 模型」会将其置顶；`null` 时不显示 |
| `provider.id` | 稳定标识（字母数字、`-`、`_`） |
| `provider.name` | 服务商名称 |
| `provider.badge` | 徽标文案（默认「赞助商」） |
| `provider.description` | 引导卡简介 |
| `provider.logo` | Logo 路径（相对本目录，如 `logos/xxx.svg`；打包时会内联进客户端） |
| `provider.accent` | 品牌色（如 `#006eff`） |
| `provider.adapter` | 接口协议：`openai` / `anthropic` / `responses` |
| `provider.apiHost` | 接口地址（必须 `https://`） |
| `provider.docUrl` | 注册 / 获取密钥链接（也兼容 `url`） |
| `provider.startsAt` | 可选：生效时间（ISO 8601）；未到时间不显示 |
| `provider.expiresAt` | 可选：过期时间（ISO 8601，也兼容 `endsAt`）；到期不显示 |
| `provider.active` | 是否启用；`false` 时客户端不显示 |

示例：

```json
"provider": {
  "id": "sponsor-relay",
  "active": true,
  "name": "赞助商中转站",
  "badge": "赞助商",
  "description": "内置中转站 · 一键接入主流模型",
  "logo": "logos/example.svg",
  "accent": "#006eff",
  "adapter": "openai",
  "apiHost": "https://relay.example.com/v1",
  "docUrl": "https://relay.example.com/register?aff=deva",
  "startsAt": "2026-01-01T00:00:00+08:00",
  "expiresAt": "2027-01-01T00:00:00+08:00"
}
```

## 客户端内置与启动验证

打包 / 构建客户端时（`apps/desktop` 的 `dev`、`build`、`build:*`、`typecheck` 都会先执行
`scripts/gen-sponsor-default.mjs`），会读取本目录的 `config.json`，把 `provider` 与内联 Logo 写入
`apps/desktop/src/shared/sponsor-default.generated.ts`，作为默认集成配置随应用打包。因此客户端启动时
无需等待网络即可显示赞助商中转站。

每次启动客户端后会向远端 `https://m.deva.chat/sponsor/config.json` 验证一次：

- 远端不存在 `provider`、`active: false`、已过期（`expiresAt` 到期）或尚未生效（`startsAt` 未到）：隐藏赞助商中转站；
- 远端配置有效：使用远端配置（可更新文案 / 链接 / Logo 等）；
- 网络不好、超时或读取失败：保留打包时内置的默认配置继续显示。

修改本目录配置后，已安装用户要等下次启动验证成功才会跟随更新；新安装包需要在构建前更新配置并重新打包。

## 同步

在项目根目录执行：

```bash
pnpm relay:login     # 首次：登录 Cloudflare（浏览器里确认终端显示的验证码）
pnpm sponsor:sync    # 构建手机网页并部署中转，同时带上赞助商配置
```

赞助商文件会随现有 Cloudflare 手机中转（`apps/relay`）的静态资源一起部署，部署后可通过：

```text
https://<中转域名>/sponsor/config.json
https://<中转域名>/sponsor/logos/tencent-cloud.svg
```

读取（官方中转域名为 `https://m.deva.chat`）。新增或修改赞助商时，更新本目录文件后重新执行 `pnpm sponsor:sync` 即可。

> 注意：目前 `pnpm sponsor:sync` 会随中转一起重新构建并部署手机网页；不要只单独跑 `wrangler deploy`，
> 否则可能覆盖掉 `apps/relay/public` 里已构建好的手机页面。
