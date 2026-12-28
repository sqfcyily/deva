# 赞助商配置

这里放赞助商相关的公开数据。

## 目录

- `config.json`：赞助商内置中转站配置
- `logos/`：赞助商 Logo（`config.json` 里的 `logo` 使用相对此目录的路径，如 `logos/tencent-cloud.svg`）

## 字段

| 字段 | 说明 |
| --- | --- |
| `version` | 配置结构版本 |
| `updatedAt` | 最后更新时间（YYYY-MM-DD） |
| `provider` | 可选：赞助商内置中转站配置，客户端首次引导与「设置 › 模型」的添加下拉里提供；`null` 时不显示 |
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
