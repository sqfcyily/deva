/**
 * 命令执行：Agent 跑了什么命令（「命令执行」卡）。
 *
 * 照 dsh-context 的 `client/components/commandPanel.tsx` 版式重写（2026-12-15）：
 *   · 卡片标题右侧：筛选 chips（全部 / 失败 / 慢 / 进行中）；
 *   · 两栏：左「摘要 / 值得注意 / 程序」栏 + 右命令列表（搜索 + 最新/最慢排序 + 点开看全文）；
 *   · 行：状态符号 · 用途说明（若有）· 程序标签 · 命令文本 · 耗时 · 时间 / 第N轮。
 *
 * 派生自 bowenliang123/dsh-context（Apache-2.0）的 `client/components/commandPanel.tsx`，已修改：
 *   · 数据源换成 Deva 展示消息里 `kind:'tool'` 的 `run_command` 块 + `contextUsage.toolSpans`（耗时/开始时间）；
 *   · DSH 有「后台 / 退出码 / 超时 / 输出字符数」等字段，Deva 只记 summary 与 status；
 *   · DSH 的 `fetchContent` 按需取命令输出全文我们拿不到（渲染层没有那条 IPC），
 *     展开时只能显示命令原文 + summary（如实说明）。
 */
import { useMemo, useState, type ReactElement } from 'react'
import type { CommandActivity, CommandRow } from './session-activity'
import { SLOW_MS } from './session-activity'
import { fmt } from './vendor/format'
import { NoteFold } from './NoteFold'

interface Props {
  activity: CommandActivity
}

/** 筛选类型（DSH 的 CommandFilter：all / failed / slow / background）。 */
type Filter = 'all' | 'failed' | 'slow'

/** 默认渲染多少条命令（超出靠「显示全部」展开）。几百条全渲染会拖慢打开面板。 */
const CMD_DEFAULT = 60

/** 毫秒 → DSH 风格的「1.0s / 5.6s / 848ms」。 */
function dur(ms: number | undefined): string {
  if (ms === undefined) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/** 时间戳 → 「19:44:34」。 */
function clock(at: number | undefined): string {
  if (at === undefined) return '—'
  return new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** 一行文本压平并截断。 */
function oneLine(s: string, max = 160): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max) + '…' : flat
}

export function CommandCard({ activity }: Props): ReactElement {
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<'latest' | 'slowest'>('latest')
  const [programPick, setProgramPick] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  // 「显示全部」（2026-12-16）：默认只列前 CMD_DEFAULT 条，点开全渲染。
  const [allCmds, setAllCmds] = useState(false)

  const counts = useMemo(
    () => ({ all: activity.rows.length, failed: activity.failed, slow: activity.slow }),
    [activity]
  )

  const allShown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const kept = activity.rows.filter((r) => {
      if (programPick !== null && r.program !== programPick) return false
      if (filter === 'failed' && r.status !== 'error' && r.status !== 'denied') return false
      if (filter === 'slow' && !(r.ms !== undefined && r.ms >= SLOW_MS)) return false
      if (needle === '') return true
      return (
        r.cmd.toLowerCase().includes(needle) ||
        r.program.toLowerCase().includes(needle) ||
        (r.description ?? '').toLowerCase().includes(needle)
      )
    })
    // 最近的在最前（按出现顺序倒过来）；最慢按耗时降序。
    return sort === 'slowest' ? kept.slice().sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1)) : kept.slice().reverse()
  }, [activity.rows, q, programPick, filter, sort])

  // 默认只渲染前 CMD_DEFAULT 条（几百条全渲染会拖慢打开面板），点「显示全部」才全出（2026-12-16）。
  const shown = allCmds ? allShown : allShown.slice(0, CMD_DEFAULT)

  const topPrograms = activity.programs.slice(0, 12)
  const maxN = topPrograms.length > 0 ? topPrograms[0].n : 1
  const { attention } = activity
  const hasAttention = attention.slowest !== undefined || attention.failing !== undefined || attention.repeats !== undefined

  const pickProgram = (name: string | null): void => {
    setProgramPick(name)
    setFilter('all')
    setAllCmds(false)
  }

  const applyFilter = (f: Filter): void => {
    setFilter((cur) => (cur === f ? 'all' : f))
    setAllCmds(false)
  }

  const row = (r: CommandRow): ReactElement => {
    const open = openId === r.id
    const stCls = r.status === 'ok' ? 'ok' : r.status === 'running' ? 'run' : r.status === 'denied' ? 'kill' : 'fail'
    const glyph = r.status === 'ok' ? '✓' : r.status === 'running' ? '…' : r.status === 'denied' ? '⊘' : '✕'
    return (
      <div key={r.id} className={`cv-cmd-item${open ? ' is-on' : ''}`}>
        <button type="button" className="cv-cmd-row" aria-expanded={open} title={r.description ?? r.cmd} onClick={() => setOpenId(open ? null : r.id)}>
          <span className={`cv-cmd-chev${open ? ' is-on' : ''}`}>▸</span>
          <span className={`cv-cmd-st is-${stCls}`}>{glyph}</span>
          <span className="cv-cmd-copy">
            {r.description !== undefined && r.description !== '' ? (
              <span className="cv-cmd-desc">{r.description}</span>
            ) : null}
            <span className="cv-cmd-cmd">
              <span className="cv-cmd-prog-tag">{r.program}</span>
              {oneLine(r.cmd)}
            </span>
          </span>
          <span className={`cv-cmd-dur${r.ms !== undefined && r.ms >= 10_000 ? ' is-slow' : ''}`}>{dur(r.ms)}</span>
          <span className="cv-cmd-time">{clock(r.startedAt)}</span>
        </button>
        {open ? (
          <div className="cv-cmd-detail">
            <pre className="cv-cmd-full">{r.cmd}</pre>
            <div className="cv-cmd-facts">
              <span>{`程序 ${r.program}`}</span>
              <span>{`耗时 ${dur(r.ms)}`}</span>
              <span>{`状态 ${r.status}`}</span>
              {r.summary !== undefined ? <span>{`结果 ${r.summary}`}</span> : null}
              {/* 命令输出全文拿不到（渲染层没有那条 IPC）—— 如实说明 */}
              <span className="cv-cmd-fact-note">（命令输出全文不在渲染层；这里只显示命令原文与结果摘要）</span>
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="cv-card cv-cmd">
      <div className="cv-card-title cv-cmd-head">
        <span className="cv-card-title-text cv-cmd-title">命令执行</span>
        {/* 筛选 chips（DSH 的 .lc-gran）+ 总数 */}
        <div className="cv-cmd-chips" role="group" aria-label="筛选命令">
          <button type="button" className={`cv-cmd-chip${filter === 'all' ? ' is-on' : ''}`} onClick={() => setFilter('all')}>
            全部 {fmt(counts.all)}
          </button>
          <button type="button" className={`cv-cmd-chip cv-cmd-chip--fail${filter === 'failed' ? ' is-on' : ''}`} onClick={() => applyFilter('failed')}>
            失败 {fmt(counts.failed)}
          </button>
          <button type="button" className={`cv-cmd-chip cv-cmd-chip--slow${filter === 'slow' ? ' is-on' : ''}`} onClick={() => applyFilter('slow')}>
            慢 {fmt(counts.slow)}
          </button>
          <button type="button" className="cv-cmd-chip" onClick={() => applyFilter('all')}>
            后台 0
          </button>
        </div>
      </div>

      {activity.rows.length === 0 ? (
        <div className="cv-cmd-empty">本对话还没有用 run_command 跑过命令。</div>
      ) : (
        <div className="cv-cmd-body">
          {/* 左栏：摘要 / 值得注意 / 程序（DSH 的 .lc-cmd-rail） */}
          <div className="cv-cmd-rail">
            <div className="cv-cmd-rail-sec">
              <div className="cv-cmd-rail-h">摘要</div>
              <div className="cv-cmd-kpis">
                <div className="cv-cmd-kpi">
                  <b>{fmt(activity.rows.length)}</b>
                  <span>运行记录</span>
                </div>
                <div className="cv-cmd-kpi cv-cmd-kpi--time">
                  <b>{dur(activity.timed > 0 ? activity.knownMs : undefined)}</b>
                  <span>合计耗时</span>
                </div>
                <div className="cv-cmd-kpi cv-cmd-kpi--fail">
                  <b>{fmt(activity.failed)}</b>
                  <span>{activity.rows.length > 0 ? `失败 · ${Math.round((activity.failed / activity.rows.length) * 100)}%` : '失败'}</span>
                </div>
                <div className="cv-cmd-kpi cv-cmd-kpi--run">
                  <b>{fmt(activity.running)}</b>
                  <span>进行中</span>
                </div>
              </div>
            </div>

            {hasAttention ? (
              <div className="cv-cmd-rail-sec">
                <div className="cv-cmd-rail-h">值得注意</div>
                <div className="cv-cmd-attn">
                  {attention.slowest !== undefined ? (
                    <button type="button" className="cv-cmd-attn-row cv-cmd-attn--slow" onClick={() => { setSort('slowest'); setFilter('all') }}>
                      <i className="cv-cmd-attn-dot" />
                      <span className="cv-cmd-attn-k">最慢</span>
                      <span className="cv-cmd-attn-v">{oneLine(attention.slowest.cmd, 40)}</span>
                      <span className="cv-cmd-attn-n">{dur(attention.slowest.ms)}</span>
                    </button>
                  ) : null}
                  {attention.failing !== undefined ? (
                    <button type="button" className="cv-cmd-attn-row cv-cmd-attn--fail" onClick={() => { pickProgram(attention.failing!.program); setFilter('failed') }}>
                      <i className="cv-cmd-attn-dot" />
                      <span className="cv-cmd-attn-k">失败最多</span>
                      <span className="cv-cmd-attn-v">{attention.failing.program}</span>
                      <span className="cv-cmd-attn-n">{`×${attention.failing.count}`}</span>
                    </button>
                  ) : null}
                  {attention.repeats !== undefined ? (
                    <button type="button" className="cv-cmd-attn-row cv-cmd-attn--rep" onClick={() => setQ(attention.repeats!.cmd)}>
                      <i className="cv-cmd-attn-dot" />
                      <span className="cv-cmd-attn-k">重复最多</span>
                      <span className="cv-cmd-attn-v">{oneLine(attention.repeats.cmd, 40)}</span>
                      <span className="cv-cmd-attn-n">{`×${attention.repeats.count}`}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {topPrograms.length > 0 ? (
              <div className="cv-cmd-rail-sec cv-cmd-progs">
                <div className="cv-cmd-rail-h">{`程序 · ${activity.programs.length}`}</div>
                <div className="cv-cmd-progs-list" role="group" aria-label="按程序名汇总">
                  {topPrograms.map((p) => (
                    <button
                      key={p.name}
                      type="button"
                      className={`cv-cmd-prog${programPick === p.name ? ' is-on' : ''}`}
                      aria-pressed={programPick === p.name}
                      title={`只看程序为 ${p.name} 的命令`}
                      onClick={() => pickProgram(programPick === p.name ? null : p.name)}
                    >
                      <i className="cv-cmd-prog-dot" />
                      <span className="cv-cmd-prog-name">{p.name}</span>
                      <span className="cv-cmd-prog-n">{`×${fmt(p.n)}`}</span>
                      <i className="cv-cmd-prog-bar" style={{ width: `${Math.max(4, Math.round((p.n / maxN) * 100))}%` }} />
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>

          {/* 右栏：搜索 + 排序 + 列表 */}
          <div className="cv-cmd-main">
            <div className="cv-cmd-ctl">
              <input
                type="search"
                className="cv-cmd-search"
                placeholder="过滤命令…"
                aria-label="过滤命令"
                value={q}
                onChange={(ev) => {
                  setQ(ev.target.value)
                  setAllCmds(false)
                }}
              />
              <span className="cv-cmd-sort" role="group" title="最新＝按时间倒序（最新在最上）；最慢＝按耗时降序">
                <button type="button" className={`cv-cmd-sortbtn${sort === 'latest' ? ' is-on' : ''}`} onClick={() => { setSort('latest'); setAllCmds(false) }}>最新</button>
                <button type="button" className={`cv-cmd-sortbtn${sort === 'slowest' ? ' is-on' : ''}`} onClick={() => { setSort('slowest'); setAllCmds(false) }}>最慢</button>
              </span>
            </div>
            {shown.length === 0 ? (
              <div className="cv-cmd-empty">没有匹配的命令。</div>
            ) : (
              <div className="cv-cmd-list">{shown.map(row)}</div>
            )}
            {allShown.length > CMD_DEFAULT ? (
              <div className="cv-cmd-more">
                {allCmds ? (
                  <>
                    {`已显示全部 ${fmt(allShown.length)} 条`}
                    <button type="button" className="cv-tm-morebtn" onClick={() => setAllCmds(false)}>
                      收起
                    </button>
                  </>
                ) : (
                  <>
                    {`还有 ${allShown.length - CMD_DEFAULT} 条未显示（当前只列前 ${CMD_DEFAULT} 条）`}
                    <button type="button" className="cv-tm-morebtn" onClick={() => setAllCmds(true)}>
                      {`显示全部 ${fmt(allShown.length)} 条`}
                    </button>
                  </>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}

      <NoteFold label="说明" title="命令执行的口径说明（程序名怎么取、耗时来源）">
      <div className="cv-cmd-note">
        程序名取命令的第一个词（跳过开头的 cd、变量赋值、timeout 等）；管道与分号后面的子命令不单独计。耗时与开始时刻来自
        toolSpans（按调用 id 匹配，主进程只留最近 400 条），匹配不到或旧会话没有这项时显示 —。
      </div>
      </NoteFold>
    </div>
  )
}
