/**
 * 洞察页 → 「记忆联想」页签（2026-12-22）。
 *
 * 看的是「记忆主动联想」（memory-assoc）的 shadow / inject 日志：**一步（一次往返）一行**，不做聚合——
 * 匹配的最小单位就是一步（模型上一步的思考 + 正文 + 工具结果 → 分词 → 对记忆池打分）。
 *
 * 每行点开能看到：
 *   · 这一步的查询词（queryTop，前 20 个 token，看「是什么触发了它」）
 *   · top5 候选：id / 分数 / scope / 记忆正文 / **没被选中的原因**（why）
 *   · 最终会注入的条目（picked，shadow 模式下是「本来会注入的」）
 *   · 人工标注：「✓ 准」「✗ 不准」→ 写 memory-assoc-labels.jsonl，页头实时显示 precision
 *
 * 数据：window.deva.insight.assocLog(limit)（主进程读 <DEVA_HOME>/data/memory-assoc.jsonl）。
 */

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react'
import { RefreshCw } from 'lucide-react'
import type { AssocLabel, AssocLogPayload, AssocLogRow, AssocLogTop } from '../../../shared/insight'

/** reason → 中文徽标。 */
const REASON_LABEL: Record<string, string> = {
  ok: '会注入',
  'below-threshold': '低于阈值',
  'filtered-listed': '全在记忆清单里（不再重注）',
  'already-covered': '正主已在记忆清单里（不用再补）',
  'memory-ops-context': '正在操作记忆（不联想）',
  'memory-tidy-session': '记忆整理会话（整场不联想）',
  'filtered-echo': '全是复读（原文已在最近上下文里）',
  cooling: '冷却中',
  'no-hit': '无命中',
  'no-pick': '未选中',
  'empty-query': '无查询词'
}
const REASON_CLASS: Record<string, string> = {
  ok: 'is-ok',
  'below-threshold': 'is-low',
  'filtered-listed': 'is-low',
  'already-covered': 'is-low',
  'memory-ops-context': 'is-low',
  'memory-tidy-session': 'is-low',
  'filtered-echo': 'is-low',
  cooling: 'is-cool',
  'no-hit': 'is-low',
  'no-pick': 'is-low',
  'empty-query': 'is-low'
}

/** top[].why → 中文（「这条候选为什么没被选中」）。 */
const WHY_LABEL: Record<string, string> = {
  picked: '已选中',
  'in-memory-listing': '已在记忆清单里',
  echo: '原文已在最近上下文里（复读）',
  'echo-thinking': '思考里整段照抄了这条原文（复读）',
  'already-assoc': '本会话已注过',
  cooldown: '冷却中',
  'cooldown-near': '冷却中（近似条目刚注过）',
  'same-origin': '同源重复',
  'near-dup': '近似重复',
  'below-threshold': '低于阈值',
  'score-below-threshold': '分数不够（第一条）',
  'below-second-bar': '分数不够第二条的门槛（threshold×1.2）',
  'max-items': '超过条数上限',
  budget: '超出字符预算'
}

const keyOf = (r: { sessionId: string; step: number }): string => `${r.sessionId}|${r.step}`
const shortSess = (id: string): string => id.replace(/^sess_/, '').slice(0, 12)
const oneLine = (s: string, n: number): string => s.replace(/\s+/g, ' ').trim().slice(0, n)
const when = (ts: number): string => {
  const d = new Date(ts)
  const p = (x: number): string => String(x).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function AssocPane(): ReactElement {
  const [data, setData] = useState<AssocLogPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [onlyOk, setOnlyOk] = useState(false)
  const [onlyUnlabeled, setOnlyUnlabeled] = useState(false)
  const [session, setSession] = useState<string>('')
  const [query, setQuery] = useState('')
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [limit, setLimit] = useState(300)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const next = await window.deva.insight.assocLog(limit)
      setData(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [limit])

  useEffect(() => {
    void load()
  }, [load])

  const rows = data?.rows ?? []
  const contents = data?.contents ?? {}
  const labelMap = useMemo(() => {
    const m = new Map<string, 'good' | 'bad'>()
    for (const l of data?.labels ?? []) m.set(keyOf(l), l.verdict)
    return m
  }, [data])

  const sessions = useMemo(() => {
    const c = new Map<string, number>()
    for (const r of rows) c.set(r.sessionId, (c.get(r.sessionId) ?? 0) + 1)
    return [...c.entries()].sort((a, b) => b[1] - a[1])
  }, [rows])

  const stats = useMemo(() => {
    const byReason: Record<string, number> = {}
    let ok = 0
    let injected = 0
    for (const r of rows) {
      byReason[r.reason] = (byReason[r.reason] ?? 0) + 1
      if (r.reason === 'ok') ok++
      if (r.injected) injected++
    }
    let good = 0
    let bad = 0
    for (const v of labelMap.values()) {
      if (v === 'good') good++
      else bad++
    }
    return { byReason, ok, injected, good, bad }
  }, [rows, labelMap])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((r) => {
      if (onlyOk && r.reason !== 'ok') return false
      if (session && r.sessionId !== session) return false
      if (onlyUnlabeled && labelMap.has(keyOf(r))) return false
      if (q) {
        const hay = [r.sessionId, String(r.step), ...(r.queryTop ?? []), ...(r.picked ?? []), ...(r.top ?? []).map((t) => t.id)].join(' ').toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [rows, onlyOk, session, onlyUnlabeled, query, labelMap])

  const label = async (r: AssocLogRow, verdict: 'good' | 'bad'): Promise<void> => {
    const res = await window.deva.insight.assocLabel({
      sessionId: r.sessionId,
      step: r.step,
      verdict,
      picked: r.picked ?? []
    })
    if (!res.ok) return
    const line: AssocLabel = { ts: Date.now(), sessionId: r.sessionId, step: r.step, verdict, picked: r.picked ?? [] }
    setData((d) => (d ? { ...d, labels: [...d.labels, line] } : d))
  }

  const precision = stats.good + stats.bad > 0 ? `${((stats.good / (stats.good + stats.bad)) * 100).toFixed(0)}%` : '—'

  return (
    <div className="ci-assoc">
      <div className="ci-assoc__bar">
        <div className="ci-assoc__stats">
          <span>
            日志 <b>{data?.total ?? 0}</b> 行 · 显示最近 <b>{rows.length}</b> 行
          </span>
          <span>
            <b>{stats.ok}</b> 步会注入（{rows.length ? ((stats.ok / rows.length) * 100).toFixed(1) : '0'}%）
          </span>
          <span>
            已注入 <b>{stats.injected}</b>
          </span>
          <span title="人工标注：准 ÷ (准 + 不准)">
            标注 precision <b>{precision}</b>（准 {stats.good} / 不准 {stats.bad}）
          </span>
        </div>
        <div className="ci-assoc__ctl">
          <select className="ci-assoc__sel" value={session} onChange={(e) => setSession(e.target.value)} aria-label="按会话筛选">
            <option value="">全部会话</option>
            {sessions.map(([id, n]) => (
              <option key={id} value={id}>
                {shortSess(id)}（{n}）
              </option>
            ))}
          </select>
          <input
            className="ci-assoc__q"
            placeholder="搜 id / 查询词 / 会话…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <label className="ci-assoc__chk">
            <input type="checkbox" checked={onlyOk} onChange={(e) => setOnlyOk(e.target.checked)} /> 只看会注入
          </label>
          <label className="ci-assoc__chk">
            <input type="checkbox" checked={onlyUnlabeled} onChange={(e) => setOnlyUnlabeled(e.target.checked)} /> 只看未标注
          </label>
          <select className="ci-assoc__sel" value={limit} onChange={(e) => setLimit(Number(e.target.value))} aria-label="读取行数">
            <option value={100}>最近 100 行</option>
            <option value={300}>最近 300 行</option>
            <option value={1000}>最近 1000 行</option>
          </select>
          <button type="button" className="ci-refresh" title="重新读取日志" aria-label="刷新" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'ci-spin' : undefined} />
          </button>
        </div>
      </div>

      <div className="ci-assoc__dist">
        {Object.entries(stats.byReason)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => (
            <span key={k} className={`ci-assoc__chip ${REASON_CLASS[k] ?? ''}`}>
              {REASON_LABEL[k] ?? k} {v}
            </span>
          ))}
      </div>

      {error !== null && <div className="ci-empty">读取联想日志失败：{error}</div>}
      {data !== null && rows.length === 0 && (
        <div className="ci-empty">还没有日志（memory-assoc 在 shadow 模式下每步写一行到 ~/.deva/data/memory-assoc.jsonl）</div>
      )}

      <div className="ci-assoc__list">
        {filtered.map((r) => {
          const k = keyOf(r)
          const open = openKey === k
          const v = labelMap.get(k)
          const top1 = r.top?.[0]
          const pickedIds = r.picked ?? []
          return (
            <div key={`${k}:${r.ts}`} className={`ci-assoc__row${open ? ' is-open' : ''}`}>
              <button type="button" className="ci-assoc__head" aria-expanded={open} onClick={() => setOpenKey(open ? null : k)}>
                <span className="ci-assoc__when">{when(r.ts)}</span>
                <span className="ci-assoc__sess">{shortSess(r.sessionId)}</span>
                <span className="ci-assoc__step">步 {r.step}</span>
                <span className={`ci-assoc__badge ${REASON_CLASS[r.reason] ?? ''}`}>{REASON_LABEL[r.reason] ?? r.reason}</span>
                {top1 && <span className="ci-assoc__score">{top1.score.toFixed(2)}</span>}
                <span className="ci-assoc__snip">
                  {pickedIds.length > 0
                    ? pickedIds.map((id) => `[${id}] ${oneLine(contents[id] ?? '（没找到正文）', 46)}`).join('  |  ')
                    : top1
                      ? `top1 [${top1.id}] ${oneLine(contents[top1.id] ?? '', 50)}`
                      : '（无候选）'}
                </span>
                {v && <span className={`ci-assoc__verdict is-${v}`}>{v === 'good' ? '✓ 准' : '✗ 不准'}</span>}
              </button>

              {open && (
                <div className="ci-assoc__detail">
                  {r.querySrc ? (
                    <div className="ci-assoc__src">
                      <span className="ci-assoc__lbl">拿什么去匹配的（模型上一步的输出原文）</span>
                      {(
                        [
                          ['thinking', '思考'],
                          ['text', '正文'],
                          ['toolHead', '工具结果首行'],
                          ['userText', '本轮用户消息']
                        ] as const
                      ).map(([k, name]) => {
                        const v = r.querySrc?.[k] ?? ''
                        if (!v) return null
                        return (
                          <div key={k} className="ci-assoc__srcpart">
                            <span className="ci-assoc__srck">{name}</span>
                            <span className="ci-assoc__srcv">{v}</span>
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="ci-assoc__srcnote">（这条日志是旧版写的，没记查询源原文；新日志会带上思考 / 正文 / 工具结果 / 用户消息）</div>
                  )}
                  <div className="ci-assoc__qtop">
                    <span className="ci-assoc__lbl">查询词</span>
                    {(r.queryTop ?? []).map((t, i) => (
                      <span key={`${t}:${i}`} className="ci-assoc__tok">
                        {t}
                      </span>
                    ))}
                  </div>
                  <div className="ci-assoc__toplist">
                    {(r.top ?? []).map((t: AssocLogTop) => (
                      <div key={t.id} className={`ci-assoc__topitem${pickedIds.includes(t.id) ? ' is-picked' : ''}`}>
                        <span className="ci-assoc__score">{t.score.toFixed(2)}</span>
                        <span className="ci-assoc__id">{t.id}</span>
                        <span className="ci-assoc__scope">{t.scope}</span>
                        <span className="ci-assoc__why">{t.why ? WHY_LABEL[t.why] ?? t.why : ''}</span>
                        <span className="ci-assoc__content">{contents[t.id] ?? '（没找到正文）'}</span>
                      </div>
                    ))}
                  </div>
                  {pickedIds.length > 0 && (
                    <div className="ci-assoc__picked">
                      <span className="ci-assoc__lbl">会注入（shadow 下是「本来会注入的」）</span>
                      {pickedIds.map((id) => (
                        <div key={id} className="ci-assoc__pickeditem">
                          <span className="ci-assoc__id">{id}</span>
                          <span className="ci-assoc__content">{contents[id] ?? '（没找到正文）'}</span>
                        </div>
                      ))}
                      <div className="ci-assoc__chars">块字符数 {r.chars}</div>
                    </div>
                  )}
                  <div className="ci-assoc__actions">
                    <button type="button" className={`ci-assoc__btn is-good${v === 'good' ? ' is-on' : ''}`} onClick={() => void label(r, 'good')}>
                      ✓ 准
                    </button>
                    <button type="button" className={`ci-assoc__btn is-bad${v === 'bad' ? ' is-on' : ''}`} onClick={() => void label(r, 'bad')}>
                      ✗ 不准
                    </button>
                    {v && <span className="ci-assoc__verdict">已标注：{v === 'good' ? '准' : '不准'}</span>}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
