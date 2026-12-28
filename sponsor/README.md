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
