/**
 * 文件活动：Agent 对文件做了什么（「文件活动」卡）。
 *
 * 照 dsh-context 的 `client/components/fileCard.tsx` + `styles/fileCard.css` 版式重写（2026-12-15）：
 *   · 标题行左「文件活动 N 个文件 ≈+71 −19」，右侧筛选 chips：`全部 N` · `读取 N` · `写入 N` · `搜索 N`；
 *   · 工具行：`按路径过滤…` 输入框 + 排序（按次数 / 按新 / 按路径 / 按文件名）；
 *   · 每行：展开箭头 · 语言徽章（由扩展名出来：TS / PY / SH / JSON …，带底色）· 路径（目录淡色 + 文件名）·
 *     右侧各操作徽章（`● 1` 读蓝 / 写绿 / 搜琥珀）+ `+71 −4` + 最近操作时间；
 *   · 点开行显示该文件的逐条操作（左边框竖线 + 工具名 + 参数摘要 + 时间）。
 *
 * 派生自 bowenliang123/dsh-context（Apache-2.0），已修改：
 *   · 数据源换成 Deva 展示消息里 `kind:'tool'` 的块（`name` + `args.path` + `status`），不读事件流；
 *   · 操作时间取自 `contextUsage.toolSpans`（按工具调用 id 匹配，只留最近 400 条）—— 拿不到就显示 —；
 *   · 增删行是估算（≈）：edit_file 按 old_string → new_string 的行数，write_file 按整份 content 的行数
 *     （覆盖写看不出与旧文件的差）；
 *   · 「图片 0」这一类不做：Deva 的 read_file 读图片时也是同一个工具名，靠 path 扩展名分得出图片，
 *     但没有独立的操作统计，列出来只会是个恒为 0 的假筛选项；
 *   · DSH 的「点击文件名在侧边栏打开」不做（渲染层没有这个入口），路径只当文本。
 */

import { useMemo, useState, type ReactElement } from 'react'
import { langBadgeOf, type FileOpRow, type FileRow } from './session-activity'
import { fmt } from './vendor/format'
import { NoteFold } from './NoteFold'

interface Props {
  rows: FileRow[]
}

/** 筛选键（DSH 的 FileFilter，去掉 image）。 */
type Filter = 'all' | 'read' | 'write' | 'search'
/** 排序键（DSH 的 DefaultFileSort，去掉 lines —— 我们的行数是估算，按它排序会显得很确定）。 */
type Sort = 'count' | 'latest' | 'path' | 'name'

const FILTERS: Filter[] = ['all', 'read', 'write', 'search']
const FILTER_LABEL: Record<Filter, string> = { all: '全部', read: '读取', write: '写入', search: '搜索' }
const SORTS: Sort[] = ['count', 'latest', 'path', 'name']
const SORT_LABEL: Record<Sort, string> = { count: '按次数', latest: '按新', path: '按路径', name: '按文件名' }

/** 毫秒 → 「10-16 17:54」；没有记录给「—」。 */
function stamp(at: number | undefined): string {
  if (at === undefined) return '—'
  const d = new Date(at)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

/** 毫秒时间戳 → 「19:44:34」；没有时间给「—」。 */
function clock(at: number | undefined): string {
  if (at === undefined) return '—'
  return new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** 路径拆成「目录 + 文件名」（目录淡色显示，与 DSH 一致）。 */
function splitPath(p: string): { dir: string; name: string } {
  const trimmed = p.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (cut < 0) return { dir: '', name: trimmed }
  return { dir: trimmed.slice(0, cut + 1), name: trimmed.slice(cut + 1) }
}

const OP_LABEL: Record<FileOpRow['kind'], string> = { read: '读', write: '写', search: '搜' }

/** 默认显示多少个路径（超出部分靠「显示全部」展开）。80 条已能覆盖多数会话的全部文件。 */
const FILE_DEFAULT = 80

export function FileActivityCard({ rows }: Props): ReactElement {
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [sort, setSort] = useState<Sort>('count')
  const [openPath, setOpenPath] = useState<string | null>(null)
  // 「显示全部」（2026-12-16）：默认只列前 FILE_DEFAULT 个，点开全渲染。
  const [allFiles, setAllFiles] = useState(false)

  // 过滤 / 排序一变就把展开态收回去：否则用户点开全部看了 500 个路径，再缩小过滤范围，
  // 列表瞬间变成 5 个却仍在「全部」态，看不出到底展开了什么。
  const resetView = (): void => {
    setAllFiles(false)
    setOpenPath(null)
  }

  const matched = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (needle === '') return rows
    return rows.filter((r) => r.path.toLowerCase().includes(needle))
  }, [rows, q])

  /** 筛选后的总量（chips 上显示的是「按路径过滤后」的数量，与 DSH 一致）。 */
  const totals = useMemo(() => {
    let reads = 0
    let writes = 0
    let searches = 0
    let added = 0
    let removed = 0
    for (const r of matched) {
      reads += r.reads
      writes += r.writes
      searches += r.searches
      added += r.added
      removed += r.removed
    }
    return { reads, writes, searches, added, removed }
  }, [matched])

  const shown = useMemo(() => {
    const hits = (r: FileRow): boolean =>
      filter === 'all' ? true : filter === 'read' ? r.reads > 0 : filter === 'write' ? r.writes > 0 : r.searches > 0
    const byKey = (r: FileRow): number =>
      filter === 'read' ? r.reads : filter === 'write' ? r.writes : filter === 'search' ? r.searches : r.touches
    const byPath = (a: FileRow, b: FileRow): number => a.path.localeCompare(b.path)
    const list = matched.filter(hits)
    switch (sort) {
      case 'latest':
        return list.slice().sort((a, b) => (b.lastAt ?? -1) - (a.lastAt ?? -1) || byPath(a, b))
      case 'path':
        return list.slice().sort(byPath)
      case 'name':
        return list.slice().sort((a, b) => splitPath(a.path).name.localeCompare(splitPath(b.path).name) || byPath(a, b))
      default:
        return list.slice().sort((a, b) => byKey(b) - byKey(a) || byPath(a, b))
    }
  }, [matched, filter, sort])

  const limited = allFiles ? shown : shown.slice(0, FILE_DEFAULT)
  const chipN = (f: Filter): number =>
    f === 'all' ? matched.length : f === 'read' ? totals.reads : f === 'write' ? totals.writes : totals.searches

  const opRow = (op: FileOpRow, i: number): ReactElement => (
    <div className="cv-file-op" key={`${op.tool}:${i}`}>
      <span className={`cv-file-op-kind cv-file-op-kind--${op.kind}`}>{OP_LABEL[op.kind]}</span>
      <span className="cv-file-op-tool" title={op.tool}>
        {op.tool}
      </span>
      {op.detail !== undefined && op.detail !== '' ? (
        <span className="cv-file-op-detail" title={op.detail}>
          {op.detail}
        </span>
      ) : null}
      {op.added + op.removed > 0 ? (
        <span className="cv-file-delta">
          {op.added > 0 ? <span className="cv-file-up">{`+${fmt(op.added)}`}</span> : null}
          {op.removed > 0 ? <span className="cv-file-down">{`−${fmt(op.removed)}`}</span> : null}
        </span>
      ) : null}
      {op.failed ? <span className="cv-file-err" title="这次调用失败或被拒" /> : null}
      <span className="cv-file-op-time">{clock(op.at)}</span>
    </div>
  )

  return (
    <div className="cv-card cv-file">
      <div className="cv-card-title cv-file-head">
        <span className="cv-card-title-text cv-file-title">文件活动</span>
        <span className="cv-card-sub cv-file-meta">
          <span>{`${fmt(shown.length)} 个文件`}</span>
          {totals.added + totals.removed > 0 ? (
            <span className="cv-file-delta" title="按 edit_file / write_file 的参数估算的行数变化：+ 新增 / − 删除">
              {totals.added > 0 ? <span className="cv-file-up">{`+${fmt(totals.added)}`}</span> : null}
              {totals.removed > 0 ? <span className="cv-file-down">{`−${fmt(totals.removed)}`}</span> : null}
            </span>
          ) : null}
        </span>
        <div className="cv-file-chips" role="group" aria-label="筛选文件活动">
          {FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              className={`cv-file-chip cv-file-chip--${f}${filter === f ? ' is-on' : ''}`}
              aria-pressed={filter === f}
              title={`${FILTER_LABEL[f]}：${fmt(chipN(f))} 次操作`}
              onClick={() => {
                setFilter(f)
                resetView()
              }}
            >
              {FILTER_LABEL[f]} {fmt(chipN(f))}
            </button>
          ))}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="cv-file-empty">
          本对话还没有文件操作。只统计顶层工具调用（读 = read_file，写 = write_file / edit_file，搜 = grep /
          glob），子智能体内部的调用不计。
        </div>
      ) : (
        <>
          <div className="cv-file-ctl">
            <input
              type="search"
              className="cv-file-search"
              placeholder="按路径过滤…"
              aria-label="按路径过滤文件"
              value={q}
              onChange={(ev) => {
                setQ(ev.target.value)
                resetView()
              }}
            />
            <span className="cv-file-sort" role="group" aria-label="文件排序">
              {SORTS.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`cv-file-sortbtn${sort === s ? ' is-on' : ''}`}
                  aria-pressed={sort === s}
                  onClick={() => {
                    setSort(s)
                    resetView()
                  }}
                >
                  {SORT_LABEL[s]}
                </button>
              ))}
            </span>
          </div>

          {shown.length === 0 ? (
            <div className="cv-file-empty">
              {q.trim() !== '' ? `没有路径包含「${q.trim()}」的文件。` : `没有「${FILTER_LABEL[filter]}」类的文件。`}
            </div>
          ) : (
            <div className="cv-file-list">
              {limited.map((r, i) => {
                const open = openPath === r.path
                const { dir, name } = splitPath(r.path)
                const badge = langBadgeOf(r.path)
                return (
                  <div key={r.path} className={`cv-file-item${open ? ' is-on' : ''}${i % 2 === 1 ? ' is-alt' : ''}`}>
                    <button
                      type="button"
                      className="cv-file-row"
                      aria-expanded={open}
                      title={r.path}
                      onClick={() => setOpenPath(open ? null : r.path)}
                    >
                      <span className={`cv-file-chev${open ? ' is-on' : ''}`} aria-hidden="true">
                        ▸
                      </span>
                      <span className="cv-file-langslot">
                        {badge !== null ? (
                          <span className="cv-file-lang" style={{ background: badge.color, color: badge.text }}>
                            {badge.label}
                          </span>
                        ) : null}
                      </span>
                      <span className="cv-file-path">
                        {dir !== '' ? <em>{dir}</em> : null}
                        <b>{name}</b>
                      </span>
                      {r.reads > 0 ? (
                        <span className="cv-file-badge cv-file-badge--read" title={`读取 ${r.reads} 次`}>
                          <i />
                          {fmt(r.reads)}
                        </span>
                      ) : null}
                      {r.writes > 0 ? (
                        <span className="cv-file-badge cv-file-badge--write" title={`写入 ${r.writes} 次`}>
                          <i />
                          {fmt(r.writes)}
                        </span>
                      ) : null}
                      {r.searches > 0 ? (
                        <span className="cv-file-badge cv-file-badge--search" title={`搜索 ${r.searches} 次`}>
                          <i />
                          {fmt(r.searches)}
                        </span>
                      ) : null}
                      {r.added + r.removed > 0 ? (
                        <span className="cv-file-delta cv-file-delta--row">
                          {r.added > 0 ? <span className="cv-file-up">{`+${fmt(r.added)}`}</span> : null}
                          {r.removed > 0 ? <span className="cv-file-down">{`−${fmt(r.removed)}`}</span> : null}
                        </span>
                      ) : null}
                      {r.errors > 0 ? <span className="cv-file-err" title={`${r.errors} 次失败`} /> : null}
                      <span className="cv-file-time">{stamp(r.lastAt)}</span>
                    </button>
                    {open ? (
                      <div className="cv-file-ops">
                        {r.ops.length === 0 ? <div className="cv-file-op-empty">没有可列的操作明细。</div> : null}
                        {r.ops.map(opRow)}
                      </div>
                    ) : null}
                  </div>
                )
              })}
              {shown.length > FILE_DEFAULT ? (
                <div className="cv-file-more">
                  {allFiles ? (
                    <>
                      {`已显示全部 ${fmt(shown.length)} 个路径`}
                      <button type="button" className="cv-tm-morebtn" onClick={() => setAllFiles(false)}>
                        收起
                      </button>
                    </>
                  ) : (
                    <>
                      {`还有 ${shown.length - FILE_DEFAULT} 个路径未显示（当前只列前 ${FILE_DEFAULT} 个）`}
                      <button type="button" className="cv-tm-morebtn" onClick={() => setAllFiles(true)}>
                        {`显示全部 ${fmt(shown.length)} 个`}
                      </button>
                    </>
                  )}
                </div>
              ) : null}
            </div>
          )}
        </>
      )}

      <NoteFold label="说明" title="文件活动的口径说明（行数估算、时间来源、只统计顶层调用）">
      <div className="cv-file-note">
        增删行是估算（≈），不是精确 diff：edit_file 按 old_string 与 new_string 各自的行数相减，write_file
        按整份内容行数算（覆盖写看不出与旧文件的差）。操作时间取自 toolSpans（按调用 id 匹配，主进程只留最近
        400 条），拿不到时显示 —。只统计顶层工具调用；子智能体内部调用在重开对话后拿不到入参，为免「实时看得到、
        重开就没了」统一不计。
      </div>
      </NoteFold>
    </div>
  )
}
