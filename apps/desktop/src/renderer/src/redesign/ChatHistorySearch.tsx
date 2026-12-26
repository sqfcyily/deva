import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Archive, ChevronDown, ChevronUp, FileText, LoaderCircle, Search, X } from 'lucide-react'
import type { ChatSearchHit } from '../../../shared/chat-protocol'
import { SEARCH_QUERY_LIMIT } from '../../../shared/chat-search'
import type { SessionMeta } from '../store/chat'
import type { Persona } from '../mock/extensions'
import { useI18n } from '../i18n/i18n'
import { fill, IS_MAC } from './shell-common'
import type { SearchFilters, SearchScope } from './useHistorySearch'
import { useCurrentHits, useHistoryResults, type ResultPosition } from './useHistoryResults'
import './chat-history-search.css'

interface Props {
  scope: SearchScope | null
  setScope: (scope: SearchScope | null) => void
  seed?: { query: string; filters: SearchFilters }
  currentSessionId: string
  canFind: boolean
  sessions: SessionMeta[]
  personas: Persona[]
  onSelect: (hit: ChatSearchHit, query: string) => void
}

interface SearchBoxProps {
  value: string
  query: string
  setValue: (value: string) => void
  submit: () => void
  compose: (active: boolean) => void
  onNavigate?: (key: string, backwards: boolean) => void
  searching?: boolean
  children?: React.ReactNode
}

function SearchBox({ value, query, setValue, submit, compose, onNavigate, searching, children }: SearchBoxProps) {
  const { t } = useI18n()
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  return (
    <div className="cf-history-search__inputrow">
      <Search size={16} className="cf-history-search__inputicon" />
      <input
        ref={input}
        value={value}
        maxLength={SEARCH_QUERY_LIMIT}
        onChange={(event) => setValue(event.target.value)}
        onCompositionStart={() => compose(true)}
        onCompositionEnd={(event) => { compose(false); setValue(event.currentTarget.value) }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (!['Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
          event.preventDefault()
          if (!query && event.key === 'Enter') submit()
          else if (query) onNavigate?.(event.key, event.shiftKey || event.key === 'ArrowUp')
        }}
        placeholder={t('cf.historySearchPlaceholder')}
        aria-label={t('cf.historySearchPlaceholder')}
      />
      {searching && <LoaderCircle size={15} className="cf-history-search__spinner" />}
      {value && !searching && (
        <button className="cf-history-search__clear" aria-label={t('cf.historySearchClear')}
          onClick={() => { setValue(''); input.current?.focus() }}>
          <X size={14} />
        </button>
      )}
      {children}
    </div>
  )
}

function Snippet({ hit }: { hit: ChatSearchHit }) {
  const { snippet, matchStart: start, matchLength } = hit
  const end = start + matchLength
  return <div className="cf-history-search__snippet">
    {snippet.slice(0, start)}<mark>{snippet.slice(start, end)}</mark>{snippet.slice(end)}
  </div>
}

function nextIndex(active: number, total: number, backwards: boolean): number {
  if (active < 0) return backwards ? total - 1 : 0
  return (active + (backwards ? -1 : 1) + total) % total
}

type PanelProps = Props & { box: SearchBoxProps; choose: (hit: ChatSearchHit, close?: boolean) => void }

function CurrentFind({ currentSessionId, box, choose }: PanelProps) {
  const { t } = useI18n()
  const hits = useCurrentHits(currentSessionId, box.query)
  const [index, setIndex] = useState(-1)
  useEffect(() => setIndex(-1), [box.query, currentSessionId])
  const active = index < hits.length ? index : -1
  const move = (backwards: boolean): void => {
    if (!hits.length) return
    const next = nextIndex(active, hits.length, backwards)
    setIndex(next)
    choose(hits[next], false)
  }
  return (
    <>
      <SearchBox {...box} onNavigate={(_, backwards) => move(backwards)}>
        <span className="cf-history-search__count" aria-live="polite">
          {box.query && (hits.length ? `${active + 1} / ${hits.length}` : t('cf.historySearchNoResults'))}
        </span>
        <button disabled={!hits.length} className="cf-history-search__clear"
          aria-label={t('cf.historySearchPrev')} onClick={() => move(true)}><ChevronUp size={15} /></button>
        <button disabled={!hits.length} className="cf-history-search__clear"
          aria-label={t('cf.historySearchNext')} onClick={() => move(false)}><ChevronDown size={15} /></button>
      </SearchBox>
      {hits.length > 0 && (
        <button className="cf-history-search__hit" onClick={() => choose(hits[Math.max(active, 0)])}>
          <Snippet hit={hits[Math.max(active, 0)]} />
        </button>
      )}
    </>
  )
}

interface GlobalProps extends PanelProps {
  filters: SearchFilters
  setFilters: (filters: SearchFilters) => void
  archived: boolean
  setArchived: (archived: boolean) => void
  position: ResultPosition
}

function FilterChips({ filters, setFilters, personas }: GlobalProps) {
  const { t } = useI18n()
  if (!filters.personaIds.length && !filters.focusRoots.length) return null
  const chip = (field: keyof SearchFilters, value: string, label: string) => (
    <span className="cf-history-search__filterchip" key={field + ':' + value} title={value}>
      <span>{t(field === 'personaIds' ? 'cf.filterRoles' : 'cf.filterFolders')}: {label}</span>
      <button aria-label={fill(t('cf.historySearchRemoveFilter'), { name: label })}
        onClick={() => setFilters({ ...filters, [field]: filters[field].filter((item) => item !== value) })}>
        <X size={11} />
      </button>
    </span>
  )
  return (
    <div className="cf-history-search__filterchips">
      {filters.personaIds.map((id) => chip('personaIds', id, personas.find((p) => p.id === id)?.name ?? id))}
      {filters.focusRoots.map((path) => chip('focusRoots', path,
        path ? path.split(/[\\/]/).filter(Boolean).pop() || path : t('cf.filterNoFolder')))}
    </div>
  )
}

const roleKeys = {
  title: 'cf.historySearchTitleMatch',
  insert: 'cf.historySearchInsert',
  user: 'cf.historySearchUser',
  assistant: 'cf.historySearchAssistant'
}

function GlobalResults(props: GlobalProps) {
  const { sessions, filters, archived, setArchived, position, box, currentSessionId, choose } = props
  const { t } = useI18n()
  const { hits, status, incomplete, more } = useHistoryResults(box.query, sessions, filters, archived, position)
  const [active, setActive] = useState(-1)
  const [expanded, setExpanded] = useState(position.expanded)
  const body = useRef<HTMLDivElement>(null)
  const searching = status === 'searching'
  // 键盘确认/卸载可能早于浏览器派发 scroll 事件。离开时直接读取最终位置。
  useLayoutEffect(() => {
    const node = body.current
    return () => {
      if (node && node.scrollHeight > node.clientHeight) position.top = node.scrollTop
    }
  }, [position])
  const count = (n: number): string => fill(t('cf.historySearchResultCount'), { n: String(n) })
  const groups = useMemo(() => {
    const map = new Map<string, number[]>()
    hits.forEach(({ sessionId }, index) => {
      const group = map.get(sessionId)
      if (group) group.push(index)
      else map.set(sessionId, [index])
    })
    return [...map.entries()]
  }, [hits])

  useLayoutEffect(() => {
    setActive(-1)
    setExpanded(position.expanded)
  }, [position])
  useLayoutEffect(() => {
    if (!searching && body.current && hits.length) body.current.scrollTop = position.top
  }, [searching, position, hits.length])
  useEffect(() => {
    if (active >= 0) body.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const expand = (sessionId: string): void => {
    position.expanded = new Set(expanded).add(sessionId)
    setExpanded(position.expanded)
  }
  const navigate = (key: string, backwards: boolean): void => {
    if (!hits.length) return
    if (key === 'Enter') return choose(hits[active] ?? hits[0])
    const index = nextIndex(active, hits.length, backwards)
    setActive(index)
    expand(hits[index].sessionId)
  }
  const empty = !box.query ? 'cf.historySearchEmpty' : status === 'error' ? 'cf.historySearchFailed'
    : searching ? 'cf.historySearchSearching' : 'cf.historySearchNoResults'
  return (
    <>
      <SearchBox {...box} onNavigate={navigate} searching={searching} />
      <div className="cf-history-search__filters">
        <FilterChips {...props} />
        <label className="cf-history-search__archive">
          <input type="checkbox" checked={archived} onChange={(event) => setArchived(event.target.checked)} />
          <Archive size={13} />
          {t('cf.historySearchIncludeArchived')}
        </label>
      </div>
      <div ref={body} className="cf-history-search__body" onScroll={(event) => {
        if (!searching && hits.length) position.top = event.currentTarget.scrollTop
      }}>
        <div className="cf-history-search__summary" role="status">
          {hits.length > 0 && count(hits.length)}
          {incomplete > 0 && <span>{fill(t('cf.historySearchIncomplete'), { n: String(incomplete) })}</span>}
          {status === 'error' && hits.length > 0 && <span>{t('cf.historySearchFailed')}</span>}
        </div>
        {!hits.length && <div className="cf-history-search__empty">{t(empty)}</div>}
        {groups.map(([sessionId, group]) => {
          const shown = expanded.has(sessionId) ? group : group.slice(0, 2)
          const first = hits[group[0]]
          return (
            <div className="cf-history-search__group" key={sessionId}>
              <div className="cf-history-search__grouphead">
                <FileText size={14} />
                <strong>{first.title || t('chat.untitled')}</strong>
                {first.archived && <span>{t('cf.historySearchArchived')}</span>}
                {sessionId === currentSessionId && <span>{t('cf.historySearchCurrent')}</span>}
                <span>{count(group.length)}</span>
              </div>
              {shown.map((index) => {
                const hit = hits[index]
                return (
                  <button key={index} className={`cf-history-search__hit${index === active ? ' is-active' : ''}`}
                    aria-current={index === active || undefined} onClick={() => choose(hit)}>
                    <div className="cf-history-search__hitmeta">
                      <span>{t(roleKeys[hit.role])}</span>
                      {hit.turn >= 0 && <span>{fill(t('cf.historySearchTurn'), { n: String(hit.turn + 1) })}</span>}
                    </div>
                    <Snippet hit={hit} />
                  </button>
                )
              })}
              {group.length > shown.length && (
                <button className="cf-history-search__more" onClick={() => expand(sessionId)}>
                  {fill(t('cf.historySearchMore'), { n: String(group.length - shown.length) })}
                  <ChevronDown size={14} />
                </button>
              )}
            </div>
          )
        })}
        {status === 'more' && (
          <button className="cf-history-search__load" onClick={more}>{t('cf.historySearchLoadMore')}</button>
        )}
      </div>
    </>
  )
}

export function ChatHistorySearch(props: Props) {
  const { scope, setScope, seed, canFind, onSelect } = props
  const { t } = useI18n()
  const [value, setValue] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [composing, compose] = useState(false)
  const [filters, setFilters] = useState<SearchFilters>({ personaIds: [], focusRoots: [] })
  const [archived, setArchived] = useState(false)
  const term = value.trim()
  const short = !!term && term.length < 2 && term !== submitted
  const query = composing || short ? '' : term
  const position = useMemo<ResultPosition>(() => ({ top: 0, pages: 1, expanded: new Set() }), [query, filters, archived])

  useLayoutEffect(() => {
    if (!seed) return
    setFilters(seed.filters)
    if (seed.query.trim()) setValue(seed.query.slice(0, SEARCH_QUERY_LIMIT))
  }, [seed])
  useEffect(() => {
    if (!scope) compose(false)
  }, [scope])
  if (!scope) return null

  const close = (): void => setScope(null)
  const choose = (hit: ChatSearchHit, dismiss = true): void => {
    onSelect(hit, query)
    if (dismiss) close()
  }
  const trapTab = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Tab' || scope !== 'all') return
    const controls = event.currentTarget.querySelectorAll<HTMLElement>('input, button:not(:disabled)')
    const first = controls[0]
    const last = controls[controls.length - 1]
    if (event.target === (event.shiftKey ? first : last)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    }
  }
  const box: SearchBoxProps = {
    value, query, compose, submit: () => setSubmitted(term),
    setValue: (text) => { setValue(text); setSubmitted('') }
  }
  const current = scope === 'current'
  const hint = t('cf.historySearchHint').replaceAll('Ctrl+', IS_MAC ? '⌘' : 'Ctrl+')
  return (
    <div className={`cf-history-search${current ? ' is-current' : ''}`}
      role="dialog" aria-modal={!current} aria-label={t('cf.historySearch')}>
      {!current && <div className="cf-history-search__backdrop" onClick={close} />}
      <section className="cf-history-search__panel" onKeyDown={trapTab}>
        <header className="cf-history-search__head">
          <div className="cf-history-search__tabs" role="tablist">
            {(['all', 'current'] as const).map((tab) => (
              <button role="tab" key={tab} aria-selected={scope === tab} className={scope === tab ? 'is-active' : ''}
                disabled={tab === 'current' && !canFind} onClick={() => setScope(tab)}>
                {t(tab === 'all' ? 'cf.historySearchAll' : 'cf.historySearchCurrent')}
              </button>
            ))}
          </div>
          {!current && <span className="cf-history-search__hint">{hint}</span>}
          <button className="cf-history-search__close" onClick={close} aria-label={t('common.close')}>
            <X size={16} />
          </button>
        </header>
        {current
          ? <CurrentFind {...props} box={box} choose={choose} />
          : <GlobalResults {...props} box={box} choose={choose} filters={filters} setFilters={setFilters}
              archived={archived} setArchived={setArchived} position={position} />}
        {short && !composing && <small className="cf-history-search__short">{t('cf.historySearchShortHint')}</small>}
      </section>
    </div>
  )
}
