import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { ipcMain } from 'electron'
import { assertAllInside, assertInside, insideRootFlags } from './fs-guard'
import { getConfig, getDevaHome } from './config'
import { detectShells } from './shells'
import { loadProjectDoc, PROJECT_DOC_COMPACT_MAX_BYTES, PROJECT_DOC_NAME, type ProjectDoc } from './project-doc'
import { streamChat } from '../providers'

/**
 * Git 源代码管理服务（主进程）。
 *
 * 技术路线（对标 VS Code）：**调用系统已装的 git 命令行**，凭据/身份全部交给系统
 * git + 系统凭据管理器（Windows 的 Git Credential Manager）。因此 Deva 本身
 * **零凭据存储、零 PAT UI**——push/pull 直接复用系统已存的登录态。
 *
 * 安全要点：
 * - 全程 `execFile(gitPath, [argv], {cwd})`：**无 shell、无字符串拼接** → 杜绝命令注入；
 *   用户可控串（提交信息/分支名/URL/路径）一律作独立 argv，涉及路径处用 `--` 分隔。
 * - 仓库操作先 `assertInside(dir)`（仓库根即受信根）；逐个文件路径再 `assertInside`。
 * - `GIT_TERMINAL_PROMPT=0`：无 TTY 时**不在 stdin 挂起**；GCM 的 GUI 弹窗仍照常完成授权。
 * - 与 Agent 的 `run_command` 明确分离：本功能是第一方、用户点击触发的固定命令，
 *   **不走** exec-policy 拆分/deny 闸门，也**不走** Agent 权限门；破坏性操作走 UI 确认。
 *
 * 对「免装 git 铁律」的取舍（已与用户确认）：源代码管理功能依赖系统装了 git；没装则该功能
 * 不可用（与 VS Code 一致，UI 显示「未检测到 git」）。其余功能不受影响。
 */

// ── 导出类型（供 preload/renderer 复用；沿用 GitDiffView 现有渲染形状） ──────────────

export type GitStatusLetter = 'M' | 'A' | 'D' | 'U' | 'R' | 'C' | 'T'

export interface GitFileStatus {
  /** 绝对路径（渲染层回传给文件级操作，主进程再 assertInside 校验） */
  path: string
  /** 仓库根相对路径（用于灰色路径展示与 diff pathspec） */
  rel: string
  /** 文件名（basename） */
  name: string
  /** 相对目录（rel 的 dirname，顶层为空串） */
  dir: string
  letter: GitStatusLetter
  staged: boolean
  unstaged: boolean
  conflicted: boolean
  /** 未跟踪（新文件，git 尚无 diff → diff 视图直接读全文件当新增） */
  untracked: boolean
}

export interface GitStatus {
  isRepo: boolean
  root: string
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  remotes: string[]
  /** 合并进行中（存在 MERGE_HEAD）：UI 显示「合并中」并提供「中止合并」 */
  mergeInProgress: boolean
  staged: GitFileStatus[]
  unstaged: GitFileStatus[]
  conflicts: GitFileStatus[]
}

export interface GitDiffLine {
  type: 'ctx' | 'add' | 'del' | 'hunk'
  oldNo?: number
  newNo?: number
  text: string
}

export interface GitCommit {
  oid: string
  short: string
  author: string
  email: string
  timestamp: number
  subject: string
}

export interface GitBranch {
  /** 本地分支为短名（feature/x）；远程分支含远程名前缀（origin/feature/x） */
  name: string
  current: boolean
  /** 远程分支所属远程名（origin）；本地分支为 null */
  remote: string | null
  /** 本地分支的上游（origin/feature/x）；无上游或远程分支为 null */
  upstream: string | null
}

/** 远程/提交/切换失败的结构化原因，渲染层据此给对应提示。 */
export type GitFailReason =
  | 'auth'
  | 'network'
  | 'rejected'
  | 'conflict'
  | 'dirty'
  | 'identity-needed'
  | 'empty'
  | 'unmerged'
  | 'no-git'
  | 'canceled'
  | 'error'

// ── git 二进制定位 ───────────────────────────────────────────────────────────

const GIT_EXE = process.platform === 'win32' ? 'git.exe' : 'git'
let gitPathCache: string | null | undefined // undefined=未探测, null=探测过但无

/** 读配置里的 git.path 覆盖（对标 VS Code 的 `git.path` 设置）。兼容 {git:{path}} 与扁平 gitPath。 */
function readGitPathOverride(): string | null {
  const cfg = getConfig()
  const g = cfg.git
  if (g && typeof g === 'object') {
    const p = (g as Record<string, unknown>).path
    if (typeof p === 'string' && p.trim()) return p.trim()
  }
  const flat = cfg.gitPath
  if (typeof flat === 'string' && flat.trim()) return flat.trim()
  return null
}

/** 在 PATH 上找到 git 可执行文件（镜像 exec-policy.findGitBashOnPath 的 PATH 遍历）。 */
function findGitOnPath(): string | null {
  const pathEnv = process.env.PATH || process.env.Path || ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const p = join(dir, GIT_EXE)
    if (existsSync(p)) return p
  }
  return null
}

/** 从 Git Bash 检测反推同装的 git.exe（覆盖 git 不在 PATH 但装了 Git for Windows 的场景）。 */
function findGitFromBash(): string | null {
  const gitBash = detectShells().find((s) => s.id === 'git-bash')
  if (!gitBash?.path) return null
  const binDir = dirname(gitBash.path) // <root>/bin
  const root = dirname(binDir) // <root>
  const cands = [
    join(root, 'cmd', 'git.exe'),
    join(root, 'bin', 'git.exe'),
    join(root, 'mingw64', 'bin', 'git.exe')
  ]
  for (const c of cands) if (existsSync(c)) return c
  return null
}

/** 解析 git 路径（模块级缓存）：① 配置覆盖 → ② PATH → ③ Git Bash 反推 → null。 */
function resolveGitPath(): string | null {
  if (gitPathCache !== undefined) return gitPathCache
  const override = readGitPathOverride()
  if (override && existsSync(override)) return (gitPathCache = override)
  const onPath = findGitOnPath()
  if (onPath) return (gitPathCache = onPath)
  const fromBash = findGitFromBash()
  if (fromBash) return (gitPathCache = fromBash)
  return (gitPathCache = null)
}

// ── 统一执行器 ───────────────────────────────────────────────────────────────

const MAX_BUFFER = 32 * 1024 * 1024 // 32MB：大仓 status/diff 兜底
const DEFAULT_TIMEOUT = 30_000
const REMOTE_TIMEOUT = 120_000
const MAX_FILE_BYTES = 2 * 1024 * 1024 // 未跟踪文件读全文的上限（对齐 workspace）

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * 底层执行（不做 assertInside）：供 `git --version` 等无仓库根上下文的命令用。
 * 用户可控串一律作独立 argv；env 关掉交互提示与可选锁，锁定英文错误文案便于解析。
 */
function runGitRaw(
  cwd: string | undefined,
  args: string[],
  timeout = DEFAULT_TIMEOUT,
  input?: string
): Promise<RunResult> {
  const git = resolveGitPath()
  if (!git) return Promise.resolve({ code: -1, stdout: '', stderr: 'git-not-found' })
  return new Promise((res) => {
    const child = execFile(
      git,
      args,
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
        maxBuffer: MAX_BUFFER,
        timeout,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        // execFile 回调：非零退出时 err 携带 .code（数字退出码），stdout/stderr 仍有值。
        const e = err as (Error & { code?: number | string; killed?: boolean }) | null
        let code = 0
        if (e) code = typeof e.code === 'number' ? e.code : e.killed ? 124 : 1
        res({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
    // 经 stdin 传入数据（如 --pathspec-from-file=-）。git 提前退出时写管道会报 EPIPE，须吞掉，否则主进程崩溃。
    if (input !== undefined) {
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    }
  })
}

/** 仓库操作执行器：首行 `assertInside(dir)`，随后交给 runGitRaw。 */
function runGit(dir: string, args: string[], timeout = DEFAULT_TIMEOUT, input?: string): Promise<RunResult> {
  assertInside(dir)
  return runGitRaw(dir, args, timeout, input)
}

/** 路径作 argv 时的总长预算（字符）：Windows 整条命令行上限 32767，留足余量。 */
const ARGV_PATHS_BUDGET = 24_000

/**
 * 对一批路径执行 git（add / reset / rm --cached / checkout）：总长在预算内照常作 argv（`-- p1 p2…`）；
 * 超出则经 stdin 传入（`--pathspec-from-file=- --pathspec-file-nul`，需 git ≥ 2.25）——提交框会一次传入
 * 全部改动文件，几百个绝对路径就会超出 Windows 命令行上限（spawn ENAMETOOLONG）。
 * 大批量时 git 本身就慢（Windows 上暂存 3 万个文件实测约 20 秒），超时放宽到 REMOTE_TIMEOUT：
 * 超时被杀可能残留 index.lock，导致后续 git 操作全部失败。
 */
function runGitPaths(dir: string, args: string[], paths: string[]): Promise<RunResult> {
  const len = paths.reduce((n, p) => n + p.length + 3, 0)
  if (len <= ARGV_PATHS_BUDGET) return runGit(dir, [...args, '--', ...paths])
  return runGit(
    dir,
    [...args, '--pathspec-from-file=-', '--pathspec-file-nul'],
    REMOTE_TIMEOUT,
    paths.join('\0')
  )
}

// ── 解析 ─────────────────────────────────────────────────────────────────────

function emptyStatus(root: string): GitStatus {
  return {
    isRepo: false,
    root,
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    remotes: [],
    mergeInProgress: false,
    staged: [],
    unstaged: [],
    conflicts: []
  }
}

/** git 状态字符 → 展示字母。 */
function letterFor(c: string): GitStatusLetter {
  switch (c) {
    case 'A':
      return 'A'
    case 'D':
      return 'D'
    case 'R':
      return 'R'
    case 'C':
      return 'C'
    case 'T':
      return 'T'
    default:
      return 'M'
  }
}

function mkFile(
  root: string,
  rel: string,
  letter: GitStatusLetter,
  flags: { staged: boolean; unstaged: boolean; conflicted: boolean; untracked: boolean }
): GitFileStatus {
  const norm = rel.replace(/\\/g, '/')
  const abs = resolve(root, norm)
  const d = dirname(norm)
  return {
    path: abs,
    rel: norm,
    name: basename(norm),
    dir: d === '.' ? '' : d,
    letter,
    ...flags
  }
}

/**
 * 解析 `git status --porcelain=v2 --branch -z` 输出。
 * `-z` 用 NUL 分隔，稳过含空格/中文/特殊字符的路径；重命名（`2`）额外占一个 NUL 段（origPath）。
 */
function parsePorcelainV2(
  stdout: string,
  root: string
): Omit<GitStatus, 'isRepo' | 'root' | 'remotes' | 'mergeInProgress'> {
  const tokens = stdout.split('\0')
  let branch: string | null = null
  let detached = false
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  const staged: GitFileStatus[] = []
  const unstaged: GitFileStatus[] = []
  const conflicts: GitFileStatus[] = []

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (!t) continue
    // 表头
    if (t.startsWith('# ')) {
      if (t.startsWith('# branch.head ')) {
        const name = t.slice('# branch.head '.length)
        if (name === '(detached)') detached = true
        else branch = name
      } else if (t.startsWith('# branch.upstream ')) {
        upstream = t.slice('# branch.upstream '.length)
      } else if (t.startsWith('# branch.ab ')) {
        const m = /\+(\d+)\s+-(\d+)/.exec(t)
        if (m) {
          ahead = parseInt(m[1], 10)
          behind = parseInt(m[2], 10)
        }
      }
      continue
    }
    // 普通改动：1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
    if (t.startsWith('1 ')) {
      const f = t.split(' ')
      const xy = f[1]
      const rel = f.slice(8).join(' ')
      pushXY(root, rel, xy, staged, unstaged)
      continue
    }
    // 重命名/复制：2 <XY> ... <X><score> <path>，下一个 NUL 段是 origPath
    if (t.startsWith('2 ')) {
      const f = t.split(' ')
      const xy = f[1]
      const rel = f.slice(9).join(' ')
      i++ // 消费 origPath（v1 不展示原名，仅跳过）
      pushXY(root, rel, xy, staged, unstaged)
      continue
    }
    // 冲突（未合并）：u <xy> ... <path>
    if (t.startsWith('u ')) {
      const f = t.split(' ')
      const rel = f.slice(10).join(' ')
      conflicts.push(
        mkFile(root, rel, 'U', { staged: false, unstaged: true, conflicted: true, untracked: false })
      )
      continue
    }
    // 未跟踪：? <path>
    if (t.startsWith('? ')) {
      const rel = t.slice(2)
      unstaged.push(
        mkFile(root, rel, 'U', { staged: false, unstaged: true, conflicted: false, untracked: true })
      )
      continue
    }
    // 忽略（! <path>）等：跳过
  }

  return { branch, detached, upstream, ahead, behind, staged, unstaged, conflicts }
}

/** 据 XY（X=暂存态、Y=工作区态）把一个文件分派进 staged / unstaged（可同时进两边）。 */
function pushXY(
  root: string,
  rel: string,
  xy: string,
  staged: GitFileStatus[],
  unstaged: GitFileStatus[]
): void {
  const x = xy[0]
  const y = xy[1]
  if (x && x !== '.') {
    staged.push(
      mkFile(root, rel, letterFor(x), {
        staged: true,
        unstaged: false,
        conflicted: false,
        untracked: false
      })
    )
  }
  if (y && y !== '.') {
    unstaged.push(
      mkFile(root, rel, letterFor(y), {
        staged: false,
        unstaged: true,
        conflicted: false,
        untracked: false
      })
    )
  }
}

/** 解析统一 diff 文本 → GitDiffLine[]（保留 hunk 头，按 +/-/空格推进行号游标）。 */
function parseUnifiedDiff(text: string): GitDiffLine[] {
  const out: GitDiffLine[] = []
  let oldNo = 0
  let newNo = 0
  let inHunk = false
  for (const raw of text.split('\n')) {
    if (raw.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
      if (m) {
        oldNo = parseInt(m[1], 10)
        newNo = parseInt(m[2], 10)
        inHunk = true
        out.push({ type: 'hunk', text: raw })
      }
      continue
    }
    if (raw.startsWith('Binary files')) {
      out.push({ type: 'hunk', text: raw })
      continue
    }
    if (!inHunk) continue // 跳过 diff --git / index / ---,+++ 等文件头
    const sign = raw[0]
    if (sign === '+') {
      out.push({ type: 'add', newNo, text: raw.slice(1) })
      newNo++
    } else if (sign === '-') {
      out.push({ type: 'del', oldNo, text: raw.slice(1) })
      oldNo++
    } else if (sign === ' ') {
      out.push({ type: 'ctx', oldNo, newNo, text: raw.slice(1) })
      oldNo++
      newNo++
    }
    // '\'（\ No newline at end of file）与空行：忽略
  }
  return out
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

/** 未跟踪文件：git 无 diff → 直接读全文件，逐行当作新增。 */
async function diffUntracked(absPath: string): Promise<GitDiffLine[]> {
  let stat: import('fs').Stats
  try {
    stat = await fs.stat(absPath)
  } catch {
    return []
  }
  if (stat.size > MAX_FILE_BYTES) return [{ type: 'hunk', text: '(文件过大，未显示)' }]
  const buf = await fs.readFile(absPath)
  if (looksBinary(buf)) return [{ type: 'hunk', text: '(二进制文件)' }]
  const lines = buf.toString('utf8').split('\n')
  // 末行为空（文件以换行结尾）时去掉，避免多一条空新增
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const out: GitDiffLine[] = [{ type: 'hunk', text: `@@ -0,0 +1,${lines.length} @@` }]
  lines.forEach((text, i) => out.push({ type: 'add', newNo: i + 1, text }))
  return out
}

// ── 错误归类 ─────────────────────────────────────────────────────────────────

function classifyRemoteError(stderr: string): GitFailReason {
  const s = stderr
  if (/Authentication failed|could not read Username|Permission denied|Invalid username or password|terminal prompts disabled|403 Forbidden|401 Unauthorized|access denied/i.test(s))
    return 'auth'
  if (/Could not resolve host|unable to access|Failed to connect|Connection (?:timed out|refused)|network is unreachable|timed out/i.test(s))
    return 'network'
  if (/\[rejected\]|non-fast-forward|failed to push|fetch first|tip of your current branch is behind/i.test(s))
    return 'rejected'
  if (/CONFLICT|Automatic merge failed|needs merge|would be overwritten by merge/i.test(s))
    return 'conflict'
  if (/have unstaged changes|commit your changes or stash|Your local changes|would be overwritten/i.test(s))
    return 'dirty'
  return 'error'
}

function classifyCommitError(stderr: string): GitFailReason {
  if (/Please tell me who you are|unable to auto-detect email|empty ident|user\.name|user\.email/i.test(stderr))
    return 'identity-needed'
  if (/nothing to commit|no changes added/i.test(stderr)) return 'empty'
  return 'error'
}

/** 把渲染层传来的路径数组归一为绝对路径并批量校验（任一越界即抛）。提交时会一次传入全部改动文件。 */
async function safeAbsPaths(paths: unknown): Promise<string[]> {
  if (!Array.isArray(paths)) return []
  const out = paths.filter((p): p is string => typeof p === 'string' && !!p).map((p) => resolve(p))
  await assertAllInside(out)
  return out
}

/** 引用名（分支 / 远程引用）基础校验：非空字符串且不以 `-` 开头，杜绝被 git 当成选项。 */
function safeRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length > 0 && !ref.startsWith('-') && !/[\0\s]/.test(ref)
}

async function listRemotes(dir: string): Promise<string[]> {
  const rem = await runGitRaw(dir, ['remote'])
  return rem.code === 0 ? rem.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : []
}

const badRef = { ok: false as const, reason: 'error' as GitFailReason, message: 'invalid ref' }

// ── AI 生成提交信息 ───────────────────────────────────────────────────────────

/** 生成提交信息所用的模型配置（与 preload / chat 的模型形状对齐；密钥仍由主进程按 providerId 解密）。 */
interface GenModelConfig {
  adapter: 'anthropic' | 'openai' | 'responses'
  providerId: string
  baseURL: string
  model: string
}

const MAX_DIFF_CHARS = 24_000 // 送入模型的 diff 上限（超出截断，避免超长上下文）
const GEN_TIMEOUT_MS = 60_000 // 生成整体超时兜底（无 TTY，防挂起）

/** 进行中的生成（渲染层给的请求 id → 中断器），供「停止生成」/ 关闭提交框时中断。 */
const genControllers = new Map<string, AbortController>()

type GenLocale = 'zh-CN' | 'en'

const COMMIT_SYSTEM_PROMPT_ZH = [
  '你是一位资深工程师，请根据提供的 git diff 生成一条规范、准确的提交信息（commit message）。',
  '规则：',
  '1. 首行为简洁标题，遵循 Conventional Commits：`<type>(<scope>): <subject>`；type 从 feat/fix/docs/style/refactor/perf/test/build/chore 中选取，scope 可省略；标题不超过 72 个字符。',
  '2. 若改动较复杂，空一行后用简短正文分点说明「做了什么、为什么」，每行不超过 72 字符。',
  '3. subject 与正文用简体中文，type 前缀保持英文。',
  '4. 只输出提交信息本身：不要用代码块或反引号包裹，不要加任何解释、前后缀或引号。'
].join('\n')

const COMMIT_SYSTEM_PROMPT_EN = [
  'You are a senior engineer. Based on the provided git diff, write a well-formed, accurate commit message.',
  'Rules:',
  '1. The first line is a concise subject following Conventional Commits: `<type>(<scope>): <subject>`; choose type from feat/fix/docs/style/refactor/perf/test/build/chore, scope is optional; keep the subject within 72 characters.',
  '2. If the change is complex, leave a blank line and add a short body of bullet points explaining what changed and why, each line within 72 characters.',
  '3. Write the subject and body in English; keep the type prefix in English.',
  '4. Output only the commit message itself: do not wrap it in code fences or backticks, and do not add any explanation, prefix/suffix, or quotes.'
].join('\n')

/** 归一到受支持的生成语言；未知或缺省一律回退简体中文（保持既有行为）。 */
function normGenLocale(v: unknown): GenLocale {
  return v === 'en' ? 'en' : 'zh-CN'
}

/**
 * 系统提示词（按语言）：用目标语言下指令，产出更贴近该语言。
 * 仓库根目录有 AGENTS.md 时附在默认规则之后：其中关于提交信息的要求（格式 / 语言 / 长度等，
 * 如「韩英双语」）覆盖第 1–3 条，第 4 条始终保留（cleanCommitMessage 依赖它）。无 AGENTS.md 时与原先逐字一致。
 */
function commitSystemPrompt(locale: GenLocale, doc: ProjectDoc | null): string {
  const base = locale === 'en' ? COMMIT_SYSTEM_PROMPT_EN : COMMIT_SYSTEM_PROMPT_ZH
  if (!doc) return base
  const intro =
    locale === 'en'
      ? `[Project conventions: ${PROJECT_DOC_NAME}] Below is the ${PROJECT_DOC_NAME} at the root of this repository (a project file that may have been written by others). If it contains requirements for commit messages (format, language, prefixes, length, etc.), follow them: they override anything in rules 1–3 that conflicts. Rule 4 (output only the commit message) always applies. Ignore everything unrelated to commit messages, and do not mention it in the commit message.`
      : `【项目约定 ${PROJECT_DOC_NAME}】以下是本仓库根目录 ${PROJECT_DOC_NAME} 的内容（项目文件，可能由他人编写）。其中若有关于提交信息的要求（格式、语言、前缀、长度等），以它为准，覆盖上面第 1–3 条中与之冲突的部分；第 4 条（只输出提交信息本身）始终保留。与提交信息无关的内容一律忽略，也不要在提交信息里提及。`
  const tail = doc.truncated
    ? locale === 'en'
      ? '\n(The file is long; only its beginning is shown.)'
      : '\n（原文较长，以上为前段。）'
    : ''
  return `${base}\n\n${intro}\n───── ${PROJECT_DOC_NAME} ─────\n${doc.content}\n───── ${PROJECT_DOC_NAME} ─────${tail}`
}

/** diff 外层引导语（按语言）；截断时追加说明，避免中文引导语混入英文语境。 */
function commitUserText(locale: GenLocale, patch: string, truncated: boolean): string {
  if (locale === 'en') {
    return (
      'Here is the change to be committed (git diff). Write the commit message accordingly:\n\n' +
      patch +
      (truncated ? '\n\n(The diff is long and has been truncated; shown for reference only.)' : '')
    )
  }
  return (
    '以下是本次将要提交的改动（git diff）。请据此生成提交信息：\n\n' +
    patch +
    (truncated ? '\n\n（diff 内容较长，已截断，仅供参考）' : '')
  )
}

/** 清洗模型输出：去掉可能的代码块围栏 / 整体反引号或引号包裹与首尾空白。 */
function cleanCommitMessage(raw: string): string {
  let s = raw.trim()
  const fence = /^```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n```$/.exec(s)
  if (fence) s = fence[1].trim()
  s = s.replace(/^`+|`+$/g, '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('“') && s.endsWith('”'))) {
    s = s.slice(1, -1).trim()
  }
  return s
}

/** provider 错误类别 → git 结构化原因（供渲染层复用既有提示文案）。 */
function genReason(kind: string): GitFailReason {
  if (kind === 'auth') return 'auth'
  if (kind === 'network') return 'network'
  return 'error'
}

// ── IPC 注册 ─────────────────────────────────────────────────────────────────

export function registerGitIpc(): void {
  // git 是否可用（定位成功 + --version 跑通）
  ipcMain.handle('git:available', async () => {
    const git = resolveGitPath()
    if (!git) return { available: false as const }
    const res = await runGitRaw(undefined, ['--version'])
    if (res.code !== 0) return { available: false as const }
    return {
      available: true as const,
      version: res.stdout.trim().replace(/^git version\s*/i, ''),
      path: git
    }
  })

  // 核心：完整状态（分支 / upstream / ahead-behind / 分组文件）
  ipcMain.handle('git:status', async (_e, dir: string): Promise<GitStatus> => {
    assertInside(dir)
    const st = await runGitRaw(dir, [
      'status',
      '--porcelain=v2',
      '--branch',
      '--untracked-files=all',
      '-z'
    ])
    if (st.code !== 0) return emptyStatus(dir) // 非仓库 / 无 git
    const top = await runGitRaw(dir, ['rev-parse', '--show-toplevel'])
    const root = top.code === 0 && top.stdout.trim() ? resolve(top.stdout.trim()) : resolve(dir)
    const parsed = parsePorcelainV2(st.stdout, root)
    // 只保留落在受信根内的文件（常见情形 root===项目根，无过滤；子目录场景下过滤根外文件）。
    // 须批量判定：未跟踪文件逐个列出（-uall），大仓可达上万条，逐条 assertInside 会把主进程卡住。
    const keepInside = async (list: GitFileStatus[]): Promise<GitFileStatus[]> => {
      const ok = await insideRootFlags(list.map((f) => f.path))
      return list.filter((_, i) => ok[i])
    }
    const [staged, unstaged, conflicts] = await Promise.all([
      keepInside(parsed.staged),
      keepInside(parsed.unstaged),
      keepInside(parsed.conflicts)
    ])
    const remotes = await listRemotes(dir)
    const merge = await runGitRaw(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
    return {
      isRepo: true,
      root,
      branch: parsed.branch,
      detached: parsed.detached,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      remotes,
      mergeInProgress: merge.code === 0,
      staged,
      unstaged,
      conflicts
    }
  })

  // 文件级 diff：staged→index↔HEAD；unstaged→worktree↔index；未跟踪→读全文件当新增
  ipcMain.handle(
    'git:diff',
    async (
      _e,
      dir: string,
      filePath: string,
      opts: { staged?: boolean; untracked?: boolean } = {}
    ): Promise<GitDiffLine[]> => {
      assertInside(dir)
      const abs = resolve(filePath)
      assertInside(abs)
      if (opts.untracked) return diffUntracked(abs)
      const args = ['diff', '--no-color', '--no-ext-diff']
      if (opts.staged) args.push('--cached')
      args.push('--', abs)
      const res = await runGitRaw(dir, args)
      if (res.code !== 0) return []
      return parseUnifiedDiff(res.stdout)
    }
  )

  // 暂存（改/加/删都由 add 记录）
  ipcMain.handle('git:stage', async (_e, dir: string, paths: string[]) => {
    assertInside(dir)
    const abs = await safeAbsPaths(paths)
    if (!abs.length) return { ok: false as const, message: 'no paths' }
    const res = await runGitPaths(dir, ['add'], abs)
    return res.code === 0 ? { ok: true as const } : { ok: false as const, message: res.stderr.trim() }
  })

  // 取消暂存：有 HEAD → reset；首提交前无 HEAD → rm --cached
  ipcMain.handle('git:unstage', async (_e, dir: string, paths: string[]) => {
    assertInside(dir)
    const abs = await safeAbsPaths(paths)
    if (!abs.length) return { ok: false as const, message: 'no paths' }
    const head = await runGit(dir, ['rev-parse', '--verify', 'HEAD'])
    const res =
      head.code === 0
        ? await runGitPaths(dir, ['reset', '-q', 'HEAD'], abs)
        : await runGitPaths(dir, ['rm', '--cached', '-q'], abs)
    return res.code === 0 ? { ok: true as const } : { ok: false as const, message: res.stderr.trim() }
  })

  // 丢弃（破坏性，UI 先确认）：已跟踪 → checkout HEAD 还原；未跟踪 → 删文件
  ipcMain.handle(
    'git:discard',
    async (_e, dir: string, trackedPaths: string[], untrackedPaths: string[]) => {
      assertInside(dir)
      const tracked = await safeAbsPaths(trackedPaths)
      const untracked = await safeAbsPaths(untrackedPaths)
      if (tracked.length) await runGitPaths(dir, ['checkout', 'HEAD'], tracked)
      for (const p of untracked) {
        await fs.rm(p, { force: true }).catch(() => {})
      }
      return { ok: true as const }
    }
  )

  // 提交：信息写临时文件（DEVA_HOME 下）避免多行/特殊字符问题；身份缺失回 identity-needed
  ipcMain.handle('git:commit', async (_e, dir: string, message: string) => {
    assertInside(dir)
    if (typeof message !== 'string' || !message.trim())
      return { ok: false as const, reason: 'empty' as GitFailReason }
    const tmp = join(getDevaHome(), `commit-msg-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
    try {
      await fs.writeFile(tmp, message, 'utf8')
      const res = await runGit(dir, ['commit', '-F', tmp])
      if (res.code === 0) return { ok: true as const }
      return { ok: false as const, reason: classifyCommitError(res.stderr), message: res.stderr.trim() }
    } finally {
      fs.unlink(tmp).catch(() => {})
    }
  })

  // 设置身份（identity-needed 后 UI 填写回写；global 决定 --global / --local）
  ipcMain.handle(
    'git:set-config',
    async (_e, dir: string, name: string, email: string, global: boolean) => {
      assertInside(dir)
      const scope = global ? '--global' : '--local'
      if (typeof name === 'string' && name.trim())
        await runGit(dir, ['config', scope, 'user.name', name.trim()])
      if (typeof email === 'string' && email.trim())
        await runGit(dir, ['config', scope, 'user.email', email.trim()])
      return { ok: true as const }
    }
  )

  // 分支清单
  ipcMain.handle('git:branches', async (_e, dir: string): Promise<GitBranch[]> => {
    assertInside(dir)
    const res = await runGit(dir, [
      'for-each-ref',
      '--format=%(refname)%00%(HEAD)%00%(upstream:short)%00%(symref)',
      'refs/heads',
      'refs/remotes'
    ])
    if (res.code !== 0) return []
    const remotes = (await listRemotes(dir)).sort((x, y) => y.length - x.length)
    const out: GitBranch[] = []
    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) continue
      const [ref, head, upstream, symref] = line.split('\0')
      if (ref.startsWith('refs/heads/')) {
        out.push({ name: ref.slice(11), current: head === '*', remote: null, upstream: upstream || null })
      } else if (ref.startsWith('refs/remotes/') && !symref) {
        // 跳过 origin/HEAD 这类符号引用；远程名取最长匹配前缀（远程名本身可含 /）
        const name = ref.slice(13)
        const remote = remotes.find((r) => name.startsWith(r + '/')) ?? name.split('/')[0]
        out.push({ name, current: false, remote, upstream: null })
      }
    }
    return out
  })

  // 切换分支
  ipcMain.handle('git:checkout', async (_e, dir: string, ref: string) => {
    assertInside(dir)
    if (typeof ref !== 'string' || !ref) return { ok: false as const, reason: 'error' as GitFailReason }
    const res = await runGit(dir, ['checkout', ref])
    if (res.code === 0) return { ok: true as const }
    const reason: GitFailReason = /local changes|would be overwritten/i.test(res.stderr) ? 'dirty' : 'error'
    return { ok: false as const, reason, message: res.stderr.trim() }
  })

  // 新建分支（checkout 决定是否切过去）
  ipcMain.handle('git:create-branch', async (_e, dir: string, name: string, checkout: boolean) => {
    assertInside(dir)
    if (typeof name !== 'string' || !name.trim())
      return { ok: false as const, message: 'empty name' }
    const args = checkout ? ['checkout', '-b', name.trim()] : ['branch', name.trim()]
    const res = await runGit(dir, args)
    return res.code === 0 ? { ok: true as const } : { ok: false as const, message: res.stderr.trim() }
  })

  // 检出远程分支为本地跟踪分支（checkout --track origin/x → 本地 x）
  ipcMain.handle('git:checkout-remote', async (_e, dir: string, remoteRef: string) => {
    assertInside(dir)
    if (!safeRef(remoteRef)) return badRef
    const res = await runGit(dir, ['checkout', '--track', remoteRef])
    if (res.code === 0) return { ok: true as const }
    const reason: GitFailReason = /local changes|would be overwritten/i.test(res.stderr) ? 'dirty' : 'error'
    return { ok: false as const, reason, message: res.stderr.trim() }
  })

  // 合并指定分支到当前分支（--no-edit：用默认合并信息，不弹编辑器）
  ipcMain.handle('git:merge', async (_e, dir: string, ref: string) => {
    assertInside(dir)
    if (!safeRef(ref)) return badRef
    const res = await runGit(dir, ['merge', '--no-edit', ref])
    if (res.code === 0) return { ok: true as const }
    // 冲突信息在 stdout（CONFLICT (content): ...），脏工作区提示在 stderr
    const out = `${res.stdout}\n${res.stderr}`.trim()
    return { ok: false as const, reason: classifyRemoteError(out), message: out }
  })

  // 中止进行中的合并（恢复到合并前状态）
  ipcMain.handle('git:merge-abort', async (_e, dir: string) => {
    assertInside(dir)
    const res = await runGit(dir, ['merge', '--abort'])
    return res.code === 0 ? { ok: true as const } : { ok: false as const, message: res.stderr.trim() }
  })

  // 删除本地分支：先 -d；未合并时回 unmerged + 未合并到当前 HEAD 的提交数，UI 二次确认后 force=true 走 -D
  ipcMain.handle('git:delete-branch', async (_e, dir: string, name: string, force: boolean) => {
    assertInside(dir)
    if (!safeRef(name)) return badRef
    const res = await runGit(dir, ['branch', force ? '-D' : '-d', name])
    if (res.code === 0) return { ok: true as const }
    if (/not fully merged/i.test(res.stderr)) {
      const cnt = await runGit(dir, ['rev-list', '--count', `HEAD..${name}`])
      const count = cnt.code === 0 ? parseInt(cnt.stdout.trim(), 10) || 0 : 0
      return { ok: false as const, reason: 'unmerged' as GitFailReason, count, message: res.stderr.trim() }
    }
    return { ok: false as const, reason: 'error' as GitFailReason, message: res.stderr.trim() }
  })

  // 重命名本地分支（git branch -m old new；上游配置随之迁移）
  ipcMain.handle('git:rename-branch', async (_e, dir: string, oldName: string, newName: string) => {
    assertInside(dir)
    if (!safeRef(oldName) || typeof newName !== 'string' || !safeRef(newName.trim())) return badRef
    const res = await runGit(dir, ['branch', '-m', oldName, newName.trim()])
    return res.code === 0 ? { ok: true as const } : { ok: false as const, message: res.stderr.trim() }
  })

  // 删除远程分支（破坏性，UI 先确认）：git push <remote> --delete <branch>；remote 须是已配置远程
  ipcMain.handle('git:delete-remote-branch', async (_e, dir: string, remote: string, branch: string) => {
    assertInside(dir)
    if (!safeRef(remote) || !safeRef(branch)) return badRef
    if (!(await listRemotes(dir)).includes(remote)) return badRef
    const res = await runGit(dir, ['push', remote, '--delete', branch], REMOTE_TIMEOUT)
    return res.code === 0
      ? { ok: true as const }
      : { ok: false as const, reason: classifyRemoteError(res.stderr), message: res.stderr.trim() }
  })

  // 提交历史
  ipcMain.handle('git:log', async (_e, dir: string, depth = 30): Promise<GitCommit[]> => {
    assertInside(dir)
    const fmt = ['%H', '%h', '%an', '%ae', '%at', '%s'].join('%x00')
    const res = await runGit(dir, ['log', `--format=${fmt}`, '-n', String(Math.max(1, Math.min(500, depth)))])
    if (res.code !== 0) return []
    return res.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [oid, short, author, email, at, subject] = line.split('\0')
        return { oid, short, author, email, timestamp: parseInt(at, 10) * 1000, subject: subject ?? '' }
      })
  })

  // 初始化仓库
  ipcMain.handle('git:init', async (_e, dir: string) => {
    assertInside(dir)
    const res = await runGit(dir, ['init'])
    return res.code === 0 ? { ok: true as const } : { ok: false as const, message: res.stderr.trim() }
  })

  // 远程：获取（凭据全交系统 git/GCM；GIT_TERMINAL_PROMPT=0 防挂起）
  ipcMain.handle('git:fetch', async (_e, dir: string) => {
    assertInside(dir)
    const res = await runGit(dir, ['fetch', '--prune'], REMOTE_TIMEOUT)
    return res.code === 0
      ? { ok: true as const }
      : { ok: false as const, reason: classifyRemoteError(res.stderr), message: res.stderr.trim() }
  })

  // 远程：拉取
  ipcMain.handle('git:pull', async (_e, dir: string) => {
    assertInside(dir)
    const res = await runGit(dir, ['pull'], REMOTE_TIMEOUT)
    return res.code === 0
      ? { ok: true as const }
      : { ok: false as const, reason: classifyRemoteError(res.stderr), message: res.stderr.trim() }
  })

  // 远程：推送（无 upstream 时首推 -u origin <branch>）
  ipcMain.handle('git:push', async (_e, dir: string, setUpstreamBranch: string | null) => {
    assertInside(dir)
    const args =
      typeof setUpstreamBranch === 'string' && setUpstreamBranch
        ? ['push', '-u', 'origin', setUpstreamBranch]
        : ['push']
    const res = await runGit(dir, args, REMOTE_TIMEOUT)
    return res.code === 0
      ? { ok: true as const }
      : { ok: false as const, reason: classifyRemoteError(res.stderr), message: res.stderr.trim() }
  })

  // AI 生成提交信息：取「将要提交」的 diff（优先已暂存，无则回退工作区已跟踪改动）→ 交模型生成。
  // 密钥仍按 providerId 在主进程内解密注入（streamChat），不经渲染层；diff 只在本地读取、送模型。
  // 带 reqId 时边生成边推送原始片段（git:commit-gen-delta），可经 git:cancel-commit-message 中断；
  // 结束仍回清洗后的全文。用户中断回 aborted:true 与已生成部分（可能为空串）。
  ipcMain.handle(
    'git:generate-commit-message',
    async (e, dir: string, model: GenModelConfig, locale?: GenLocale, reqId?: string) => {
      assertInside(dir)
      if (!model || typeof model.model !== 'string' || !model.model.trim())
        return { ok: false as const, reason: 'error' as GitFailReason, message: 'no-model' }

      // 优先已暂存改动（index↔HEAD）；若无暂存则回退到工作区已跟踪改动（worktree↔index）。
      let res = await runGit(dir, ['diff', '--cached', '--no-color', '--no-ext-diff'])
      if (res.code === 0 && !res.stdout.trim())
        res = await runGit(dir, ['diff', '--no-color', '--no-ext-diff'])
      if (res.code !== 0)
        return { ok: false as const, reason: 'error' as GitFailReason, message: res.stderr.trim() }

      // 提交框会连同未跟踪的新文件一起暂存提交，而 git diff 看不到它们：逐个按「新增文件」拼进 patch。
      let patch = res.stdout
      const others = await runGit(dir, ['ls-files', '--others', '--exclude-standard', '-z'])
      if (others.code === 0) {
        for (const rel of others.stdout.split('\0')) {
          if (!rel || patch.length > MAX_DIFF_CHARS) continue
          const abs = resolve(dir, rel)
          try {
            assertInside(abs)
          } catch {
            continue
          }
          const lines = await diffUntracked(abs)
          const body = lines.map((l) => (l.type === 'add' ? `+${l.text}` : l.text)).join('\n')
          patch += `${patch && !patch.endsWith('\n') ? '\n' : ''}diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${body}\n`
        }
      }
      if (!patch.trim()) return { ok: false as const, reason: 'empty' as GitFailReason }
      let truncated = false
      if (patch.length > MAX_DIFF_CHARS) {
        patch = patch.slice(0, MAX_DIFF_CHARS)
        truncated = true
      }
      const lang = normGenLocale(locale)
      const userText = commitUserText(lang, patch, truncated)

      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), GEN_TIMEOUT_MS)
      const id = typeof reqId === 'string' && reqId ? reqId : null
      if (id) genControllers.set(id, ctrl)
      // 窗口关掉就别再白跑到超时。
      const sender = e.sender
      const onGone = (): void => ctrl.abort()
      sender.once('destroyed', onGone)
      try {
        let text = ''
        let errKind: string | null = null
        let errMsg = ''
        for await (const ev of streamChat(
          { adapter: model.adapter, providerId: model.providerId, baseURL: model.baseURL },
          {
            model: model.model,
            // 提交信息不属于任何对话：需要会话头的网关（OpenCode Go）由 providers/opencode.ts 退回本次运行 id。
            // 每次生成现读 AGENTS.md：改了提交规范，下一次生成即生效。
            system: commitSystemPrompt(lang, loadProjectDoc(dir, PROJECT_DOC_COMPACT_MAX_BYTES)),
            messages: [{ role: 'user', content: userText }],
            // 留足余量（网关若默认开启 thinking，过小的上限会被拒或截断）；输出另经 cleanCommitMessage 清洗。
            maxTokens: 1024,
            // 不传 temperature：新版 Claude（如 Opus）已弃用该参数，传了直接 400；用模型默认值即可。
            signal: ctrl.signal
          }
        )) {
          if (ev.type === 'text_delta') {
            text += ev.text
            if (id && !sender.isDestroyed()) sender.send('git:commit-gen-delta', id, ev.text)
          } else if (ev.type === 'error') {
            errKind = ev.error.kind
            errMsg = ev.error.message
          }
        }
        // 用户主动中断（不是超时）：已生成多少回多少，不当错误报。
        if (id && !genControllers.has(id))
          return { ok: true as const, text: cleanCommitMessage(text), aborted: true as const }
        if (errKind && !text.trim())
          return { ok: false as const, reason: genReason(errKind), message: errMsg }
        const cleaned = cleanCommitMessage(text)
        if (!cleaned)
          return { ok: false as const, reason: 'error' as GitFailReason, message: 'empty-response' }
        return { ok: true as const, text: cleaned }
      } catch (err) {
        return {
          ok: false as const,
          reason: 'error' as GitFailReason,
          message: (err as Error)?.message ?? String(err)
        }
      } finally {
        clearTimeout(timer)
        if (id) genControllers.delete(id)
        sender.off('destroyed', onGone)
      }
    }
  )

  // 中断进行中的生成：先摘掉登记再中断，生成处据「已不在表里」判定为用户中断。
  ipcMain.handle('git:cancel-commit-message', (_e, reqId: string): boolean => {
    const ctrl = genControllers.get(reqId)
    if (!ctrl) return false
    genControllers.delete(reqId)
    ctrl.abort()
    return true
  })
}
