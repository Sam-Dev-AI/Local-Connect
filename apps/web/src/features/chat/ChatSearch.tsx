import {useEffect, useRef, useState} from 'react'
import {ChevronDown, ChevronUp, Search, X} from 'lucide-react'
import {api, type Message} from '../../shared/api'
import {readMessages} from '../../shared/storage'
import {kindIcon} from '../transfers/kindIcon'

const filters = [
  {label: 'All', kind: ''}, {label: 'Photos', kind: 'photo'}, {label: 'Videos', kind: 'video'},
  {label: 'Audio', kind: 'audio'}, {label: 'Documents', kind: 'document'},
] as const
const pageSize = 40

const URL_RE = /(https?:\/\/[^\s<>"'`]+)/giu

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
  const match = text.toLowerCase().indexOf(query.toLowerCase())
  const start = Math.max(0, match - 12)
  const end = Math.min(text.length, start + Math.max(100, query.length + 12))
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

export function ChatSearch({query, setQuery, connected, revision, timezone, onClose, onJump}: {
  query: string; setQuery: (query: string) => void; connected: boolean; revision: number;
  timezone: string; onClose: () => void; onJump: (id: string, signal: AbortSignal) => Promise<void>
}) {
  const [kind, setKind] = useState('')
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
  const hasCriteria = Boolean(term || kind)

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
    if (!connected) {
      const cached = await readMessages()
      const match = term.toLowerCase()
      return cached.reverse().filter(message => !message.deleted_at && (!kind || message.attachment?.kind === kind) &&
        (!term || message.body.toLowerCase().includes(match) || message.attachment?.filename.toLowerCase().includes(match)))
    }
    const params = new URLSearchParams({q: term, literal: 'true', limit: String(pageSize + 1)})
    if (kind) params.set('kind', kind)
    if (before) params.set('before', before.created_at + '|' + before.id)
    return api<Message[]>('/search?' + params, 'GET', undefined, signal)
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
    }, 220) : undefined
    return () => {
      window.clearTimeout(timer)
      request.current?.abort()
    }
  }, [term, kind, connected, revision, hasCriteria])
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

  const date = new Intl.DateTimeFormat('en-GB', {dateStyle: 'medium', timeZone: timezone})
  return <section className="chat-search" id="chat-search" aria-label="Search chat history"
    onKeyDown={event => {if (event.key === 'Escape') onClose()}}>
    <div className="chat-search-inner">
      <div className="chat-search-input-row">
        <label className="search-field"><Search size={17} aria-hidden="true"/>
          <input ref={input} type="search" maxLength={200} placeholder="Search chat" aria-label="Search chat"
            value={query} onChange={event => {resetSelection(); setQuery(event.target.value)}}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {event.preventDefault(); void select(items[0])}
            }}/>
        </label>
        <button className="icon-button" type="button" aria-label="Close chat search" onClick={onClose}><X size={19}/></button>
      </div>
      <div className="chat-search-tools">
        <div className="chat-search-filters" aria-label="Search by file type">
          {filters.map(filter => <button key={filter.label} type="button" aria-pressed={kind === filter.kind}
            onClick={() => {resetSelection(); setKind(filter.kind)}}>{filter.label}</button>)}
        </div>
        {items.length > 0 && <div className="chat-search-navigation">
          <button className="chat-search-count" type="button" aria-expanded={expanded} aria-controls={expanded ? 'chat-search-results' : undefined}
            onClick={() => setExpanded(value => !value)}>
            {active >= 0 ? (active + 1) + ' of ' : ''}{items.length}{hasMore ? '+' : ''}{active < 0 ? ' matches' : ''}
          </button>
          <button className="icon-button" type="button" aria-label="Newer match" disabled={active <= 0 || jumping}
            onClick={() => void select(items[active - 1])}><ChevronUp size={18}/></button>
          <button className="icon-button" type="button" aria-label="Older match" disabled={active + 1 >= items.length || jumping}
            onClick={() => void select(items[active + 1])}><ChevronDown size={18}/></button>
        </div>}
      </div>
      {error && <p className="chat-search-status" role="alert">{error}</p>}
      {hasCriteria && expanded && <div className="chat-search-results" id="chat-search-results">
        {!items.length && !error && <p className="chat-search-status" role="status">
          {loading ? 'Searching…' : connected ? 'No matches' : 'No matches in offline history'}
        </p>}
        {items.map(message => {
          const Icon = kindIcon(message.attachment?.kind)
          return <button type="button" key={message.id} className="chat-search-result" disabled={jumping}
            aria-current={selected === message.id ? 'true' : undefined} onClick={() => void select(message)}>
            {message.attachment && <span className="result-icon"><Icon size={17}/></span>}
            <span className="chat-search-snippet">
              {message.attachment && <strong><MatchText text={excerpt(message.attachment.filename, term)} query={term}/></strong>}
              {message.body && <span><MatchText text={excerpt(message.body, term)} query={term}/></span>}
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
