import {memo, useEffect, useRef, useState, type PointerEvent} from 'react'
import {AnimatePresence, motion} from 'framer-motion'
import gsap from 'gsap'
import {useGSAP} from '@gsap/react'
import {CalendarDays, Check, CheckCheck, CheckSquare, ChevronDown, Download, FolderOpen, Images, LayoutGrid, List, LoaderCircle, MessageSquare, Play, RotateCcw, Save, Search, SlidersHorizontal, Trash2, X} from 'lucide-react'

gsap.registerPlugin(useGSAP)
import {api, fileUrl, sizeLabel, type Attachment, type Message} from '../../shared/api'
import {ConfirmDialog} from '../../shared/ConfirmDialog'
import {readMessages} from '../../shared/storage'
import {browserDocumentType, downloadDefault, openActionMenu, openBrowserDocument, saveAs, saveToGallery} from '../transfers/files'
import {FileViewer} from '../transfers/FileViewer'
import {kindIcon} from '../transfers/kindIcon'
import {LibraryStorage} from './LibraryStorage'
import type {useDeviceArchive} from './useDeviceArchive'

const TYPES = [['', 'All files'], ['photo', 'Photos'], ['video', 'Videos'], ['audio', 'Audio'], ['document', 'Documents'], ['other', 'Other']]
const PAGE_SIZE = 50

type Mode = 'library' | 'trash'
type View = 'grid' | 'list'

function LibraryFileActions({file, connected, open, jump, onSelect, notify}: {
  file: Attachment; connected: boolean; open: () => void; jump: () => Promise<void>; onSelect: () => void; notify: (message: string) => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)

  function run(action: () => Promise<void>) {
    void action().catch(error => {if (error.name !== 'AbortError') notify(error.message)})
  }
  const saveGallery = async () => {
    const result = await saveToGallery(file, connected)
    notify(result === 'already_saved' ? 'Already saved in gallery' : 'Saved to gallery')
  }

  function choose(action: () => void) {
    popup.current?.hidePopover()
    trigger.current?.focus({preventScroll: true})
    action()
  }
  return <div className="library-file-actions">
    <button className="icon-button library-save library-menu-trigger" ref={trigger} title={'More options for ' + file.filename}
      aria-expanded={expanded} aria-controls={'file-actions-' + file.id} onClick={event => {
        if (!trigger.current || !popup.current) return
        if (popup.current.matches(':popover-open')) popup.current.hidePopover()
        else openActionMenu(popup.current, trigger.current, true, event.detail === 0)
      }}><ChevronDown size={15}/></button>
    <div className="message-menu" id={'file-actions-' + file.id} ref={popup} popover="auto" role="group" aria-label="File actions"
      onToggle={event => setExpanded(event.currentTarget.matches(':popover-open'))}
      onKeyDown={event => {if (event.key === 'Escape') trigger.current?.focus({preventScroll: true})}}>
      <button onClick={() => choose(open)}><Play size={15}/> {browserDocumentType(file) ? 'Open in browser' : 'Open'}</button>
      {(file.kind === 'photo' || file.kind === 'video') && (
        <button onClick={() => choose(() => run(saveGallery))}><Images size={15}/> Save to gallery</button>
      )}
      <button onClick={() => choose(() => run(() => saveAs(file, connected)))}><Save size={15}/> Save as…</button>
      <button onClick={() => choose(() => run(jump))}><MessageSquare size={15}/> Show in chat</button>
      <button onClick={() => choose(onSelect)}><CheckSquare size={15}/> Select</button>
    </div>
  </div>
}

const LibraryFileCard = memo(function LibraryFileCard({item, file, view, connected, dateLabel, selecting, isSelected, onToggleSelect, open, jump, notify}: {
  item: Message; file: Attachment; view: View; connected: boolean; dateLabel: string
  selecting: boolean; isSelected: boolean; onToggleSelect: (id: string) => void
  open: (file: Attachment) => void; jump: (id: string) => Promise<void>; notify: (value: string) => void
}) {
  const Icon = kindIcon(file.kind)
  const card = useRef<HTMLElement>(null)
  const hold = useRef<{timer: number; x: number; y: number; pointer: number} | null>(null)
  const longPressed = useRef(false)

  function cancelHold() {
    if (hold.current) window.clearTimeout(hold.current.timer)
    hold.current = null
  }

  function showMenu(point?: {x: number; y: number}, byKeyboard = false) {
    const trigger = card.current?.querySelector<HTMLButtonElement>('.library-menu-trigger')
    const menu = card.current?.querySelector<HTMLElement>('.message-menu')
    if (!trigger || !menu) return
    if (menu.matches(':popover-open')) {
      if (!point) return
      menu.hidePopover()
    }
    openActionMenu(menu, trigger, true, byKeyboard, point)
  }

  function press(event: PointerEvent<HTMLElement>) {
    const menu = card.current?.querySelector<HTMLElement>('.message-menu')
    const trigger = card.current?.querySelector<HTMLButtonElement>('.library-menu-trigger')
    if (menu?.contains(event.target as Node) || trigger?.contains(event.target as Node)) return
    longPressed.current = false
    cancelHold()
    if (event.pointerType !== 'touch' || !event.isPrimary) return
    const timer = window.setTimeout(() => {
      longPressed.current = true
      showMenu()
    }, 500)
    hold.current = {timer, x: event.clientX, y: event.clientY, pointer: event.pointerId}
  }

  function move(event: PointerEvent<HTMLElement>) {
    const active = hold.current
    if (active?.pointer === event.pointerId && Math.hypot(event.clientX - active.x, event.clientY - active.y) > 10) cancelHold()
  }

  return <article ref={card} className={'library-file' + (isSelected ? ' selected' : '')}
    onPointerDown={press} onPointerMove={move} onPointerUp={cancelHold} onPointerCancel={cancelHold}
    onContextMenu={event => {
      if (selecting) { event.preventDefault(); onToggleSelect(item.id); return }
      const menu = card.current?.querySelector<HTMLElement>('.message-menu')
      if (!menu || menu.contains(event.target as Node)) return
      event.preventDefault()
      if (longPressed.current || (event.nativeEvent instanceof globalThis.PointerEvent && event.nativeEvent.pointerType === 'touch')) return
      const byPointer = event.button === 2
      showMenu(byPointer ? {x: event.clientX, y: event.clientY} : undefined, !byPointer)
    }}
    onClickCapture={event => {
      if (selecting) {
        event.preventDefault()
        event.stopPropagation()
        onToggleSelect(item.id)
        return
      }
      const menu = card.current?.querySelector<HTMLElement>('.message-menu')
      if (!longPressed.current || menu?.contains(event.target as Node)) return
      longPressed.current = false
      event.preventDefault()
      event.stopPropagation()
      showMenu()
    }}>
    {selecting && <span className={'library-select-check' + (isSelected ? ' checked' : '')} aria-hidden="true">
      {isSelected && <Check size={13}/>}
    </span>}
    <button className="library-file-visual" type="button" aria-label={(selecting ? (isSelected ? 'Deselect ' : 'Select ') : 'Open ') + file.filename} onClick={() => open(file)}>
      {view === 'grid' && connected && file.has_preview ?
        <img src={fileUrl(file.id, 'preview')} alt="" loading="lazy" decoding="async"/> : <Icon size={view === 'grid' ? 29 : 19}/>}
    </button>
    <div className="library-file-details">
      <button className="file-name" title={file.filename} onClick={() => open(file)}>{file.filename}</button>
      <small>
        <span>{sizeLabel(file.size)}</span>
        <time dateTime={item.created_at}>{dateLabel}</time>
      </small>
    </div>
    {!selecting && <LibraryFileActions file={file} connected={connected} open={() => open(file)} jump={() => jump(item.id)} onSelect={() => onToggleSelect(item.id)} notify={notify}/>}
  </article>
})

export function Library({mode, owner, deviceArchive, connected, timezone, jump, notify, onRestore, revision}: {
  mode: Mode; connected: boolean; timezone: string; jump: (id: string) => Promise<void>;
  owner: boolean; deviceArchive: ReturnType<typeof useDeviceArchive>;
  notify: (value: string) => void; onRestore: () => void; revision: number
}) {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  const [from, setFrom] = useState('')
  const [until, setUntil] = useState('')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filterKey = JSON.stringify([mode, q, kind, from, until])
  const [view, setView] = useState<View>(() => {
    try { return localStorage.getItem('lt.libraryView') === 'list' ? 'list' : 'grid' }
    catch { return 'grid' }
  })
  const [result, setResult] = useState({filterKey, items: [] as Message[]})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [more, setMore] = useState(false)
  const [paging, setPaging] = useState(false)
  const [previewFile, setPreviewFile] = useState<Attachment>()
  const [restoring, setRestoring] = useState<string>()
  const [confirmEmpty, setConfirmEmpty] = useState(false)
  const [emptying, setEmptying] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [confirmBulk, setConfirmBulk] = useState<'trash' | 'purge'>()
  const [bulkBusy, setBulkBusy] = useState(false)
  const requestVersion = useRef(0)
  const resultsRef = useRef<HTMLElement>(null)
  const items = result.filterKey === filterKey ? result.items : []
  const selecting = selectMode || selected.size > 0
  const formatter = new Intl.DateTimeFormat('en-GB', {dateStyle: 'medium', timeZone: timezone})

  useGSAP(() => {
    if (loading || !items.length || !resultsRef.current) return
    const mm = gsap.matchMedia()
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      const cards = resultsRef.current?.querySelectorAll('.library-file, .result-row')
      if (!cards?.length) return
      gsap.from(Array.from(cards).slice(0, 24), {
        opacity: 0,
        y: 10,
        scale: 0.98,
        duration: 0.24,
        stagger: {each: 0.022, from: 'start'},
        ease: 'power2.out',
        clearProps: 'transform,opacity',
      })
    })
  }, {scope: resultsRef, dependencies: [loading, view, mode, filterKey], revertOnUpdate: true})

  function clearSelection() {
    setSelected(new Set())
    setSelectMode(false)
  }

  function toggleSelect(id: string) {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  useEffect(() => {
    clearSelection()
  }, [filterKey])

  useEffect(() => {
    if (!selecting) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') clearSelection() }
    const onBack = (event: Event) => { event.preventDefault(); clearSelection() }
    window.addEventListener('keydown', onKey)
    document.addEventListener('lt:back', onBack)
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('lt:back', onBack) }
  }, [selecting])

  function queryParams() {
    const params = new URLSearchParams({q, files_only: 'true'})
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
        setResult(previous => ({filterKey, items: [...previous.items, ...next]}))
        setMore(next.length === PAGE_SIZE)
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
        let next: Message[]
        if (mode === 'trash') next = connected ? await api<Message[]>('/trash') : []
        else if (from && until && from > until) throw new Error('Choose an end date on or after the start date.')
        else if (connected) next = await api<Message[]>('/search?' + queryParams())
        else {
          const dateKey = new Intl.DateTimeFormat('sv-SE', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'})
          const term = q.trim().toLowerCase()
          next = (await readMessages()).reverse().filter(message => {
            const file = message.attachment
            if (!file || (kind && file.kind !== kind) || !file.filename.toLowerCase().includes(term)) return false
            if (!from && !until) return true
            const date = dateKey.format(new Date(message.created_at))
            return (!from || date >= from) && (!until || date <= until)
          }).slice(0, PAGE_SIZE)
        }
        if (!cancelled) {
          setResult({filterKey, items: next})
          setMore(connected && mode === 'library' && next.length === PAGE_SIZE)
        }
      } catch (failure) { if (!cancelled) setError((failure as Error).message) }
      finally { if (!cancelled) setLoading(false) }
    }, 160)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [q, kind, from, until, mode, connected, timezone, revision])

  function chooseView(next: View) {
    setView(next)
    try { localStorage.setItem('lt.libraryView', next) } catch {}
  }

  async function restore(item: Message) {
    setRestoring(item.id)
    try {
      await api('/messages/' + item.id + '/restore', 'POST')
      setResult(previous => ({...previous, items: previous.items.filter(entry => entry.id !== item.id)}))
      onRestore()
      notify('Restored to chat')
    } catch (failure) { notify((failure as Error).message) }
    finally { setRestoring(undefined) }
  }

  async function emptyTrash() {
    setEmptying(true)
    try {
      await api('/trash', 'DELETE')
      setResult({filterKey, items: []})
      setMore(false)
      clearSelection()
      onRestore()
      notify('Trash emptied')
    } catch (failure) { notify((failure as Error).message) }
    finally { setEmptying(false) }
  }

  async function downloadSelected() {
    const picked = items.filter(item => selected.has(item.id) && item.attachment)
    if (!picked.length || bulkBusy) return
    setBulkBusy(true)
    let saved = 0
    try {
      for (const item of picked) {
        const file = item.attachment!
        try {
          if (/Android/i.test(navigator.userAgent) && (file.kind === 'photo' || file.kind === 'video')) await saveToGallery(file, connected)
          else await downloadDefault(file, connected)
          saved++
        } catch {}
      }
      notify(saved === picked.length ? `${saved} ${saved === 1 ? 'file' : 'files'} downloaded` : `${saved} of ${picked.length} files downloaded`)
      clearSelection()
    } finally { setBulkBusy(false) }
  }

  async function trashSelected() {
    const ids = [...selected]
    if (!ids.length || bulkBusy) return
    setBulkBusy(true)
    try {
      for (const id of ids) await api('/messages/' + id, 'DELETE')
      setResult(prev => ({...prev, items: prev.items.filter(entry => !selected.has(entry.id))}))
      clearSelection()
      onRestore()
      notify(`Moved ${ids.length} ${ids.length === 1 ? 'item' : 'items'} to Trash`)
    } catch (failure) { notify((failure as Error).message) }
    finally { setBulkBusy(false) }
  }

  async function restoreSelected() {
    const ids = [...selected]
    if (!ids.length || bulkBusy) return
    setBulkBusy(true)
    try {
      for (const id of ids) await api('/messages/' + id + '/restore', 'POST')
      setResult(prev => ({...prev, items: prev.items.filter(entry => !selected.has(entry.id))}))
      clearSelection()
      onRestore()
      notify(`Restored ${ids.length} ${ids.length === 1 ? 'item' : 'items'} to chat`)
    } catch (failure) { notify((failure as Error).message) }
    finally { setBulkBusy(false) }
  }

  async function purgeSelected() {
    const ids = [...selected]
    if (!ids.length || bulkBusy) return
    setBulkBusy(true)
    try {
      await api('/trash/delete', 'POST', {ids})
      setResult(prev => ({...prev, items: prev.items.filter(entry => !selected.has(entry.id))}))
      clearSelection()
      onRestore()
      notify(`Deleted ${ids.length} ${ids.length === 1 ? 'item' : 'items'} permanently`)
    } catch (failure) { notify((failure as Error).message) }
    finally { setBulkBusy(false) }
  }

  const library = mode === 'library'
  const empty = library ? (q || kind || from || until ? 'No files match these filters.' : 'No shared files yet.') : 'No items in Trash.'
  function open(file: Attachment) {
    if (!openBrowserDocument(file, connected)) setPreviewFile(file)
  }
  return <div className="library-page" onScroll={event =>
    event.currentTarget.querySelector<HTMLElement>('.message-menu:popover-open')?.hidePopover()}>
    <div className="page-content library-content">
      <header className="page-intro library-intro">
        <div>
          <h1>{library ? 'Shared files' : 'Trash'}</h1>
          {!library && <p className="section-description">Deleted items are kept for 30 days.</p>}
        </div>
        {!library && connected && items.length > 0 && (
          <div className="library-intro-actions">
            <button type="button" className={'icon-button' + (selecting ? ' active-filter' : '')}
              title="Select multiple" aria-label="Select multiple" aria-pressed={selecting}
              onClick={() => selecting ? clearSelection() : setSelectMode(true)}><CheckSquare size={18}/></button>
            <button type="button" className="button quiet" disabled={emptying} onClick={() => setConfirmEmpty(true)}>
              <Trash2 size={15}/> {emptying ? 'Emptying…' : 'Empty Trash'}
            </button>
          </div>
        )}
      </header>
      <AnimatePresence>
        {selecting && <motion.div className="selection-bar library-selection-bar" role="region" aria-label="Selected items"
          initial={{opacity: 0, y: -10}}
          animate={{opacity: 1, y: 0}}
          exit={{opacity: 0, y: -10}}
          transition={{duration: 0.16}}>
          <button type="button" className="icon-button" aria-label="Clear selection" onClick={clearSelection}><X size={18}/></button>
          <strong>{selected.size} selected</strong>
          <div className="selection-actions">
            <button type="button" className="icon-button" title={selected.size === items.length ? 'Deselect all' : 'Select all'}
              aria-label={selected.size === items.length ? 'Deselect all' : 'Select all'}
              onClick={() => setSelected(selected.size === items.length ? new Set() : new Set(items.map(item => item.id)))}>
              <CheckCheck size={18}/>
            </button>
            {library ? <>
              <button type="button" className="icon-button" title="Download selected" aria-label="Download selected"
                disabled={!selected.size || bulkBusy} onClick={() => void downloadSelected()}><Download size={18}/></button>
              {connected && <button type="button" className="icon-button danger" title="Move selected to Trash" aria-label="Move selected to Trash"
                disabled={!selected.size || bulkBusy} onClick={() => setConfirmBulk('trash')}><Trash2 size={18}/></button>}
            </> : <>
              <button type="button" className="icon-button" title="Restore selected" aria-label="Restore selected"
                disabled={!selected.size || bulkBusy} onClick={() => void restoreSelected()}><RotateCcw size={18}/></button>
              <button type="button" className="icon-button danger" title="Delete selected permanently" aria-label="Delete selected permanently"
                disabled={!selected.size || bulkBusy} onClick={() => setConfirmBulk('purge')}><Trash2 size={18}/></button>
            </>}
          </div>
        </motion.div>}
      </AnimatePresence>
      {library && <LibraryStorage owner={owner} connected={connected} device={deviceArchive}/>}
      {library && <section className="library-tools" aria-label="Library controls">
        <div className="library-search-row">
          <label className="search-field"><Search size={18} aria-hidden="true"/>
            <input type="search" placeholder="Search files" aria-label="Search files" value={q} maxLength={200} onChange={event => setQ(event.target.value)}/>
          </label>
          <div className="view-controls" role="group" aria-label="File layout">
            {items.length > 0 && <button type="button" className={'icon-button' + (selecting ? ' active-filter' : '')}
              title="Select multiple" aria-label="Select multiple" aria-pressed={selecting}
              onClick={() => selecting ? clearSelection() : setSelectMode(true)}><CheckSquare size={17}/></button>}
            <button type="button" className={'icon-button' + (filtersOpen || kind || from || until ? ' active-filter' : '')}
              title="Filters" aria-label="Filters" aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen(open => !open)}><SlidersHorizontal size={17}/></button>
            <button className="icon-button" title="Grid view" aria-pressed={view === 'grid'} onClick={() => chooseView('grid')}><LayoutGrid size={17}/></button>
            <button className="icon-button" title="List view" aria-pressed={view === 'list'} onClick={() => chooseView('list')}><List size={19}/></button>
          </div>
        </div>
        {(filtersOpen || kind || from || until) && <div className="library-filter-row">
          <div className="filters" aria-label="File type">{TYPES.map(([value, label]) =>
            <button key={value} className={'filter' + (value === kind ? ' active' : '')} aria-pressed={value === kind} onClick={() => setKind(value)}>{label}</button>)}</div>
          <details className="date-options">
            <summary><CalendarDays size={15}/> {from || until ? 'Date filtered' : 'Date'} <ChevronDown size={13}/></summary>
            <div className="date-filter">
              <label>From <input type="date" value={from} onChange={event => setFrom(event.target.value)}/></label>
              <label>To <input type="date" value={until} onChange={event => setUntil(event.target.value)}/></label>
              {(from || until) && <button className="button secondary" onClick={() => {setFrom(''); setUntil('')}}>Clear</button>}
            </div>
          </details>
        </div>}
      </section>}
      {!connected && <p className="helper">{library ? 'Showing file history saved on this device.' : 'Reconnect to view Trash.'}</p>}
      {error ? <p className="notice" role="alert">{error}</p> :
        <section ref={resultsRef} className="library-results" aria-label={library ? 'Files' : 'Deleted items'} aria-busy={loading}>
          {loading && !items.length && <div className={'library-skeleton ' + (library ? view : 'list')} role="status" aria-label="Loading">
            {Array.from({length: library && view === 'grid' ? 6 : 4}).map((_, i) => <div key={i} className="skeleton-card"/>)}
          </div>}
          {!loading && !items.length && <div className="empty-results">
            {library && <FolderOpen size={25}/>}<span>{!library && !connected ? 'Trash is unavailable offline.' : empty}</span>
          </div>}
          {items.length > 0 && (library ? <>
            <p className="results-count">{items.length} {items.length === 1 ? 'file' : 'files'} shown</p>
            <div className={'file-results ' + view}>{items.map(item => {
              const file = item.attachment
              if (!file) return null
              return <LibraryFileCard key={item.id} item={item} file={file} view={view} connected={connected}
                selecting={selecting} isSelected={selected.has(item.id)} onToggleSelect={toggleSelect}
                dateLabel={formatter.format(new Date(item.created_at))} open={open} jump={jump} notify={notify}/>
            })}</div>
          </> : <div className="result-list">
            {items.map(item => {
              const Icon = item.attachment ? kindIcon(item.attachment.kind) : MessageSquare
              const checked = selected.has(item.id)
              return <article className={'result-row' + (checked ? ' selected' : '')} key={item.id}
                onClick={selecting ? () => toggleSelect(item.id) : undefined}
                onContextMenu={event => { event.preventDefault(); toggleSelect(item.id) }}>
                {selecting && <span className={'library-select-check inline' + (checked ? ' checked' : '')} aria-hidden="true">
                  {checked && <Check size={13}/>}
                </span>}
                <span className="result-icon"><Icon size={19}/></span>
                <div className="result-main"><strong>{item.attachment?.filename ?? item.body}</strong>
                  <small>Deleted {formatter.format(new Date(item.deleted_at ?? item.created_at))}</small></div>
                {!selecting && <button className="button secondary" disabled={!!restoring} onClick={() => void restore(item)}><RotateCcw size={15}/> Restore</button>}
              </article>
            })}
          </div>)}
        </section>}
      {library && more && !loading && <button className="button secondary more-results" onClick={() => void nextPage()} disabled={paging}>{paging ? 'Loading…' : 'More files'}</button>}
    </div>
    {previewFile && <FileViewer file={previewFile}
      files={items.flatMap(item => item.attachment ? [item.attachment] : [])}
      onSelect={setPreviewFile}
      connected={connected} notify={notify} onClose={() => setPreviewFile(undefined)}/>}
    <ConfirmDialog
      open={confirmEmpty}
      title="Empty Trash"
      message="Permanently delete all items in Trash? This cannot be undone."
      confirmLabel="Empty Trash"
      danger
      onCancel={() => setConfirmEmpty(false)}
      onConfirm={() => {
        setConfirmEmpty(false)
        void emptyTrash()
      }}
    />
    <ConfirmDialog
      open={!!confirmBulk}
      title={confirmBulk === 'purge' ? 'Delete permanently' : 'Move to Trash'}
      message={confirmBulk === 'purge'
        ? `Permanently delete ${selected.size} selected ${selected.size === 1 ? 'item' : 'items'}? This cannot be undone.`
        : `Move ${selected.size} selected ${selected.size === 1 ? 'item' : 'items'} to Trash?`}
      confirmLabel={confirmBulk === 'purge' ? 'Delete' : 'Move to Trash'}
      danger
      onCancel={() => setConfirmBulk(undefined)}
      onConfirm={() => {
        const action = confirmBulk
        setConfirmBulk(undefined)
        if (action === 'purge') void purgeSelected()
        else if (action === 'trash') void trashSelected()
      }}
    />
  </div>
}
