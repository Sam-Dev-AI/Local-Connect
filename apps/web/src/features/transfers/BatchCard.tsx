import {memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent} from 'react'
import {Check, CheckCheck, CheckSquare, ChevronDown, Clock, Copy, Download, File as FileIcon, Image as ImageIcon, Layers, Play, RotateCcw, Trash2} from 'lucide-react'
import {isBundledAndroidApp} from '../../../../android'
import {api, fileUrl, sizeLabel, type Attachment, type Message} from '../../shared/api'
import {downloadDefault, openActionMenu, saveAs, saveToGallery} from './files'
import {getJobPreviewUrl, jobKind, type Job} from './queue'
import {
  androidCachedPreviewUrl,
  isPreviewDecoded,
  loadLocalPreview,
  markPreviewDecoded,
  peekPreviewUrl,
} from './previewCache'

const ANDROID_BUNDLED = isBundledAndroidApp()

type TileEntry =
  | {id: string; kind: 'sent'; file: Attachment; createdAt: number}
  | {id: string; kind: 'pending'; job: Job; fileKind: string; createdAt: number}

const AlbumTile = memo(function AlbumTile({
  entry,
  connected,
  overflowCount,
  suppressClickRef,
  onOpen,
  onQueueAction,
}: {
  entry: TileEntry
  connected: boolean
  overflowCount?: number
  suppressClickRef: React.RefObject<boolean>
  onOpen: (file: Attachment) => void
  onQueueAction?: (job: Job, kind: 'retry' | 'cancel') => void
}) {
  const file = entry.kind === 'sent' ? entry.file : null
  const job = entry.kind === 'pending' ? entry.job : null
  const fileKind = entry.kind === 'sent' ? entry.file.kind : entry.fileKind
  const isVideo = fileKind === 'video'
  const isPhoto = fileKind === 'photo'
  const isError = job?.state === 'attention'

  const [localPreview, setLocalPreview] = useState(() => (isPhoto ? peekPreviewUrl(entry.id) : ''))
  const [imgState, setImgState] = useState<'loading' | 'loaded' | 'error'>(() =>
    isPhoto && (isPreviewDecoded(entry.id) || !!peekPreviewUrl(entry.id) || (job && (!!job.has_thumb || !!job.file)))
      ? 'loaded'
      : 'loading',
  )
  const [retryAttempt, setRetryAttempt] = useState(0)
  const retryTimer = useRef<number | undefined>(undefined)
  const lastGoodSrc = useRef('')

  useEffect(() => () => { if (retryTimer.current !== undefined) window.clearTimeout(retryTimer.current) }, [])

  useEffect(() => {
    if (!isPhoto || !file) return
    const cachedUrl = peekPreviewUrl(file.id)
    if (cachedUrl) {
      setLocalPreview(prev => (prev === cachedUrl ? prev : cachedUrl))
      return
    }
    let active = true
    void loadLocalPreview(file).then(url => {
      if (active && url) setLocalPreview(url)
    })
    return () => { active = false }
  }, [file, isPhoto])

  const src = useMemo(() => {
    if (!isPhoto) return ''
    if (localPreview) return localPreview
    if (job) {
      const pendingUrl = getJobPreviewUrl(job)
      if (pendingUrl) return pendingUrl
    }
    if (file) {
      const base = ANDROID_BUNDLED && (file.has_preview || connected)
        ? androidCachedPreviewUrl(file.id)
        : (file.has_preview && connected ? fileUrl(file.id, 'preview') : '')
      if (!base) return lastGoodSrc.current
      if (retryAttempt > 0 && !base.startsWith('blob:')) {
        return base + (base.includes('?') ? '&' : '?') + 'r=' + retryAttempt
      }
      return base
    }
    return lastGoodSrc.current
  }, [isPhoto, localPreview, job, file, connected, retryAttempt])

  const imgRef = useCallback((node: HTMLImageElement | null) => {
    if (node && node.complete && node.naturalWidth > 0) {
      markPreviewDecoded(entry.id)
      lastGoodSrc.current = node.currentSrc || node.src
      setImgState(prev => (prev === 'loaded' ? prev : 'loaded'))
    }
  }, [entry.id])

  return (
    <button
      type="button"
      className={'album-tile' + (isVideo ? ' is-video' : '') + (overflowCount ? ' has-overflow' : '')}
      aria-label={overflowCount ? `View all media (${overflowCount + 1} more)` : `Open ${file?.filename || job?.name || 'media'}`}
      onClick={() => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false
          return
        }
        if (file) onOpen(file)
        else if (job && isError) onQueueAction?.(job, 'retry')
      }}
    >
      {isPhoto && src ? (
        <img
          ref={imgRef}
          src={src}
          alt={file?.filename || job?.name || ''}
          loading="eager"
          decoding="sync"
          draggable={false}
          className={imgState === 'loaded' || !!lastGoodSrc.current || src.startsWith('blob:') ? 'loaded' : ''}
          onLoad={e => {
            markPreviewDecoded(entry.id)
            lastGoodSrc.current = e.currentTarget.currentSrc || src
            setImgState('loaded')
          }}
          onError={() => {
            if (lastGoodSrc.current) return
            if (connected && file && retryAttempt < 3 && !src.startsWith('blob:')) {
              if (retryTimer.current !== undefined) window.clearTimeout(retryTimer.current)
              retryTimer.current = window.setTimeout(() => setRetryAttempt(n => n + 1), 900 * (retryAttempt + 1))
            } else {
              setImgState('error')
            }
          }}
        />
      ) : (
        <span className="album-tile-fallback">
          {isVideo ? <Play size={26}/> : <ImageIcon size={22}/>}
          {isVideo && <small>{sizeLabel(file?.size ?? job?.size ?? 0)}</small>}
        </span>
      )}
      {isVideo && src && <span className="album-video-badge" aria-hidden="true"><Play size={16}/></span>}
      {isError && (
        <span className="album-overflow-badge" style={{background: 'rgba(155, 44, 44, 0.72)'}} aria-label="Tap to retry">
          <RotateCcw size={18}/>
        </span>
      )}
      {overflowCount && overflowCount > 0 ? (
        <span className="album-overflow-badge" aria-hidden="true">+{overflowCount}</span>
      ) : null}
    </button>
  )
})

export const BatchCard = memo(function BatchCard({
  members,
  pendingJobs = [],
  connected,
  own,
  time,
  createdAtIso,
  selecting,
  isSelected,
  onOpen,
  onQueueAction,
  onSelectGroup,
  onTrashGroup,
  onMenuChange,
  notify,
}: {
  members: Message[]
  pendingJobs?: Job[]
  connected: boolean
  own: boolean
  time: string
  createdAtIso?: string
  selecting?: boolean
  isSelected?: boolean
  onOpen: (file: Attachment) => void
  onQueueAction?: (job: Job, kind: 'retry' | 'cancel') => void
  onSelectGroup?: (messages: Message[]) => void
  onTrashGroup?: (messages: Message[]) => void
  onMenuChange?: (open: boolean) => void
  notify: (message: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [loaded, setLoaded] = useState<Message[]>()
  const [saving, setSaving] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const holdRef = useRef<{timer: number; x: number; y: number; pointer: number} | null>(null)
  const longPressedRef = useRef(false)

  // Only hydrate missing batch items once nothing is actively uploading in this batch.
  useEffect(() => {
    const batchId = members[0]?.batch_id
    if (!connected || !batchId || loaded || pendingJobs.length > 0 || members.length >= 2) return
    let active = true
    void api<Message[]>('/batches/' + batchId)
      .then(full => { if (active) setLoaded(full) })
      .catch(() => {})
    return () => { active = false }
  }, [connected, members, pendingJobs.length, loaded])

  const latest = new Map(loaded?.map(item => [item.id, item]))
  for (const item of members) latest.set(item.id, item)
  const items = [...latest.values()]
  const files = items.flatMap(item => (item.attachment ? [item.attachment] : []))

  const seenMemberIds = new Set(items.map(m => m.id))
  const activePending = pendingJobs.filter(j => !seenMemberIds.has(j.id))

  // Build one unified, deterministically ordered tile list so tiles NEVER jump slots during upload -> complete.
  const entries = useMemo<TileEntry[]>(() => {
    const all: TileEntry[] = []
    for (const item of items) {
      if (!item.attachment) continue
      all.push({
        id: item.attachment.id,
        kind: 'sent',
        file: item.attachment,
        createdAt: Date.parse(item.created_at) || 0,
      })
    }
    for (const job of activePending) {
      all.push({
        id: job.id,
        kind: 'pending',
        job,
        fileKind: jobKind(job),
        createdAt: job.created || 0,
      })
    }
    all.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    return all
  }, [items, activePending])

  const visualEntries = entries.filter(e => {
    const k = e.kind === 'sent' ? e.file.kind : e.fileKind
    return k === 'photo' || k === 'video'
  })
  const docEntries = entries.filter(e => {
    const k = e.kind === 'sent' ? e.file.kind : e.fileKind
    return k !== 'photo' && k !== 'video'
  })

  const totalCount = entries.length
  const totalSize = entries.reduce((sum, e) => sum + (e.kind === 'sent' ? e.file.size : e.job.size), 0)
  const allPhotos = totalCount > 0 && entries.every(e => (e.kind === 'sent' ? e.file.kind : e.fileKind) === 'photo')
  const hasPending = activePending.length > 0
  const anyError = activePending.some(j => j.state === 'attention')
  const anySending = activePending.some(j => j.state === 'sending')
  const allDelivered = !hasPending && items.length > 0 && items.every(item => item.delivered_at)

  const visibleVisual = visualEntries.slice(0, 4)
  const hiddenCount = visualEntries.length > 4 ? visualEntries.length - 4 : 0
  const gridClass = visibleVisual.length === 1
    ? 'count-1'
    : visibleVisual.length === 2
      ? 'count-2'
      : visibleVisual.length === 3
        ? 'count-3'
        : 'count-4'

  const cancelHold = () => {
    if (holdRef.current) window.clearTimeout(holdRef.current.timer)
    holdRef.current = null
  }

  useEffect(() => () => cancelHold(), [])

  useEffect(() => {
    if (!menuOpen) return
    const close = () => menuRef.current?.hidePopover()
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [menuOpen])

  function showMenu(focus = false, point?: {x: number; y: number}) {
    const popup = menuRef.current
    const button = triggerRef.current
    if (!popup || !button) return
    if (popup.matches(':popover-open')) {
      if (!point) return
      popup.hidePopover()
    }
    openActionMenu(popup, button, own, focus, point)
  }

  function onPointerDown(event: PointerEvent<HTMLElement>) {
    if (menuRef.current?.contains(event.target as Node)) return
    longPressedRef.current = false
    cancelHold()
    if (event.pointerType !== 'touch' || !event.isPrimary || triggerRef.current?.contains(event.target as Node)) return
    const timer = window.setTimeout(() => {
      longPressedRef.current = true
      showMenu()
    }, 500)
    holdRef.current = {timer, x: event.clientX, y: event.clientY, pointer: event.pointerId}
  }

  function onPointerMove(event: PointerEvent<HTMLElement>) {
    const active = holdRef.current
    if (active?.pointer === event.pointerId && Math.hypot(event.clientX - active.x, event.clientY - active.y) > 10) cancelHold()
  }

  function choose(action: () => void) {
    menuRef.current?.hidePopover()
    action()
  }

  async function load() {
    if (!connected || !members[0]?.batch_id) return files
    const full = await api<Message[]>('/batches/' + members[0].batch_id)
    setLoaded(full)
    return full.flatMap(item => (item.attachment ? [item.attachment] : []))
  }

  async function saveAll() {
    setSaving(true)
    try {
      const all = await load()
      let failed = 0
      for (const file of all) {
        try {
          if (/Android/i.test(navigator.userAgent) && (file.kind === 'photo' || file.kind === 'video')) await saveToGallery(file, connected)
          else await downloadDefault(file, connected)
        } catch { failed++ }
      }
      notify(failed ? (all.length - failed) + ' of ' + all.length + ' files saved' : all.length + ' files saved')
    } catch (error) {
      if ((error as Error).name !== 'AbortError') notify((error as Error).message)
    } finally { setSaving(false) }
  }

  async function saveFolder() {
    const picker = (window as Window & {showDirectoryPicker?: (options: {mode: 'readwrite'}) => Promise<FileSystemDirectoryHandle>}).showDirectoryPicker
    if (!picker || /Android/i.test(navigator.userAgent)) { await saveAll(); return }
    setSaving(true)
    try {
      const folder = await picker.call(window, {mode: 'readwrite'})
      const all = await load()
      for (const file of all) await saveAs(file, connected, folder)
      notify(all.length + ' files saved')
    } catch (error) {
      if ((error as Error).name !== 'AbortError') notify((error as Error).message)
    } finally { setSaving(false) }
  }

  async function copyFileNames() {
    try {
      const names = entries.map(e => e.kind === 'sent' ? e.file.filename : e.job.name).join('\n')
      await navigator.clipboard.writeText(names)
      notify('Copied file names')
    } catch (error) {
      notify((error as Error).message || 'Could not copy')
    }
  }

  const displayTimeIso = createdAtIso || members[0]?.created_at
  const statusMark = hasPending ? (
    <Clock size={13} className={'pending-mark' + (anyError ? ' error' : '')} aria-label={anyError ? 'Could not send' : 'Sending'}/>
  ) : own ? (
    allDelivered
      ? <CheckCheck size={15} className="delivered-mark" aria-label="Delivered"/>
      : <Check size={13} aria-label="Saved on laptop"/>
  ) : null

  const actionPopover = (
    <div
      ref={menuRef}
      popover="auto"
      className="message-menu"
      role="menu"
      onToggle={event => {
        const open = (event as unknown as ToggleEvent).newState === 'open'
        setMenuOpen(open)
        onMenuChange?.(open)
      }}
    >
      {files.length > 0 && (
        <button type="button" role="menuitem" disabled={saving || hasPending} onClick={() => choose(() => void saveFolder())}>
          <Download size={16}/> Save all ({files.length})
        </button>
      )}
      <button type="button" role="menuitem" onClick={() => choose(() => {
        setExpanded(v => !v)
        if (!expanded && !hasPending) void load().catch(error => notify(error.message))
      })}>
        <Layers size={16}/> {expanded ? 'Hide file list' : 'Show all files'}
      </button>
      <button type="button" role="menuitem" onClick={() => choose(() => void copyFileNames())}>
        <Copy size={16}/> Copy file names
      </button>
      {onSelectGroup && items.length > 0 && (
        <button type="button" role="menuitem" onClick={() => choose(() => onSelectGroup(items))}>
          <CheckSquare size={16}/> Select
        </button>
      )}
      {onTrashGroup && connected && items.length > 0 && (
        <button type="button" role="menuitem" className="danger" onClick={() => choose(() => onTrashGroup(items))}>
          <Trash2 size={16}/> Move to Trash
        </button>
      )}
    </div>
  )

  const wrapperProps = {
    onPointerDown,
    onPointerMove,
    onPointerUp: cancelHold,
    onPointerCancel: cancelHold,
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault()
      showMenu(false, {x: event.clientX, y: event.clientY})
    },
  }

  // WhatsApp-style full album preview bubble (unified for both sending and sent states!)
  if (visualEntries.length > 0) {
    return (
      <div className={'message-line ' + (own ? 'own' : 'incoming') + (isSelected ? ' is-selected' : '') + (hasPending ? ' pending-msg' : '')}>
        {selecting && items.length > 0 && (
          <button
            type="button"
            className={'select-check' + (isSelected ? ' checked' : '')}
            aria-label={isSelected ? 'Deselect group' : 'Select group'}
            onClick={() => onSelectGroup?.(items)}
          >
            {isSelected && <Check size={13}/>}
          </button>
        )}
        <article className="bubble batch-card album-card" {...wrapperProps}>
          <div className={'album-grid ' + gridClass}>
            {visibleVisual.map((entry, idx) => (
              <AlbumTile
                key={entry.id}
                entry={entry}
                connected={connected}
                overflowCount={idx === 3 && hiddenCount > 0 ? hiddenCount : undefined}
                suppressClickRef={longPressedRef}
                onOpen={onOpen}
                onQueueAction={onQueueAction}
              />
            ))}
          </div>
          {(docEntries.length > 0 || expanded) && (
            <ul className="batch-doc-list">
              {(expanded ? entries : docEntries).map(entry => (
                <li key={entry.id}>
                  <button
                    type="button"
                    onClick={() => {
                      if (entry.kind === 'sent') onOpen(entry.file)
                      else if (entry.job.state === 'attention') onQueueAction?.(entry.job, 'retry')
                    }}
                  >
                    <FileIcon size={14}/>
                    <span>{entry.kind === 'sent' ? entry.file.filename : entry.job.name}</span>
                    <small>{sizeLabel(entry.kind === 'sent' ? entry.file.size : entry.job.size)}</small>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="batch-footer album-footer">
            {hasPending ? (
              anyError ? (
                <button
                  type="button"
                  className="album-save-btn"
                  onClick={() => {
                    for (const job of activePending) {
                      if (job.state === 'attention') onQueueAction?.(job, 'retry')
                    }
                  }}
                >
                  <RotateCcw size={13}/> Retry failed
                </button>
              ) : (
                <span className="album-status-pill">{anySending ? 'Sending…' : connected ? 'Queued' : 'Waiting'}</span>
              )
            ) : (
              <button type="button" className="album-save-btn" disabled={saving} onClick={() => void saveFolder()}>
                <Download size={13}/>
                {saving ? 'Saving…' : `Save all (${files.length})`}
              </button>
            )}
            <span className="batch-size-note">{sizeLabel(totalSize)}</span>
            <span className="message-meta">
              <time dateTime={displayTimeIso}>{time}</time>
              <span className="status-tick-wrap">{statusMark}</span>
            </span>
            <button
              ref={triggerRef}
              type="button"
              className="icon-button message-trigger album-menu-trigger"
              aria-label="More options for group"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => showMenu(true)}
            >
              <ChevronDown size={15}/>
            </button>
          </div>
        </article>
        {actionPopover}
      </div>
    )
  }

  // Non-media file batch (documents, archives, etc.)
  return (
    <div className={'message-line ' + (own ? 'own' : 'incoming') + (isSelected ? ' is-selected' : '') + (hasPending ? ' pending-msg' : '')}>
      {selecting && items.length > 0 && (
        <button
          type="button"
          className={'select-check' + (isSelected ? ' checked' : '')}
          aria-label={isSelected ? 'Deselect group' : 'Select group'}
          onClick={() => onSelectGroup?.(items)}
        >
          {isSelected && <Check size={13}/>}
        </button>
      )}
      <article className="bubble batch-card" {...wrapperProps}>
        <button className="batch-heading" type="button" aria-expanded={expanded} onClick={() => {
          if (longPressedRef.current) { longPressedRef.current = false; return }
          setExpanded(!expanded)
          if (!expanded && !hasPending) void load().catch(error => notify(error.message))
        }}>
          <Layers size={18}/>
          <span>
            <strong>{totalCount} {allPhotos ? (totalCount === 1 ? 'photo' : 'photos') : (totalCount === 1 ? 'file' : 'files')}</strong>
            <small>{sizeLabel(totalSize)}{hasPending ? (anyError ? ' · Needs retry' : anySending ? ' · Sending…' : ' · Queued') : ''}</small>
          </span>
          <ChevronDown size={16}/>
        </button>
        {expanded && <ul>{entries.map(entry => (
          <li key={entry.id}>
            <button type="button" onClick={() => {
              if (entry.kind === 'sent') onOpen(entry.file)
              else if (entry.job.state === 'attention') onQueueAction?.(entry.job, 'retry')
            }}>
              {entry.kind === 'sent' ? entry.file.filename : entry.job.name}
            </button>
          </li>
        ))}</ul>}
        <div className="batch-footer">
          {hasPending ? (
            anyError ? (
              <button type="button" className="button secondary" onClick={() => {
                for (const job of activePending) if (job.state === 'attention') onQueueAction?.(job, 'retry')
              }}>
                <RotateCcw size={13}/> Retry failed
              </button>
            ) : <span/>
          ) : (
            <button type="button" className="button secondary" disabled={saving} onClick={() => void saveFolder()}>
              <Download size={14}/>{saving ? 'Saving…' : 'Save all'}
            </button>
          )}
          <span className="message-meta">
            <time dateTime={displayTimeIso}>{time}</time>
            <span className="status-tick-wrap">{statusMark}</span>
          </span>
          <button
            ref={triggerRef}
            type="button"
            className="icon-button message-trigger album-menu-trigger"
            aria-label="More options for group"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => showMenu(true)}
          >
            <ChevronDown size={15}/>
          </button>
        </div>
      </article>
      {actionPopover}
    </div>
  )
})
