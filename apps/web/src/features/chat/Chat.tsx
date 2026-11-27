import {createPortal} from 'react-dom'
import {useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent} from 'react'
import {useVirtualizer} from '@tanstack/react-virtual'
import {ArrowDown, ArrowDownToLine, ArrowUpRight, Bookmark, Check, ChevronsLeftRight, Clipboard, Download, Ellipsis, FileUp, HardDriveDownload, LoaderCircle, MessageSquare, Paperclip, Play, Send, Trash2, X} from 'lucide-react'
import {api, fileUrl, sizeLabel, upload, type Message, type Session, type TransferProgress} from '../../shared/api'
import {cacheEntry, readFile, removeCached} from '../../shared/storage'
import {kindIcon} from '../library/Library'
import {cacheFile, saveAs} from '../transfers/files'
import type {useTimeline} from './useTimeline'

type Row = {key: string; date: string; type: 'date'} | {key: string; date: string; type: 'message'; message: Message}
type Props = {timeline: ReturnType<typeof useTimeline>; session: Session; mobile: boolean; timezone: string;
  notify: (message: string) => void; focus: string | null; onFocused: () => void}
const duration = (seconds: number) => seconds < 60 ? Math.ceil(seconds) + 's' : Math.ceil(seconds / 60) + 'm'

function Transfer({progress}: {progress: TransferProgress}) {
  const {loaded, total, speed} = progress
  const percent = total ? Math.min(100, Math.floor(loaded / total * 100)) : 100
  return <div className="transfer">
    <div className="transfer-top"><span>{percent}%</span><span>{loaded < total && speed > 0 ? (speed / 1e6).toFixed(1) + ' MB/s · ' + duration((total - loaded) / speed) + ' left' : 'Finishing…'}</span></div>
    <progress value={percent} max={100}/>
  </div>
}

function AttachmentCard({message, props}: {message: Message; props: Props}) {
  const file = message.attachment!
  const Icon = kindIcon(file.kind)
  const [cached, setCached] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [menu, setMenu] = useState(false)
  const [player, setPlayer] = useState<{src: string; local: boolean}>()
  const [progress, setProgress] = useState<TransferProgress>()
  const [busy, setBusy] = useState(false)
  const refresh = () => void cacheEntry(file.id).then(entry => {
    setCached(!!entry)
    setPinned(!!entry?.pinned)
  }).catch(() => {})
  useEffect(() => {
    refresh()
    const event = window.setInterval(refresh, 3500)
    return () => window.clearInterval(event)
  }, [file.id])
  useEffect(() => () => { if (player?.local) URL.revokeObjectURL(player.src) }, [player])

  async function download(keep: boolean) {
    setMenu(false)
    setBusy(true)
    setProgress({loaded: 0, total: file.size, speed: 0})
    try {
      await cacheFile(file, {mobile: props.mobile, pinned: keep, progress: setProgress})
      props.notify(keep ? 'Kept offline' : 'Downloaded to app')
      refresh()
    } catch (error) { props.notify((error as Error).message) }
    finally { setBusy(false); setProgress(undefined) }
  }
  async function exportFile() {
    setMenu(false)
    try { await saveAs(file) } catch (error) {
      if ((error as Error).name !== 'AbortError') props.notify((error as Error).message)
    }
  }
  async function open() {
    try {
      const playable = ['photo', 'video', 'audio'].includes(file.kind)
      if (!playable) return await exportFile()
      const local = await readFile(file)
      if (!local && !props.timeline.connected) throw new Error('Download this file while connected to open it offline.')
      const src = local ? URL.createObjectURL(local.slice(0, local.size, file.mime)) :
        file.kind === 'photo' && !file.has_preview ? '' : fileUrl(file.id, 'inline')
      if (!src) return await exportFile()
      setPlayer({src, local: !!local})
    } catch (error) { props.notify((error as Error).message) }
  }
  return <div className="attachment">
    {file.has_preview && props.timeline.connected && <button className="preview" onClick={() => void open()} aria-label={'Open ' + file.filename}>
      <img src={fileUrl(file.id, 'preview')} alt="" loading="lazy"/>
    </button>}
    <div className="file-row">
      <button className="file-info" onClick={() => void open()} title={file.filename}>
        <span className="file-icon"><Icon size={21}/></span>
        <span className="file-text"><strong>{file.filename}</strong><small>{sizeLabel(file.size)}{pinned ? ' · Offline' : cached ? ' · Downloaded' : ''}</small></span>
      </button>
      <button className="icon-button file-action" title={cached ? 'Save as' : 'Download to app'} disabled={busy} onClick={() => cached ? void exportFile() : void download(false)}>
        {busy ? <LoaderCircle size={18} className="spin"/> : cached ? <ArrowUpRight size={18}/> : <ArrowDownToLine size={18}/>}
      </button>
      <button className="icon-button file-action" title="Attachment actions" aria-expanded={menu} onClick={() => setMenu(!menu)}><Ellipsis size={19}/></button>
    </div>
    {progress && <Transfer progress={progress}/>}
    {menu && <div className="file-menu">
      {['photo', 'video', 'audio'].includes(file.kind) && <button onClick={() => {setMenu(false); void open()}}><Play size={15}/> Open</button>}
      <button onClick={() => void download(false)} disabled={busy}><Download size={15}/> Download to app</button>
      <button onClick={() => void exportFile()}><ArrowDownToLine size={15}/> Save as…</button>
      <button onClick={() => void download(true)} disabled={busy}><Bookmark size={15}/> Keep offline</button>
      {cached && <button onClick={() => {
        setMenu(false)
        void removeCached(file.id, true).then(refresh).catch(error => props.notify(error.message))
      }}><HardDriveDownload size={15}/> Free device space</button>}
      {props.session.is_owner && <button onClick={async () => {
        setMenu(false)
        try { await api('/files/' + file.id + '/clipboard', 'POST'); props.notify('Copied. Paste into an Explorer folder.') }
        catch (error) { props.notify((error as Error).message) }
      }}><Clipboard size={15}/> Copy file</button>}
      <button className="danger" onClick={() => {setMenu(false); void moveToTrash(message, props)}}><Trash2 size={15}/> Move to Trash</button>
    </div>}
    {player && createPortal(<div className="viewer" role="dialog" aria-modal="true" aria-label={file.filename} onClick={() => setPlayer(undefined)}>
      <div className="viewer-content" onClick={event => event.stopPropagation()}>
        <header><strong>{file.filename}</strong><button className="icon-button" title="Close viewer" onClick={() => setPlayer(undefined)}><X size={21}/></button></header>
        {file.kind === 'photo' ? <img src={player.src} alt={file.filename}/> : file.kind === 'video' ?
          <video src={player.src} controls autoPlay playsInline/> : <audio src={player.src} controls autoPlay/>}
      </div>
    </div>, document.body)}
  </div>
}

async function moveToTrash(message: Message, props: Props) {
  if (!confirm('Move this item to Trash? It can be restored for 30 days.')) return
  try {
    await api('/messages/' + message.id, 'DELETE')
    props.timeline.discard(message)
    props.notify('Moved to Trash')
  } catch (error) { props.notify((error as Error).message) }
}

export function Chat(props: Props) {
  const {timeline, session, timezone} = props
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [pending, setPending] = useState<{name: string; value: TransferProgress}>()
  const [dragging, setDragging] = useState(false)
  const [away, setAway] = useState(false)
  const [activeDay, setActiveDay] = useState('')
  const [highlight, setHighlight] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const initialScroll = useRef(false)
  const loadingFiles = useRef(false)
  const oldPage = useRef<string | null>(null)
  const focusTimer = useRef<number | undefined>(undefined)
  const formatting = useMemo(() => ({
    day: new Intl.DateTimeFormat('en-GB', {dateStyle: 'medium', timeZone: timezone}),
    time: new Intl.DateTimeFormat('en-GB', {timeStyle: 'short', timeZone: timezone}),
  }), [timezone])

  const rows = useMemo(() => {
    const next: Row[] = []
    let previous = ''
    const today = formatting.day.format(new Date())
    for (const message of timeline.messages) {
      const date = formatting.day.format(new Date(message.created_at))
      const display = date === today ? 'Today' : date
      if (date !== previous) next.push({key: 'day-' + date, date: display, type: 'date'})
      previous = date
      next.push({key: message.id, date: display, type: 'message', message})
    }
    return next
  }, [timeline.messages, formatting])
  const virtual = useVirtualizer({
    count: rows.length, getScrollElement: () => scroller.current, getItemKey: index => rows[index]?.key ?? index,
    estimateSize: index => rows[index]?.type === 'date' ? 44 : 85, overscan: 6,
    anchorTo: 'end', followOnAppend: true, scrollEndThreshold: 90,
  })
  useLayoutEffect(() => {
    if (!rows.length || timeline.loading || initialScroll.current) return
    initialScroll.current = true
    if (!props.focus) virtual.scrollToEnd()
  }, [rows.length, timeline.loading, props.focus, virtual])
  useLayoutEffect(() => {
    if (!props.focus) return
    const index = rows.findIndex(row => row.key === props.focus)
    if (index < 0) return
    virtual.scrollToIndex(index, {align: 'center'})
    setHighlight(props.focus)
    props.onFocused()
    window.clearTimeout(focusTimer.current)
    focusTimer.current = window.setTimeout(() => setHighlight(''), 2400)
  }, [props.focus, props.onFocused, rows, virtual])
  useEffect(() => () => window.clearTimeout(focusTimer.current), [])
  const visibleRows = virtual.getVirtualItems()

  function onScroll() {
    const area = scroller.current
    if (!area) return
    const atEnd = area.scrollHeight - area.scrollTop - area.clientHeight < 95
    setAway(!atEnd)
    const first = virtual.getVirtualItems().find(item => item.end > area.scrollTop + 10)
    setActiveDay(first ? rows[first.index]?.date ?? '' : '')
    if (timeline.connected && area.scrollTop < 360 && timeline.before && oldPage.current !== timeline.before && initialScroll.current) {
      oldPage.current = timeline.before
      void timeline.loadOlder().finally(() => {oldPage.current = null})
    }
  }
  async function send(event: FormEvent) {
    event.preventDefault()
    if (!draft.trim() || sending || !timeline.connected) return
    const body = draft.trim()
    setSending(true)
    try {
      const message = await api<Message>('/messages', 'POST', {id: crypto.randomUUID(), body})
      setDraft(current => current.trim() === body ? '' : current)
      timeline.add(message)
      requestAnimationFrame(() => virtual.scrollToEnd())
    } catch (error) { props.notify((error as Error).message) }
    finally { setSending(false) }
  }

  async function sendFiles(files: File[]) {
    if (!files.length || !timeline.connected || loadingFiles.current) return
    loadingFiles.current = true
    for (const file of files) {
      setPending({name: file.name, value: {loaded: 0, total: file.size, speed: 0}})
      try {
        const message = await upload(file, crypto.randomUUID(), value => setPending({name: file.name, value}))
        timeline.add(message)
        requestAnimationFrame(() => virtual.scrollToEnd())
        if (props.mobile && message.attachment) void cacheFile(message.attachment, {mobile: true, auto: true, source: file}).catch(() => {})
      } catch (error) { props.notify((error as Error).message) }
    }
    setPending(undefined)
    loadingFiles.current = false
  }

  return <section className={'chat' + (dragging ? ' dragging' : '')}
    onDragOver={event => {if (!timeline.connected || !event.dataTransfer.types.includes('Files')) return; event.preventDefault(); setDragging(true)}}
    onDragLeave={event => {if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false)}}
    onDrop={event => {event.preventDefault(); setDragging(false); void sendFiles([...event.dataTransfer.files])}}>
    <div className="chat-scroll" ref={scroller} onScroll={onScroll} aria-label="Chat history">
      {!rows.length ? <div className="empty-chat">
        <span className="empty-symbol"><ChevronsLeftRight size={36}/></span>
        <h1>{timeline.loading ? 'Loading your chat…' : 'A chat between your devices'}</h1>
        <p>{timeline.historyError || 'Send a message or attach a file. It will appear here on your paired devices.'}</p>
        {!timeline.loading && timeline.connected && <button className="button secondary" onClick={() => fileInput.current?.click()}><FileUp size={17}/> Choose a file</button>}
      </div> : <>
        {timeline.olderLoading && <span className="history-loading" role="status"><LoaderCircle className="spin" size={14}/> Loading older messages</span>}
        {activeDay && away && <div className="floating-day"><span>{activeDay}</span></div>}
        <div className="virtual-space" style={{height: virtual.getTotalSize()}}>
          {visibleRows.map(item => {
            const row = rows[item.index]
            if (!row) return null
            return <div className="virtual-row" key={row.key} data-index={item.index} ref={virtual.measureElement}
              style={{transform: 'translateY(' + item.start + 'px)'}}>
              {row.type === 'date' ? <div className="date-divider"><span>{row.date}</span></div> :
                <div className={'message-line ' + (row.message.device_id === session.id ? 'own' : 'incoming') + (highlight === row.key ? ' highlight' : '')}>
                  <article className="bubble">
                    <span className="message-device">{row.message.device_name}</span>
                    {row.message.attachment && <AttachmentCard message={row.message} props={props}/>}
                    {row.message.body && <p>{row.message.body}</p>}
                    <footer><time dateTime={row.message.created_at}>{formatting.time.format(new Date(row.message.created_at))}</time>
                      {row.message.device_id === session.id && <Check size={13}/>}
                      {!row.message.attachment && timeline.connected && <button className="message-delete" onClick={() => void moveToTrash(row.message, props)} title="Move to Trash"><Trash2 size={13}/></button>}
                    </footer>
                  </article>
                </div>}
            </div>
          })}
        </div>
      </>}
    </div>
    {(away || timeline.hasNewer) && <button className="jump button secondary" onClick={async () => {
      if (timeline.hasNewer) await timeline.reload().catch(error => props.notify(error.message))
      requestAnimationFrame(() => virtual.scrollToEnd())
    }}><ArrowDown size={16}/> Latest</button>}
    {dragging && <div className="drop-overlay"><FileUp size={35}/> Drop files to send</div>}
    <div className="composer-zone">
      {pending && <div className="pending" aria-live="polite"><strong>{pending.name}</strong><Transfer progress={pending.value}/></div>}
      {!timeline.connected && !timeline.loading && <div className="offline-strip"><MessageSquare size={14}/> Offline · reconnect to send</div>}
      <form className="composer" onSubmit={send}>
        <input type="file" ref={fileInput} multiple hidden onChange={event => {
          void sendFiles([...event.currentTarget.files ?? []])
          event.currentTarget.value = ''
        }}/>
        <button type="button" className="icon-button attach" disabled={!timeline.connected || !!pending} title="Attach files" onClick={() => fileInput.current?.click()}><Paperclip size={23}/></button>
        <textarea placeholder="Write a message…" value={draft} rows={1} maxLength={12000} aria-label="Message"
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {event.preventDefault(); event.currentTarget.form?.requestSubmit()}}}/>
        <button className="icon-button send" title="Send message" type="submit" disabled={!timeline.connected || !draft.trim() || sending}>{sending ? <LoaderCircle className="spin" size={20}/> : <Send size={20}/>}</button>
      </form>
    </div>
  </section>
}
