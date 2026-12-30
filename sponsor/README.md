# 赞助商配置

这里放赞助商相关的公开数据。

## 目录

- `config.json`：赞助商内置中转站配置（`providers` 数组最多 3 个；兼容旧版单个 `provider` 字段）
- `logos/`：赞助商 Logo（`config.json` 里的 `logo` 使用相对此目录的路径，如 `logos/tencent-cloud.svg`）

## 字段

| 字段 | 说明 |
| --- | --- |
| `version` | 配置结构版本 |
| `updatedAt` | 最后更新时间（YYYY-MM-DD） |
| `providers` | 可选：赞助商内置中转站配置数组，按顺序最多展示前 3 个有效项，客户端首次引导与「设置 › 模型」的添加下拉里提供；空数组 / 缺省时不显示 |
| `provider` | 旧版单条字段，兼容保留：未提供 `providers` 时按它解析；同时提供时以 `providers` 为准 |
| `providers[].id` | 稳定标识（字母数字、`-`、`_`） |
| `providers[].name` | 服务商名称 |
| `providers[].badge` | 徽标文案（默认「赞助商」） |
| `providers[].description` | 引导卡简介 |
| `providers[].logo` | Logo 路径（相对本目录，如 `logos/xxx.svg`；不随安装包内置，客户端启动后经 `/sponsor/config.json` 从远端拉取） |
| `providers[].accent` | 品牌色（如 `#006eff`） |
| `providers[].adapter` | 接口协议：`openai` / `anthropic` / `responses` |
| `providers[].apiHost` | 接口地址（必须 `https://`） |
| `providers[].docUrl` | 注册 / 获取密钥链接（也兼容 `url`） |
| `providers[].startsAt` | 可选：生效时间（ISO 8601）；未到时间不显示 |
| `providers[].expiresAt` | 可选：过期时间（ISO 8601，也兼容 `endsAt`）；到期不显示 |
| `providers[].active` | 是否启用；`false` 时客户端不显示 |

示例：

```json
"providers": [
  {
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
]
```

## 本地测试多个赞助商

开发模式（未打包）下，在 Deva 数据目录（默认 `~/.deva/`）放一个 `sponsor-config.local.json`，结构同 `config.json`
（`providers` 数组最多 3 项；`logo` 可用相对此文件的路径、`https://` 地址或 data URI）。启动时会直接采用该文件、
不再请求远端配置；删除该文件即恢复正常的远端校验。打包后的应用不会读取它。
