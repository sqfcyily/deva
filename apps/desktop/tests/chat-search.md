# 桌面端历史消息搜索测试

在仓库根目录运行（Node.js 22、pnpm 10.8.0）。只用本地合成会话与回环测试服务，不需要账号或模型密钥。

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm --filter @deva/desktop test:chat-search:unit
pnpm build
pnpm --filter @deva/desktop test:chat-search:e2e
```

Electron 测试需要图形环境，以及 Electron 二进制文件。若安装依赖时设置了
`ELECTRON_SKIP_BINARY_DOWNLOAD=1`，可改用下方 Windows x64 解包版测试，无需运行安装程序。
`playwright-core` 仅为开发依赖，使用 Electron 自带的 Chromium。

```powershell
$out = Join-Path $env:TEMP ("deva-search-" + [guid]::NewGuid())
pnpm --filter @deva/desktop exec electron-builder --win --x64 --dir --publish never "-c.directories.output=$out"
$env:DEVA_TEST_EXE = Join-Path $out 'win-unpacked\Deva.exe'
$env:DEVA_TEST_THEME = 'dark' # 可选，默认 light
$env:DEVA_SCREENSHOTS = Join-Path $out 'screenshots' # 可选
pnpm --filter @deva/desktop test:chat-search:e2e
```

测试把解包版复制到独立临时目录，在副本中模拟安装标记以跳过便携版通知注册。测试数据和 Electron 配置目录独立于用户目录。
测试结束会清理本次生成的临时副本与样例，保留指定的构建和截图目录。

- 单元测试：字面匹配、可见文本、通知轮次、压缩记录边界、异常历史、分页和定位复核。
- Electron：在 1,000 轮对话里从最后一屏跳到第 3 轮，检查草稿、短暂高亮、快捷键、组合输入事件、分页与返回位置、筛选、插话、压缩前历史、过期结果和归档状态。测试还断言本地模拟模型收到的请求数为零。
- 手动检查：用实际输入法输入中文；在终端、设置窗口和其他编辑器中试用快捷键，检查焦点是否仍在原处；确认不同平台的键位提示和明暗主题。自动化模拟组合事件不能替代实际输入法测试。
