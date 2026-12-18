# 桌面端会话分叉测试

以下 PowerShell 命令在仓库根目录运行。Windows x64 已用 Node.js 22.24.0、pnpm 10.8.0 和 Playwright 1.56.1 测试。

## 单元测试

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
node --test apps/desktop/tests/session-branching.test.mjs
```

单元测试使用仓库已有的 Vite 加载 TypeScript 模块。覆盖轮次边界、过期目标、工具调用配对、压缩历史、媒体、待办和状态隔离。

## Electron 端到端测试

在带桌面的环境里运行。Playwright 单独装在仓库外，使用 Electron 自带的 Chromium。

```powershell
pnpm build
$tools = Join-Path $env:TEMP ("deva-playwright-" + [guid]::NewGuid())
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
npm install --prefix "$tools" --no-save --package-lock=false playwright@1.56.1
$env:NODE_PATH = Join-Path $tools 'node_modules'
$env:DEVA_TEST_EXE = ''
node --test apps/desktop/tests/session-branching.e2e.cjs
```

默认从 `apps/desktop/out` 启动。若出现 `Electron failed to install correctly`，可在仓库根目录用 `pnpm rebuild electron` 补齐 Electron 运行时，或使用下方的解包版。

### 测试 Windows x64 解包版

在同一个 PowerShell 窗口运行，沿用上面的构建产物和 Playwright。以下命令将程序写到新的临时目录，跳过安装与发布。

```powershell
$output = Join-Path $tools 'build'
pnpm --filter @deva/desktop exec electron-builder --win --x64 --dir --publish never "-c.directories.output=$output"
$env:DEVA_TEST_EXE = Join-Path $output 'win-unpacked\Deva.exe'
$env:DEVA_SCREENSHOTS = Join-Path $tools 'screenshots'
node --test apps/desktop/tests/session-branching.e2e.cjs
```

- `DEVA_TEST_EXE` 仅用于指定本地构建的解包版。测试复制整个程序目录到临时目录，在副本里创建名为 `Uninstall Deva.exe` 的空目录作为安装标记，避开便携版的通知注册流程。
- `DEVA_SCREENSHOTS` 可选。设置后保存历史右键菜单、生成期间的列表菜单和分支导航三张截图。
- 每次启动测试都创建单独的 `deva-fork-test-*` 临时目录，隔离 `DEVA_HOME` 和 Electron 用户数据。测试使用合成会话及监听 `127.0.0.1` 随机端口的模拟模型，无需账户或 API 密钥。临时目录保留以便排查问题，解包版会额外占用一份程序目录的空间。

10 组场景共用一次测试环境并按顺序运行。测试会暂停流式回复，检查分支发给模型的实际消息，再让来源回复完成。还会重启应用检查导航和持久化，使用模拟会话检查回滚与撤销后的提案状态，并在隔离目录模拟工具结果缺失及索引写入失败。Node 的 TAP 统计包含 1 个父测试。
