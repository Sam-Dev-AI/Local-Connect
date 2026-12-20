import {useEffect, useMemo, useRef, useState} from 'react'
import {CalendarDays, ChevronDown, ChevronUp, Link2, Search, X} from 'lucide-react'
import {api, sizeLabel, TEMP_THREAD_ID, type Message, type Thread} from '../../shared/api'
import {readMessages} from '../../shared/storage'
import {kindIcon} from '../transfers/kindIcon'

const filters = [
  {label: 'All', kind: ''},
  {label: 'Links', kind: 'links'},
  {label: 'Photos', kind: 'photo'},
  {label: 'Videos', kind: 'video'},
  {label: 'Audio', kind: 'audio'},
  {label: 'Documents', kind: 'document'},
] as const

const pageSize = 40
const URL_RE = /(https?:\/\/[^\s<>"'`]+)/giu

function formatIsoDate(offsetDays = 0) {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function renderHighlighted(text: string, query: string, keyPrefix = '') {
  if (!query || !text) return text
  const escaped = Array.from(query, char => '\\^$.*+?()[]{}|'.includes(char) ? '\\' + char : char).join('')
  return text.split(new RegExp('(' + escaped + ')', 'giu')).map((part, index) =>
    index % 2 ? <mark key={keyPrefix + index}>{part}</mark> : part)
}

export function MatchText({text, query, linkify = false}: {text: string; query: string; linkify?: boolean}) {
  if (!text) return text
  if (!linkify) return renderHighlighted(text, query)
  const parts = text.split(URL_RE)
  return parts.map((part, index) => {
    if (index % 2 === 0) return renderHighlighted(part, query, `t-${index}-`)
    const clean = part.replace(/[),.!?;:]+$/, '')
    const trailing = part.slice(clean.length)
    return <span key={`u-${index}`}>
      <a href={clean} target="_blank" rel="noopener noreferrer">{renderHighlighted(clean, query, `a-${index}-`)}</a>
      {trailing && renderHighlighted(trailing, query, `r-${index}-`)}
    </span>
  })
}

function excerpt(text: string, query: string) {
  if (!query) return text.length > 100 ? text.slice(0, 100) + '…' : text
  const match = text.toLowerCase().indexOf(query.toLowerCase())
  if (match < 0) return text.length > 100 ? text.slice(0, 100) + '…' : text
  const start = Math.max(0, match - 16)
  const end = Math.min(text.length, start + Math.max(104, query.length + 24))
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

function hasLink(text: string) {
  URL_RE.lastIndex = 0
  return URL_RE.test(text)
}

export function ChatSearch({
  query, setQuery, connected, revision, timezone, threads, activeThreadId, onClose, onJump,
}: {
  query: string
  setQuery: (query: string) => void
  connected: boolean
  revision: number
  timezone: string
  threads: Thread[]
  activeThreadId: string
  onClose: () => void
  onJump: (id: string, signal: AbortSignal) => Promise<void>
}) {
  const [kind, setKind] = useState('')
  const [scope, setScope] = useState<'current' | 'all'>('current')
  const [showDates, setShowDates] = useState(false)
  const [fromDate, setFromDate] = useState('')
  const [untilDate, setUntilDate] = useState('')
  const [items, setItems] = useState<Message[]>([])
  const [selected, setSelected] = useState('')
  const [expanded, setExpanded] = useState(true)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [jumping, setJumping] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const jump = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const term = query.trim()
  const active = items.findIndex(message => message.id === selected)
  const hasCriteria = Boolean(term || kind || fromDate || untilDate)

  const threadNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const t of threads) map.set(t.id, t.name)
    return map
  }, [threads])
  const currentThreadName = threadNames.get(activeThreadId) ?? 'Temp'

  useEffect(() => {
    function back(event: Event) {
      if (event.defaultPrevented || document.querySelector('dialog:modal, :popover-open')) return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('lt:back', back)
    return () => document.removeEventListener('lt:back', back)
  }, [onClose])

  async function load(signal: AbortSignal, before?: Message) {
    const isLinks = kind === 'links'
    if (!connected) {
      const cached = await readMessages()
      const match = term.toLowerCase()
      const fromMs = fromDate ? Date.parse(fromDate + 'T00:00:00') : NaN
      const untilMs = untilDate ? Date.parse(untilDate + 'T23:59:59.999') : NaN
      return cached.reverse().filter(message => {
        if (message.deleted_at) return false
        const msgThread = message.thread_id || TEMP_THREAD_ID
        if (scope === 'current' && msgThread !== activeThreadId) return false
        if (isLinks && !hasLink(message.body)) return false
        if (kind && !isLinks && message.attachment?.kind !== kind) return false
        const createdMs = Date.parse(message.created_at)
        if (!Number.isNaN(fromMs) && createdMs < fromMs) return false
        if (!Number.isNaN(untilMs) && createdMs > untilMs) return false
        if (term && !message.body.toLowerCase().includes(match) && !message.attachment?.filename.toLowerCase().includes(match)) return false
        return true
      })
    }
    const params = new URLSearchParams({
      q: isLinks && !term ? 'http' : term,
      literal: 'true',
      limit: String(pageSize + 1),
    })
    if (scope === 'current') params.set('thread_id', activeThreadId)
    if (kind && !isLinks) params.set('kind', kind)
    if (fromDate) params.set('from_date', fromDate)
    if (untilDate) params.set('until_date', untilDate)
    if (before) params.set('before', before.created_at + '|' + before.id)
    const rows = await api<Message[]>('/search?' + params, 'GET', undefined, signal)
    if (isLinks) return rows.filter(m => hasLink(m.body))
    return rows
  }

  useEffect(() => { input.current?.focus() }, [])
  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    setItems([])
    setHasMore(false)
    setError('')
    setLoading(hasCriteria)
    const timer = hasCriteria ? window.setTimeout(() => {
      void load(controller.signal).then(results => {
        if (controller.signal.aborted) return
        setItems(connected ? results.slice(0, pageSize) : results)
        setHasMore(connected && results.length > pageSize)
      }).catch(reason => {
        if (!controller.signal.aborted) setError(reason.message)
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    }, 120) : undefined
    return () => {
      window.clearTimeout(timer)
      request.current?.abort()
    }
  }, [term, kind, scope, fromDate, untilDate, activeThreadId, connected, revision, hasCriteria])
  useEffect(() => () => jump.current?.abort(), [])

  async function more() {
    const last = items.at(-1)
    if (!last || loading) return
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setError('')
    try {
      const results = await load(controller.signal, last)
      if (controller.signal.aborted) return
      setItems(current => [...current, ...results.slice(0, pageSize)])
      setHasMore(results.length > pageSize)
    } catch (reason) {
      if (!controller.signal.aborted) setError((reason as Error).message)
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }

  async function select(message?: Message) {
    if (!message || jumping) return
    const controller = new AbortController()
    jump.current = controller
    setJumping(true)
    setError('')
    try {
      await onJump(message.id, controller.signal)
      controller.signal.throwIfAborted()
      setSelected(message.id)
      setExpanded(false)
      input.current?.blur()
    } catch (reason) {
      if (!controller.signal.aborted) setError((reason as Error).message)
    } finally {
      if (!controller.signal.aborted) setJumping(false)
    }
  }

  function resetSelection() {
    jump.current?.abort()
    setSelected('')
    setJumping(false)
    setExpanded(true)
  }

  function applyQuickDate(days: number | null) {
    resetSelection()
    if (days === null) { setFromDate(''); setUntilDate(''); return }
    setFromDate(formatIsoDate(-days))
    setUntilDate(formatIsoDate(0))
  }

  const date = new Intl.DateTimeFormat('en-GB', {dateStyle: 'medium', timeZone: timezone})
  const hasDateFilter = Boolean(fromDate || untilDate)

  return <section className="chat-search" id="chat-search" aria-label="Search chat history"
    onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
    <div className="chat-search-inner">
      <div className="chat-search-input-row">
        <label className="search-field">
          <Search size={17} aria-hidden="true"/>
          <input ref={input} type="search" maxLength={200}
            placeholder={scope === 'current' ? `Search in ${currentThreadName}…` : 'Search all chats…'}
            aria-label="Search chat"
            value={query}
            onChange={event => { resetSelection(); setQuery(event.target.value) }}
            onKeyDown={event => {
              if (event.key === 'ArrowDown' && items.length) {
                event.preventDefault()
                const next = active + 1 < items.length ? active + 1 : 0
                void select(items[next])
              } else if (event.key === 'ArrowUp' && items.length) {
                event.preventDefault()
                const prev = active > 0 ? active - 1 : items.length - 1
                void select(items[prev])
              } else if (event.key === 'Enter' && !event.nativeEvent.isComposing && items.length) {
                event.preventDefault()
                if (event.shiftKey) {
                  const prev = active > 0 ? active - 1 : items.length - 1
                  void select(items[prev])
                } else {
                  const next = active + 1 < items.length ? active + 1 : 0
                  void select(items[next])
                }
              }
            }}/>
          {query && (
            <button type="button" className="icon-button search-clear-btn" aria-label="Clear search"
              onClick={() => { resetSelection(); setQuery(''); input.current?.focus() }}>
              <X size={15}/>
            </button>
          )}
        </label>
        <button className={'icon-button' + (showDates || hasDateFilter ? ' date-toggle-active' : '')} type="button"
          title="Filter by date" aria-label="Filter by date" aria-expanded={showDates}
          onClick={() => setShowDates(v => !v)}>
          <CalendarDays size={18}/>
        </button>
        <button className="icon-button" type="button" aria-label="Close chat search" onClick={onClose}><X size={19}/></button>
      </div>
      <div className="chat-search-tools">
        <div className="chat-search-filters" aria-label="Search filters">
          {threads.length > 1 && (
            <button type="button" className="chat-search-scope"
              aria-pressed={scope === 'all'}
              onClick={() => { resetSelection(); setScope(s => s === 'current' ? 'all' : 'current') }}>
              {scope === 'current' ? currentThreadName : 'All chats'}
            </button>
          )}
          {filters.map(filter => <button key={filter.label} type="button" aria-pressed={kind === filter.kind}
            onClick={() => { resetSelection(); setKind(filter.kind) }}>{filter.label}</button>)}
        </div>
        {items.length > 0 && <div className="chat-search-navigation">
          <button className="chat-search-count" type="button" aria-expanded={expanded} aria-controls={expanded ? 'chat-search-results' : undefined}
            onClick={() => setExpanded(value => !value)}>
            {active >= 0 ? (active + 1) + ' of ' : ''}{items.length}{hasMore ? '+' : ''}{active < 0 ? (items.length === 1 ? ' match' : ' matches') : ''}
          </button>
          <button className="icon-button" type="button" aria-label="Newer match" disabled={active <= 0 || jumping}
            onClick={() => void select(items[active - 1])}><ChevronUp size={18}/></button>
          <button className="icon-button" type="button" aria-label="Older match" disabled={active + 1 >= items.length || jumping}
            onClick={() => void select(items[active + 1])}><ChevronDown size={18}/></button>
        </div>}
      </div>
      {showDates && (
        <div className="chat-search-dates" aria-label="Date range filter">
          <div className="chat-search-date-presets">
            <button type="button" onClick={() => applyQuickDate(0)}>Today</button>
            <button type="button" onClick={() => applyQuickDate(7)}>Last 7 days</button>
            <button type="button" onClick={() => applyQuickDate(30)}>Last 30 days</button>
            {hasDateFilter && <button type="button" onClick={() => applyQuickDate(null)}>Clear dates</button>}
          </div>
          <div className="chat-search-date-inputs">
            <label>From <input type="date" value={fromDate} max={untilDate || undefined} onChange={e => { resetSelection(); setFromDate(e.target.value) }}/></label>
            <label>To <input type="date" value={untilDate} min={fromDate || undefined} onChange={e => { resetSelection(); setUntilDate(e.target.value) }}/></label>
          </div>
        </div>
      )}
      {error && <p className="chat-search-status" role="alert">{error}</p>}
      {hasCriteria && expanded && <div className="chat-search-results" id="chat-search-results">
        {!items.length && !error && <p className="chat-search-status" role="status">
          {loading ? 'Searching…' : connected ? 'No matches found' : 'No matches in offline history'}
        </p>}
        {items.map(message => {
          const Icon = message.attachment ? kindIcon(message.attachment.kind) : kind === 'links' ? Link2 : null
          const chatName = threadNames.get(message.thread_id || TEMP_THREAD_ID) ?? 'Temp'
          return <button type="button" key={message.id} className="chat-search-result" disabled={jumping}
            aria-current={selected === message.id ? 'true' : undefined} onClick={() => void select(message)}>
            {Icon && <span className="result-icon"><Icon size={17}/></span>}
            <span className="chat-search-snippet">
              {message.attachment && <strong><MatchText text={excerpt(message.attachment.filename, term)} query={term}/></strong>}
              {message.body && <span><MatchText text={excerpt(message.body, term)} query={term}/></span>}
              <small className="chat-search-meta">
                {scope === 'all' && <em className="search-thread-tag">{chatName}</em>}
                {message.attachment && <span>{sizeLabel(message.attachment.size)}</span>}
              </small>
            </span>
            <time dateTime={message.created_at}>{date.format(new Date(message.created_at))}</time>
          </button>
        })}
        {hasMore && <button type="button" className="button secondary chat-search-more" disabled={loading}
          onClick={() => void more()}>{loading ? 'Loading…' : 'More matches'}</button>}
      </div>}
    </div>
  </section>
}
