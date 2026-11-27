import {useEffect, useRef, useState} from 'react'
import {Archive, File, Image, Music, RotateCcw, Search, Video} from 'lucide-react'
import {api, sizeLabel, type Message} from '../../shared/api'
import {readMessages} from '../../shared/storage'

const TYPES = [['', 'All'], ['photo', 'Photos'], ['video', 'Videos'], ['document', 'Documents'], ['audio', 'Audio'], ['other', 'Other']]
export const kindIcon = (kind?: string) => kind === 'photo' ? Image : kind === 'video' ? Video : kind === 'audio' ? Music : File

export function Library({mode, connected, timezone, jump, notify, onRestore, revision}: {
  mode: 'library' | 'trash'; connected: boolean; timezone: string; jump: (id: string) => Promise<void>;
  notify: (value: string) => void; onRestore: () => void; revision: number
}) {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  const [from, setFrom] = useState('')
  const [until, setUntil] = useState('')
  const [items, setItems] = useState<Message[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [more, setMore] = useState(false)
  const [paging, setPaging] = useState(false)
  const requestVersion = useRef(0)
  const formatter = new Intl.DateTimeFormat('en-GB', {dateStyle: 'medium', timeStyle: 'short', timeZone: timezone})
  const dateKey = (value: string) => {
    const parts = new Intl.DateTimeFormat('en', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(new Date(value))
    return ['year', 'month', 'day'].map(part => parts.find(entry => entry.type === part)?.value).join('-')
  }

  function queryParams() {
    const params = new URLSearchParams({q})
    if (kind) params.set('kind', kind)
    if (from) params.set('from_date', from)
    if (until) params.set('until_date', until)
    return params
  }

  async function nextPage() {
    const last = items.at(-1)
    if (!last || paging) return
    const version = requestVersion.current
    const params = queryParams()
    params.set('before', last.created_at + '|' + last.id)
    setPaging(true)
    try {
      const next = await api<Message[]>('/search?' + params)
      if (version === requestVersion.current) {
        setItems(previous => [...previous, ...next])
        setMore(next.length === 50)
      }
    } catch (error) {
      if (version === requestVersion.current) notify((error as Error).message)
    } finally {
      if (version === requestVersion.current) setPaging(false)
    }
  }

  useEffect(() => {
    requestVersion.current++
    setPaging(false)
    setMore(false)
    let cancelled = false
    setLoading(true)
    setError('')
    const timer = window.setTimeout(async () => {
      try {
        const params = queryParams()
        const next = mode === 'trash' ? connected ? await api<Message[]>('/trash') : [] :
          connected ? await api<Message[]>('/search?' + params) :
          (await readMessages()).reverse().filter(message => {
            const name = message.attachment?.filename ?? ''
            const date = dateKey(message.created_at)
            return (!kind || message.attachment?.kind === kind) && (!from || date >= from) && (!until || date <= until) &&
              (message.body + ' ' + name).toLowerCase().includes(q.trim().toLowerCase())
          }).slice(0, 50)
        if (!cancelled) {
          setItems(next)
          setMore(connected && mode === 'library' && next.length === 50)
        }
      } catch (failure) { if (!cancelled) setError((failure as Error).message) }
      finally { if (!cancelled) setLoading(false) }
    }, 170)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [q, kind, from, until, mode, connected, timezone, revision])

  return <div className="library-page">
    <div className="section-kicker">{mode === 'trash' ? <Archive size={15}/> : <Search size={15}/>} {mode === 'trash' ? 'Recently deleted' : 'Chat library'}</div>
    <h1>{mode === 'trash' ? 'Trash' : 'Find a message or file'}</h1>
    {mode === 'trash' ? <p className="section-description">Deleted items are kept for 30 days.</p> :
      <><div className="search-field"><Search size={19}/><input placeholder="Search messages and filenames" value={q} onChange={event => setQ(event.target.value)} aria-label="Search messages and filenames"/></div>
        <div className="filters">{TYPES.map(([value, label]) => <button key={value} className={'filter' + (value === kind ? ' active' : '')} onClick={() => setKind(value)}>{label}</button>)}</div>
        <div className="date-filter"><label>From <input type="date" value={from} onChange={event => setFrom(event.target.value)}/></label><label>To <input type="date" value={until} onChange={event => setUntil(event.target.value)}/></label></div></>}
    {!connected && <p className="helper">{mode === 'trash' ? 'Reconnect to view Trash.' : 'Searching conversation data saved on this device.'}</p>}
    {error && <p className="notice">{error}</p>}
    {!error && <div className="result-list" aria-busy={loading}>
      {!items.length && <div className="empty-results">{loading ? 'Loading…' : mode === 'trash' ? 'No items in Trash.' : 'No matching messages or files.'}</div>}
      {items.map(item => {
        const Icon = kindIcon(item.attachment?.kind)
        return <button className="result-row" key={item.id} onClick={async () => {
          try {
            if (mode === 'trash') {
              await api('/messages/' + item.id + '/restore', 'POST')
              setItems(current => current.filter(entry => entry.id !== item.id))
              onRestore()
              notify('Restored to chat')
            } else await jump(item.id)
          } catch (failure) { notify((failure as Error).message) }
        }}>
          <span className="result-icon"><Icon size={20}/></span>
          <span className="result-main"><strong>{item.attachment?.filename ?? item.body}</strong><small>{formatter.format(new Date(item.created_at))}{item.attachment ? ' · ' + sizeLabel(item.attachment.size) : ''}</small></span>
          {mode === 'trash' && <RotateCcw size={18}/>}
        </button>
      })}
    </div>}
    {more && !loading && <button className="button secondary more-results" onClick={() => void nextPage()} disabled={paging}>{paging ? 'Loading…' : 'More results'}</button>}
  </div>
}
