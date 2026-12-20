import {Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type PointerEvent} from 'react'
import {useVirtualizer} from '@tanstack/react-virtual'
import {AnimatePresence, motion} from 'framer-motion'
import {ArrowDown, Bookmark, Check, CheckCheck, CheckSquare, ChevronDown, Clipboard, Clock, Copy, ExternalLink, FileUp, FolderOpen, HardDriveDownload, Image as ImageIcon, Images, Layers, LoaderCircle, MessageSquare, Paperclip, Pencil, Play, RotateCcw, Save, Send, Share2, Trash2, X} from 'lucide-react'
import {isBundledAndroidApp} from '../../../../android'
import {api, fileUrl, messageOrder, sizeLabel, TEMP_THREAD_ID, type Attachment, type Message, type Session, type TransferProgress} from '../../shared/api'
import {removeCached} from '../../shared/storage'
import {kindIcon} from '../transfers/kindIcon'
import {browserDocumentType, cacheFile, canNativeOpenFile, canShare, openActionMenu, openBrowserDocument, openNativeFile, saveAs, saveToGallery, shareAttachment, shareTextMessage} from '../transfers/files'
import {AttachSheet, readNativeFile, type NativeEntry} from './AttachSheet'
import {ChatSearch, MatchText} from './ChatSearch'
import {ConfirmDialog} from '../../shared/ConfirmDialog'
import {BatchCard} from '../transfers/BatchCard'
import {getJobPreviewUrl, jobKind, useTransferQueue, type Job} from '../transfers/queue'
import {androidCachedPreviewUrl, computePhotoBox, isPreviewDecoded, loadLocalPreview, markPreviewDecoded, peekPreviewUrl, readDims, refreshMediaIndex, saveDims, useMediaStatus} from '../transfers/previewCache'
import type {useTimeline} from './useTimeline'

const FileViewer = lazy(() => import('../transfers/FileViewer').then(m => ({default: m.FileViewer})))

type Row =
  | {key: string; date: string; type: 'date'}
  | {key: string; date: string; type: 'message'; message: Message; batch?: Message[]; pending?: boolean; failed?: boolean}
  | {key: string; date: string; type: 'pending-file'; job: Job; createdAt: string}
  | {key: string; date: string; type: 'pending-batch'; jobs: Job[]; createdAt: string}

type Props = {timeline: ReturnType<typeof useTimeline>; session: Session; mobile: boolean; timezone: string; active: boolean;
  notify: (message: string) => void; focus: string | null; onFocused: () => void;
  searchOpen: boolean; onSearchClose: () => void; notificationFile: string | null; onOpenedNotification: () => void}

const duration = (seconds: number) => seconds < 60 ? Math.ceil(seconds) + 's' : Math.ceil(seconds / 60) + 'm'
const ANDROID_BUNDLED = isBundledAndroidApp()

const OUTBOX_KEY = 'lt:outbox'
type OutboxItem = {id: string; body: string; created_at?: string; failed?: boolean; thread_id?: string}
function readOutbox(): OutboxItem[] {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY)
    return raw ? (JSON.parse(raw) as OutboxItem[]) : []
  } catch { return [] }
}
function writeOutbox(items: OutboxItem[]) {
  try {
    if (items.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(items))
    else localStorage.removeItem(OUTBOX_KEY)
  } catch {}
}

function messageSortKey(message: Message): string {
  return message.created_at + '|' + message.id
}

async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const items = [...(dataTransfer.items ?? [])]
  const entries = items
    .map(item => (item as DataTransferItem & {webkitGetAsEntry?: () => FileSystemEntry | null}).webkitGetAsEntry?.())
    .filter((entry): entry is FileSystemEntry => !!entry)
  if (!entries.length) return [...dataTransfer.files]

  const out: File[] = []
  async function walk(entry: FileSystemEntry): Promise<void> {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject))
      out.push(file)
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject))
        if (!batch.length) break
        for (const child of batch) await walk(child)
      }
    }
  }
  for (const entry of entries) await walk(entry)
  return out.length ? out : [...dataTransfer.files]
}

function Transfer({progress}: {progress: TransferProgress}) {
  const {loaded, total, speed} = progress
  const percent = total ? Math.min(100, Math.floor(loaded / total * 100)) : 100
  return <div className="transfer">
    <div className="transfer-top"><span>{percent}%</span><span>{loaded < total && speed > 0 ? (speed / 1e6).toFixed(1) + ' MB/s · ' + duration((total - loaded) / speed) + ' left' : 'Finishing…'}</span></div>
    <progress value={percent} max={100}/>
  </div>
}

const PendingFileCard = memo(function PendingFileCard({job, createdAt, time, connected, viewportW, viewportH, onAction}: {
  job: Job; createdAt: string; time: string; connected: boolean; viewportW: number; viewportH: number
  onAction: (job: Job, kind: 'retry' | 'cancel') => void
}) {
  const kind = jobKind(job)
  const isPhoto = kind === 'photo'
  const Icon = kindIcon(kind)
  const [thumbFailed, setThumbFailed] = useState(false)
  const thumbUrl = useMemo(() => (isPhoto ? getJobPreviewUrl(job) : ''), [isPhoto, job.id, job.has_thumb, job.file])
  const [dims, setDims] = useState<{w: number; h: number} | undefined>(() =>
    isPhoto ? (job.width && job.height ? {w: job.width, h: job.height} : readDims(job.id)) : undefined
  )
  useEffect(() => {
    if (isPhoto && job.width && job.height) {
      saveDims(job.id, job.width, job.height)
      setDims(prev => (prev && prev.w === job.width && prev.h === job.height ? prev : {w: job.width!, h: job.height!}))
    }
  }, [isPhoto, job.id, job.width, job.height])
  const box = isPhoto ? computePhotoBox(dims, viewportW, viewportH) : undefined
  const percent = job.size ? Math.min(100, Math.round(job.offset * 100 / job.size)) : 0
  const isError = job.state === 'attention'
  const isSending = job.state === 'sending'
  const statusText = isError
    ? (job.error || 'Could not send — tap retry')
    : isSending
      ? (percent + '%' + (job.speed ? ' · ' + sizeLabel(job.speed) + '/s' : ''))
      : (connected ? 'Queued' : 'Waiting for PC')

  return <div className="message-line own pending-msg">
    <article className={'message-item has-file pending-file-item' + (isPhoto ? ' has-preview is-photo' : '')}
      aria-label={'Sending ' + job.name}>
      <div className="bubble">
        <div className="attachment">
          {isPhoto && box ? (
            <div className="preview has-dims pending-photo-frame" style={{width: box.width, height: box.height}}>
              {thumbUrl && !thumbFailed ? (
                <img src={thumbUrl} alt="" decoding="sync" draggable={false}
                  onLoad={e => {
                    const {naturalWidth: w, naturalHeight: h} = e.currentTarget
                    if (w && h && !job.width && !job.height) {
                      saveDims(job.id, w, h)
                      setDims(prev => (prev && prev.w === w && prev.h === h ? prev : {w, h}))
                    }
                  }}
                  onError={() => setThumbFailed(true)}/>
              ) : (
                <span className="preview-placeholder" aria-hidden="true"><ImageIcon size={26}/></span>
              )}
              <div className="pending-photo-overlay">
                <div className="pending-photo-status">
                  {isSending ? (
                    <span className="pending-badge">{percent}%</span>
                  ) : isError ? (
                    <button type="button" className="pending-badge error" onClick={() => onAction(job, 'retry')} aria-label={'Retry ' + job.name}>
                      <RotateCcw size={13}/> Retry
                    </button>
                  ) : (
                    <span className="pending-badge"><Clock size={12}/> {connected ? 'Queued' : 'Waiting'}</span>
                  )}
                  <button type="button" className="pending-badge cancel" onClick={() => onAction(job, 'cancel')} aria-label={'Cancel ' + job.name}>
                    <X size={13}/>
                  </button>
                </div>
                {isSending && <progress className="pending-progress" max={100} value={percent} aria-label={'Sending ' + job.name}/>}
              </div>
            </div>
          ) : (
            <div className="attachment-file-row pending-file-row">
              <div className="file-info pending-info">
                <span className="file-icon"><Icon size={19}/></span>
                <span className="file-text">
                  <strong title={job.name}>{job.name}</strong>
                  <small>{sizeLabel(job.size)} · {statusText}</small>
                </span>
              </div>
              <div className="pending-inline-actions">
                {isError && (
                  <button type="button" className="icon-button" aria-label={'Retry ' + job.name} onClick={() => onAction(job, 'retry')}>
                    <RotateCcw size={15}/>
                  </button>
                )}
                <button type="button" className="icon-button" aria-label={'Cancel ' + job.name} onClick={() => onAction(job, 'cancel')}>
                  <X size={16}/>
                </button>
              </div>
            </div>
          )}
          {!isPhoto && isSending && (
            <div className="transfer">
              <progress value={percent} max={100} aria-label={'Sending ' + job.name}/>
            </div>
          )}
        </div>
        <div className="file-meta">
          <span className="message-meta">
            <time dateTime={createdAt}>{time}</time>
            <span className="status-tick-wrap">
              <Clock size={13} className={'pending-mark' + (isError ? ' error' : '')} aria-label={isError ? 'Could not send' : 'Waiting to send'}/>
            </span>
          </span>
        </div>
      </div>
    </article>
  </div>
})

const PendingBatchCard = memo(function PendingBatchCard({jobs, createdAt, time, connected, onAction}: {
  jobs: Job[]; createdAt: string; time: string; connected: boolean
  onAction: (job: Job, kind: 'retry' | 'cancel') => void
}) {
  const [expanded, setExpanded] = useState(false)
  const totalSize = jobs.reduce((sum, j) => sum + j.size, 0)
  const uploaded = jobs.reduce((sum, j) => sum + Math.min(j.size, j.offset), 0)
  const percent = totalSize ? Math.min(100, Math.round(uploaded * 100 / totalSize)) : 0
  const allPhotos = jobs.every(j => jobKind(j) === 'photo')
  const anyError = jobs.some(j => j.state === 'attention')
  const anySending = jobs.some(j => j.state === 'sending')

  return <div className="message-line own pending-msg">
    <article className="bubble batch-card pending-batch-card">
      <button className="batch-heading" type="button" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
        <Layers size={18}/>
        <span>
          <strong>{jobs.length} {allPhotos ? (jobs.length === 1 ? 'photo' : 'photos') : (jobs.length === 1 ? 'file' : 'files')}</strong>
          <small>{sizeLabel(totalSize)} · {anyError ? 'Needs retry' : anySending ? percent + '%' : connected ? 'Queued' : 'Waiting for PC'}</small>
        </span>
        <ChevronDown size={16}/>
      </button>
      {anySending && <div className="batch-progress"><progress max={100} value={percent}/></div>}
      {expanded && <ul>
        {jobs.map(job => {
          const pct = job.size ? Math.min(100, Math.round(job.offset * 100 / job.size)) : 0
          return <li key={job.id} className="pending-batch-row">
            <span title={job.name}>{job.name}</span>
            <small>{job.state === 'attention' ? 'Failed' : job.state === 'sending' ? pct + '%' : 'Waiting'}</small>
            {job.state === 'attention' && <button type="button" className="icon-button" aria-label={'Retry ' + job.name} onClick={() => onAction(job, 'retry')}><RotateCcw size={13}/></button>}
            <button type="button" className="icon-button" aria-label={'Cancel ' + job.name} onClick={() => onAction(job, 'cancel')}><X size={14}/></button>
          </li>
        })}
      </ul>}
      <div className="batch-footer">
        <button type="button" className="button secondary" onClick={() => {
          for (const job of jobs) onAction(job, anyError && job.state === 'attention' ? 'retry' : 'cancel')
        }}>
          {anyError ? <><RotateCcw size={13}/> Retry failed</> : <><X size={13}/> Cancel</>}
        </button>
        <span className="message-meta">
          <time dateTime={createdAt}>{time}</time>
          <span className="status-tick-wrap">
            <Clock size={13} className={'pending-mark' + (anyError ? ' error' : '')} aria-label={anyError ? 'Could not send' : 'Waiting to send'}/>
          </span>
        </span>
      </div>
    </article>
  </div>
})

type MessageCardProps = {
  message: Message
  sessionId: string
  isOwner: boolean
  mobile: boolean
  connected: boolean
  loading: boolean
  time: string
  highlighted: boolean
  fresh: boolean
  pending?: boolean
  failed?: boolean
  selecting: boolean
  isSelected: boolean
  query: string
  viewportW: number
  viewportH: number
  onToggleSelect: (id: string) => void
  onRetryPending: (id: string) => void
  onEdit: (message: Message) => void
  onOpen: (file: Attachment) => void
  onTrash: (message: Message) => void
  onMenuChange: (open: boolean) => void
  notify: (message: string) => void
}

const MessageCard = memo(function MessageCard({
  message, sessionId, isOwner, mobile, connected, loading, time, highlighted, fresh,
  pending, failed, selecting, isSelected, query, viewportW, viewportH,
  onToggleSelect, onRetryPending, onEdit, onOpen, onTrash, onMenuChange, notify,
}: MessageCardProps) {
  const file = message.attachment
  const isPhoto = file?.kind === 'photo'
  const own = message.device_id === sessionId
  const Icon = kindIcon(file?.kind)
  const {cached, pinned} = useMediaStatus(file?.id)
  const [menuOpen, setMenuOpen] = useState(false)
  const [progress, setProgress] = useState<TransferProgress>()
  const [busy, setBusy] = useState(false)
  const [localPreview, setLocalPreview] = useState(() => (file && isPhoto ? peekPreviewUrl(file.id) : ''))
  const [imgState, setImgState] = useState<'loading' | 'loaded' | 'error'>(() =>
    file && isPhoto && (isPreviewDecoded(file.id) || !!peekPreviewUrl(file.id)) ? 'loaded' : 'loading'
  )
  const [retryAttempt, setRetryAttempt] = useState(0)
  const retryTimer = useRef<number | undefined>(undefined)
  const lastGoodSrc = useRef('')
  const [dims, setDims] = useState<{w: number; h: number} | undefined>(() =>
    file ? (file.width && file.height ? {w: file.width, h: file.height} : readDims(file.id)) : undefined
  )
  const menu = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const hold = useRef<{timer: number; x: number; y: number; pointer: number} | null>(null)
  const longPressed = useRef(false)

  useEffect(() => () => { if (retryTimer.current !== undefined) window.clearTimeout(retryTimer.current) }, [])

  // Keep dims synced if server finished generating width/height after initial mount.
  useEffect(() => {
    if (file?.width && file?.height) {
      saveDims(file.id, file.width, file.height)
      setDims(prev => (prev && prev.w === file.width && prev.h === file.height ? prev : {w: file.width!, h: file.height!}))
    }
  }, [file?.id, file?.width, file?.height])

  // Load cached OPFS preview asynchronously when needed (never clears already-cached preview).
  useEffect(() => {
    if (!file || !isPhoto || loading) return
    const cachedUrl = peekPreviewUrl(file.id)
    if (cachedUrl) {
      setLocalPreview(prev => prev === cachedUrl ? prev : cachedUrl)
      return
    }
    if (!cached && connected && file.has_preview) return
    if (!cached) return
    let active = true
    void loadLocalPreview(file).then(url => {
      if (active && url) setLocalPreview(url)
    })
    return () => { active = false }
  }, [file?.id, isPhoto, cached, connected, loading, file?.has_preview])

  // Reset image error & retry counter whenever preview becomes available or connection returns.
  useEffect(() => {
    if (retryTimer.current !== undefined) {
      window.clearTimeout(retryTimer.current)
      retryTimer.current = undefined
    }
    if (connected || file?.has_preview || localPreview) {
      setRetryAttempt(0)
      setImgState(prev => prev === 'error' ? 'loading' : prev)
    }
  }, [connected, file?.id, file?.has_preview, localPreview])

  // Resolve a single stable preview URL with zero src swaps or 404 probes:
  // 1) In-memory LRU / promoted local object URL (instant, zero flicker)
  // 2) On Android bundled APK: /__preview/{id} serves disk cache (<1ms) OR transparently fetches & caches from LAN
  // 3) On web/PC: live LAN preview URL (immutable WebP)
  const basePreviewSrc = useMemo(() => {
    if (!file || !isPhoto) return ''
    if (localPreview) return localPreview
    if (ANDROID_BUNDLED && (file.has_preview || connected)) return androidCachedPreviewUrl(file.id)
    if (file.has_preview && connected) return fileUrl(file.id, 'preview')
    return ''
  }, [file?.id, file?.has_preview, isPhoto, localPreview, connected])

  const previewSrc = useMemo(() => {
    if (!basePreviewSrc) return lastGoodSrc.current
    if (retryAttempt > 0 && !basePreviewSrc.startsWith('blob:')) {
      return basePreviewSrc + (basePreviewSrc.includes('?') ? '&' : '?') + 'r=' + retryAttempt
    }
    return basePreviewSrc
  }, [basePreviewSrc, retryAttempt])

  const imgRefCallback = useCallback((node: HTMLImageElement | null) => {
    if (node && file && node.complete && node.naturalWidth > 0) {
      markPreviewDecoded(file.id)
      lastGoodSrc.current = node.currentSrc || node.src
      setImgState(prev => prev === 'loaded' ? prev : 'loaded')
    }
  }, [file?.id])

  const photoBox = useMemo(() => (isPhoto ? computePhotoBox(dims, viewportW, viewportH) : undefined), [isPhoto, dims?.w, dims?.h, viewportW, viewportH])

  useEffect(() => () => cancelHold(), [])
  useEffect(() => {
    if (!menuOpen) return
    const close = () => menu.current?.hidePopover()
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [menuOpen])

  function showMenu(focus = false, point?: {x: number; y: number}) {
    const popup = menu.current
    const button = trigger.current
    if (!popup || !button) return
    if (popup.matches(':popover-open')) {
      if (!point) return
      popup.hidePopover()
    }
    openActionMenu(popup, button, own, focus, point)
  }

  function cancelHold() {
    if (hold.current) window.clearTimeout(hold.current.timer)
    hold.current = null
  }

  function press(event: PointerEvent<HTMLElement>) {
    if (menu.current?.contains(event.target as Node)) return
    longPressed.current = false
    cancelHold()
    if (event.pointerType !== 'touch' || !event.isPrimary || trigger.current?.contains(event.target as Node)) return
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

  function choose(action: () => void, restoreFocus = true) {
    menu.current?.hidePopover()
    if (restoreFocus) trigger.current?.focus({preventScroll: true})
    action()
  }

  async function keepOffline() {
    if (!file) return
    setBusy(true)
    setProgress({loaded: 0, total: file.size, speed: 0})
    try {
      await cacheFile(file, {mobile, pinned: true, progress: setProgress})
      notify('Kept offline')
      void refreshMediaIndex()
    } catch (error) { notify((error as Error).message) }
    finally { setBusy(false); setProgress(undefined) }
  }

  async function exportFile() {
    if (!file) return
    try {
      await saveAs(file, connected)
    } catch (error) {
      if ((error as Error).name !== 'AbortError') notify((error as Error).message)
    }
  }
  async function saveGallery() {
    if (!file) return
    try {
      const result = await saveToGallery(file, connected)
      notify(result === 'already_saved' ? 'Already saved in gallery' : 'Saved to gallery')
    } catch (error) {
      notify((error as Error).message)
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      notify('Copied')
    } catch (error) { notify((error as Error).message) }
  }

  async function openInApp() {
    if (!file) return
    try {
      await openNativeFile(file, connected)
    } catch (error) { notify((error as Error).message) }
  }

  async function shareItem() {
    try {
      if (file) await shareAttachment(file, connected)
      else if (message.body) await shareTextMessage(message.body)
    } catch (error) {
      if ((error as Error).name !== 'AbortError') notify((error as Error).message)
    }
  }

  const tickKey = pending ? (failed ? 'err' : 'wait') : message.delivered_at ? 'deliv' : 'sent'
  const timestamp = <span className="message-meta"><time dateTime={message.created_at}>{time}</time>
    {own && <span className={'status-tick-wrap status-' + tickKey}>
      {pending
        ? <Clock size={13} className={'pending-mark' + (failed ? ' error' : '')} aria-label={failed ? 'Could not send' : 'Waiting to send'}/>
        : message.delivered_at
          ? <CheckCheck size={15} className="delivered-mark" aria-label="Delivered"/>
          : <Check size={13} aria-label={message.recipient_id ? 'Saved on laptop' : 'Sent'}/>}
    </span>}</span>

  return <div className={'message-line ' + (own ? 'own' : 'incoming') + (highlighted ? ' highlight' : '') + (fresh ? ' fresh' : '') + (isSelected ? ' selected' : '') + (pending ? ' pending-msg' : '')}
    onClick={selecting ? event => { event.preventDefault(); event.stopPropagation(); onToggleSelect(message.id) }
      : failed ? () => onRetryPending(message.id) : undefined}>
    {selecting && <span className={'select-check' + (isSelected ? ' checked' : '')} aria-hidden="true">{isSelected && <Check size={13}/>}</span>}
    <article className={'message-item' + (file ? ' has-file' : '') + (isPhoto ? ' has-preview is-photo' : '')}
      onPointerDown={selecting ? undefined : press} onPointerMove={selecting ? undefined : move} onPointerUp={cancelHold} onPointerCancel={cancelHold}
      onContextMenu={event => {
        if (selecting || menu.current?.contains(event.target as Node)) return
        event.preventDefault()
        if (longPressed.current || (event.nativeEvent instanceof globalThis.PointerEvent && event.nativeEvent.pointerType === 'touch')) return
        const byPointer = event.button === 2
        showMenu(!byPointer, byPointer ? {x: event.clientX, y: event.clientY} : undefined)
      }}
      onClickCapture={event => {
        if (selecting) {
          event.preventDefault()
          event.stopPropagation()
          onToggleSelect(message.id)
          return
        }
        if (!longPressed.current || menu.current?.contains(event.target as Node)) return
        longPressed.current = false
        event.preventDefault()
        event.stopPropagation()
        showMenu()
      }}>
      <div className="bubble">
        {file ? <>
          <div className="attachment">
            {isPhoto && photoBox ? (
              <button className={'preview has-dims' + (imgState === 'loaded' ? ' is-loaded' : '')}
                style={{width: photoBox.width, height: photoBox.height}}
                onClick={() => onOpen(file)}
                disabled={!connected && !cached && !previewSrc}
                aria-label={'Preview ' + file.filename}>
                {previewSrc && (imgState !== 'error' || !!lastGoodSrc.current) ? (
                  <img ref={imgRefCallback} src={previewSrc} alt=""
                    decoding={isPreviewDecoded(file.id) || !!localPreview ? 'sync' : 'async'} draggable={false}
                    onLoad={e => {
                      const {naturalWidth: w, naturalHeight: h} = e.currentTarget
                      markPreviewDecoded(file.id)
                      lastGoodSrc.current = e.currentTarget.currentSrc || previewSrc
                      setImgState('loaded')
                      if (w && h && (!dims || (!file.width && !file.height))) {
                        saveDims(file.id, w, h)
                        setDims(prev => (prev && prev.w === w && prev.h === h ? prev : {w, h}))
                      }
                    }}
                    onError={() => {
                      if (lastGoodSrc.current) return
                      if (connected && retryAttempt < 3) {
                        const delay = retryAttempt === 0 ? 400 : retryAttempt === 1 ? 1000 : 2200
                        window.clearTimeout(retryTimer.current)
                        retryTimer.current = window.setTimeout(() => {
                          setRetryAttempt(prev => prev + 1)
                        }, delay)
                      } else {
                        setImgState('error')
                      }
                    }}/>
                ) : (
                  <span className="preview-placeholder" aria-hidden="true">
                    <ImageIcon size={26}/>
                    {!connected && !cached && <small>Connect to view</small>}
                  </span>
                )}
              </button>
            ) : (
              <div className="attachment-file-row">
                <button className="file-info" onClick={() => onOpen(file)} title={file.filename} disabled={!connected && !cached}>
                  <span className="file-icon"><Icon size={19}/></span>
                  <span className="file-text"><strong><MatchText text={file.filename} query={query}/></strong><small>{sizeLabel(file.size)}{cached ? ' · Saved on device' : ''}</small></span>
                </button>
              </div>
            )}
            {progress && <Transfer progress={progress}/>}
          </div>
          {message.body && <p className="file-caption"><MatchText text={message.body} query={query} linkify/></p>}
          <div className="file-meta">{timestamp}</div>
        </> : <p className="bubble-copy"><span><MatchText text={message.body} query={query} linkify/></span>{timestamp}</p>}
      </div>
      <button type="button" ref={trigger} className="icon-button message-trigger" title="Message actions" aria-label="Message actions"
        aria-expanded={menuOpen} aria-controls={'actions-' + message.id} onClick={event => {
          if (menu.current?.matches(':popover-open')) menu.current.hidePopover()
          else showMenu(event.detail === 0)
        }}><ChevronDown size={16}/></button>
      <div ref={menu} id={'actions-' + message.id} className="message-menu" popover="auto" role="group" aria-label="Message actions"
        onToggle={event => {
          const open = event.currentTarget.matches(':popover-open')
          setMenuOpen(open)
          onMenuChange(open)
        }}
        onKeyDown={event => {if (event.key === 'Escape') trigger.current?.focus({preventScroll: true})}}>
        {own && connected && <button onClick={() => choose(() => onEdit(message), false)}><Pencil size={15}/>{file ? 'Edit caption' : 'Edit message'}</button>}
        <button onClick={() => choose(() => onToggleSelect(message.id), false)}><CheckSquare size={15}/> Select</button>
        {message.body && <button onClick={() => choose(() => void copy(message.body))}><Copy size={15}/>{file ? 'Copy caption' : 'Copy text'}</button>}
        {canShare() && (file || message.body) && (
          <button disabled={!!file && !connected && !cached} onClick={() => choose(() => void shareItem())}>
            <Share2 size={15}/> Share
          </button>
        )}
        {file && <>
          <button disabled={!connected && !cached} onClick={() => choose(() => onOpen(file))}>
            <Play size={15}/> {browserDocumentType(file) && !canNativeOpenFile() ? 'Open in browser' : 'Open'}
          </button>
          {canNativeOpenFile() && <button disabled={!connected && !cached} onClick={() => choose(() => void openInApp())}>
            <ExternalLink size={15}/> Open with app
          </button>}
          {(file.kind === 'photo' || file.kind === 'video') && (
            <button disabled={!connected && !cached} onClick={() => choose(() => void saveGallery())}><Images size={15}/> Save to gallery</button>
          )}
          <button disabled={!connected && !cached} onClick={() => choose(() => void exportFile())}><Save size={15}/> Save as…</button>
          {!pinned && <button disabled={busy || (!connected && !cached)} onClick={() => choose(() => void keepOffline())}><Bookmark size={15}/> Keep offline</button>}
          {cached && <button onClick={() => choose(() => {
            void removeCached(file.id, true).then(() => refreshMediaIndex()).catch(error => notify(error.message))
          })}><HardDriveDownload size={15}/> Free device space</button>}
          {connected && isOwner && <button onClick={() => choose(() => {
            void api('/files/' + file.id + '/reveal', 'POST').catch(error => notify(error.message))
          })}><FolderOpen size={15}/> Show in Explorer</button>}
          {connected && isOwner && <button onClick={() => choose(() => {
            void api('/files/' + file.id + '/clipboard', 'POST').then(() => notify('Copied. Paste into an Explorer folder.'))
              .catch(error => notify(error.message))
          })}><Clipboard size={15}/> Copy file</button>}
        </>}
        {connected && <button className="danger" onClick={() => choose(() => onTrash(message))}><Trash2 size={15}/> Move to Trash</button>}
      </div>
    </article>
  </div>
})

export function Chat(props: Props) {
  const {timeline, session, timezone} = props
  const [draft, setDraft] = useState('')
  const [previewFile, setPreviewFile] = useState<Attachment>()
  const [editing, setEditing] = useState<{message: Message; body: string}>()
  const [trashTarget, setTrashTarget] = useState<Message[]>()
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [sending, setSending] = useState(false)
  const queue = useTransferQueue(session, timeline.connected, timeline.add, props.notify, timeline.retry)
  const [recipient, setRecipient] = useState('')
  const [phones, setPhones] = useState<{id: string; name: string; revoked_at: string | null}[]>([])
  const [dragging, setDragging] = useState(false)
  const [pastePreview, setPastePreview] = useState<{files: File[]; urls: (string | null)[]; caption: string}>()
  const [attachOpen, setAttachOpen] = useState(false)
  const [away, setAway] = useState(false)
  const [activeDay, setActiveDay] = useState('')
  const [highlight, setHighlight] = useState('')
  const [query, setQuery] = useState('')
  const [searchTarget, setSearchTarget] = useState<{id: string}>()
  const [searchMatch, setSearchMatch] = useState('')
  const [ready, setReady] = useState(false)
  const [viewport, setViewport] = useState(() => ({w: window.innerWidth, h: window.innerHeight}))
  const [outbox, setOutbox] = useState<OutboxItem[]>(readOutbox)

  // Track viewport changes cleanly (debounced resize / rotation).
  useEffect(() => {
    let timer: number | undefined
    const onResize = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setViewport({w: window.innerWidth, h: window.innerHeight}), 120)
    }
    window.addEventListener('resize', onResize)
    return () => { window.removeEventListener('resize', onResize); window.clearTimeout(timer) }
  }, [])

  // Only animate messages that arrive strictly newer than the latest seen message (never paginated older history
  // and never pending uploads/outbox items transitioning to delivered).
  const newestKeyRef = useRef<string>('')
  const knownIds = useRef<Set<string> | null>(null)
  const freshIds = useRef(new Set<string>())
  if (knownIds.current === null) {
    knownIds.current = new Set([
      ...timeline.messages.map(m => m.id),
      ...queue.jobs.map(j => j.id),
      ...outbox.map(o => o.id),
    ])
    const last = timeline.messages[timeline.messages.length - 1]
    newestKeyRef.current = last ? messageSortKey(last) : ''
  } else {
    for (const j of queue.jobs) knownIds.current.add(j.id)
    for (const o of outbox) knownIds.current.add(o.id)
    if (ready) {
      const added: string[] = []
      for (const m of timeline.messages) {
        if (!knownIds.current.has(m.id)) {
          knownIds.current.add(m.id)
          const key = messageSortKey(m)
          if (!newestKeyRef.current || key.localeCompare(newestKeyRef.current) > 0) {
            freshIds.current.add(m.id)
            added.push(m.id)
            newestKeyRef.current = key
          }
        }
      }
      if (added.length) {
        window.setTimeout(() => {
          for (const id of added) freshIds.current.delete(id)
        }, 450)
      }
    } else {
      for (const m of timeline.messages) {
        knownIds.current.add(m.id)
        const key = messageSortKey(m)
        if (!newestKeyRef.current || key.localeCompare(newestKeyRef.current) > 0) newestKeyRef.current = key
      }
    }
  }

  const selecting = selected.size > 0
  const toggleSelect = useCallback((id: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  useEffect(() => {
    if (!props.active && selected.size) setSelected(new Set())
  }, [props.active, selected.size])
  useEffect(() => {
    if (!selecting) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setSelected(new Set()) }
    const onBack = (event: Event) => { event.preventDefault(); setSelected(new Set()) }
    window.addEventListener('keydown', onKey)
    document.addEventListener('lt:back', onBack)
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('lt:back', onBack) }
  }, [selecting])
  useEffect(() => {
    if (!props.active || !props.notificationFile) return
    const file = timeline.messages.find(message => message.id === props.notificationFile)?.attachment
    if (file) {
      if (!openBrowserDocument(file, timeline.connected)) setPreviewFile(file)
      props.onOpenedNotification()
    }
  }, [props.active, props.notificationFile, props.onOpenedNotification, timeline.messages, timeline.connected])

  const flushingOutbox = useRef(false)
  const scroller = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const composerInput = useRef<HTMLTextAreaElement>(null)
  const initialScroll = useRef(false)
  const oldPage = useRef<string | null>(null)
  const focusTimer = useRef<number | undefined>(undefined)
  const menuOpenRef = useRef(false)
  const scrollRaf = useRef<number | undefined>(undefined)
  const formatting = useMemo(() => ({
    day: new Intl.DateTimeFormat('en-GB', {dateStyle: 'medium', timeZone: timezone}),
    time: new Intl.DateTimeFormat('en-US', {timeStyle: 'short', hour12: true, timeZone: timezone}),
  }), [timezone])

  const rows = useMemo(() => {
    const next: Row[] = []
    let previous = ''
    const groups = new Map<string, Message[]>()
    const today = formatting.day.format(new Date())
    const seenIds = new Set(timeline.messages.map(m => m.id))
    const activeThread = timeline.activeThreadId

    const combined: {message: Message; pending?: boolean; failed?: boolean}[] = timeline.messages.map(message => ({message}))
    for (const item of outbox) {
      if (!seenIds.has(item.id) && (item.thread_id || TEMP_THREAD_ID) === activeThread) {
        combined.push({
          pending: true,
          failed: item.failed,
          message: {
            id: item.id,
            body: item.body,
            device_id: session.id,
            device_name: session.name,
            created_at: item.created_at ?? new Date().toISOString(),
            deleted_at: null,
            attachment: null,
            thread_id: item.thread_id || TEMP_THREAD_ID,
          },
        })
      }
    }
    combined.sort((a, b) => messageOrder(a.message, b.message))

    for (const entry of combined) {
      const {message} = entry
      const group = message.batch_id ? groups.get(message.batch_id) : undefined
      if (group) { group.push(message); continue }
      const date = formatting.day.format(new Date(message.created_at))
      const display = date === today ? 'Today' : date
      if (date !== previous) next.push({key: 'day-' + date, date: display, type: 'date'})
      previous = date
      const batch = message.batch_id ? [message] : undefined
      if (batch && message.batch_id) groups.set(message.batch_id, batch)
      next.push({key: message.id, date: display, type: 'message', message, batch, pending: entry.pending, failed: entry.failed})
    }

    // Merge outgoing file jobs directly into the chat timeline (WhatsApp-style, clock -> single tick -> double tick).
    const pendingJobs = queue.jobs.filter(job => !seenIds.has(job.id) && (job.thread_id || TEMP_THREAD_ID) === activeThread)
    const pendingBatches = new Map<string, Job[]>()
    for (const job of pendingJobs) {
      const createdAt = new Date(job.created || Date.now()).toISOString()
      const date = formatting.day.format(new Date(createdAt))
      const display = date === today ? 'Today' : date
      if (job.batch) {
        const existing = pendingBatches.get(job.batch)
        if (existing) { existing.push(job); continue }
        const list = [job]
        pendingBatches.set(job.batch, list)
        if (date !== previous) { next.push({key: 'day-' + date, date: display, type: 'date'}); previous = date }
        next.push({key: 'pending-batch-' + job.batch, date: display, type: 'pending-batch', jobs: list, createdAt})
      } else {
        if (date !== previous) { next.push({key: 'day-' + date, date: display, type: 'date'}); previous = date }
        next.push({key: job.id, date: display, type: 'pending-file', job, createdAt})
      }
    }
    return next
  }, [timeline.messages, timeline.activeThreadId, outbox, queue.jobs, session.id, session.name, formatting])

  const estimateRowSize = useCallback((index: number) => {
    const row = rows[index]
    if (!row) return 48
    if (row.type === 'date') return 40
    if (row.type === 'pending-batch') return 108
    if (row.type === 'pending-file') {
      if (jobKind(row.job) === 'photo') {
        const dims = row.job.width && row.job.height ? {w: row.job.width, h: row.job.height} : readDims(row.job.id)
        return computePhotoBox(dims, viewport.w, viewport.h).height + 42
      }
      return row.job.state === 'sending' ? 96 : 84
    }
    if (row.batch) return 108
    const att = row.message.attachment
    if (!att) return 46
    if (att.kind === 'photo') {
      const dims = att.width && att.height ? {w: att.width, h: att.height} : readDims(att.id)
      const caption = row.message.body ? 28 : 0
      return computePhotoBox(dims, viewport.w, viewport.h).height + 42 + caption
    }
    return 88 + (row.message.body ? 24 : 0)
  }, [rows, viewport.w, viewport.h])

  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    getItemKey: index => rows[index]?.key ?? index,
    estimateSize: estimateRowSize,
    overscan: 8,
    anchorTo: 'end',
    followOnAppend: true,
    scrollEndThreshold: 90,
  })

  useEffect(() => {
    initialScroll.current = false
    oldPage.current = null
    knownIds.current = null
    freshIds.current.clear()
    newestKeyRef.current = ''
    setSelected(new Set())
    setEditing(undefined)
    ;(window as Window & {LocalTransferHost?: {setActiveThread?: (id: string) => void}}).LocalTransferHost?.setActiveThread?.(timeline.activeThreadId)
  }, [timeline.activeThreadId])

  useLayoutEffect(() => {
    if (!props.active || initialScroll.current) return
    if (!rows.length) {
      if (timeline.cacheReady && !timeline.loading) setReady(true)
      return
    }
    initialScroll.current = true
    if (!props.focus) {
      virtual.scrollToEnd({behavior: 'auto'})
      if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
    }
    setReady(true)
  }, [rows.length, timeline.cacheReady, timeline.loading, timeline.activeThreadId, props.active, props.focus, virtual])

  useLayoutEffect(() => {
    if (!props.focus) return
    const index = rows.findIndex(row => row.key === props.focus || (row.type === 'message' && row.batch?.some(item => item.id === props.focus)))
    if (index < 0) return
    virtual.scrollToIndex(index, {align: 'center'})
    setHighlight(props.focus)
    props.onFocused()
    window.clearTimeout(focusTimer.current)
    focusTimer.current = window.setTimeout(() => setHighlight(''), 2400)
  }, [props.focus, props.onFocused, rows, virtual])

  useLayoutEffect(() => {
    if (!searchTarget || !props.searchOpen) return
    const index = rows.findIndex(row => row.key === searchTarget.id || (row.type === 'message' && row.batch?.some(item => item.id === searchTarget.id)))
    if (index < 0) return
    virtual.scrollToIndex(index, {align: 'center'})
    setSearchTarget(undefined)
  }, [searchTarget, props.searchOpen, rows, virtual])

  useEffect(() => {
    if (props.searchOpen) return
    setQuery('')
    setSearchTarget(undefined)
    setSearchMatch('')
  }, [props.searchOpen])

  useEffect(() => () => {
    window.clearTimeout(focusTimer.current)
    if (scrollRaf.current !== undefined) cancelAnimationFrame(scrollRaf.current)
  }, [])

  useEffect(() => {
    if (!timeline.connected || !outbox.some(item => !item.failed) || flushingOutbox.current) return
    flushingOutbox.current = true
    let active = true
    void (async () => {
      let remaining = [...outbox]
      while (active) {
        const next = remaining.find(item => !item.failed)
        if (!next) break
        try {
          const message = await api<Message>('/messages', 'POST', {id: next.id, body: next.body, thread_id: next.thread_id || TEMP_THREAD_ID})
          timeline.add(message)
          remaining = remaining.filter(item => item.id !== next.id)
          writeOutbox(remaining)
          if (active) setOutbox(remaining)
        } catch (error) {
          if (error instanceof Error && 'status' in error && typeof (error as {status: number}).status === 'number' && (error as {status: number}).status < 500) {
            remaining = remaining.map(item => item.id === next.id ? {...item, failed: true} : item)
            writeOutbox(remaining)
            if (active) setOutbox(remaining)
          } else {
            break
          }
        }
      }
      flushingOutbox.current = false
    })()
    return () => { active = false; flushingOutbox.current = false }
  }, [timeline.connected, outbox])

  useEffect(() => {
    if (session.is_owner && timeline.connected) void api<typeof phones>('/devices').then(setPhones).catch(() => {})
  }, [session.is_owner, timeline.connected, attachOpen])

  useEffect(() => {
    const processShare = () => {
      const host = (window as {LocalTransferHost?: {consumePendingShare?: () => string; enqueueTransfer?: unknown}}).LocalTransferHost
      const raw = host?.consumePendingShare?.()
      if (!raw) return
      try {
        const parsed = JSON.parse(raw) as {text?: string; files?: NativeEntry[]}
        if (parsed.text) {
          setDraft(prev => (prev ? prev + '\n' + parsed.text : parsed.text!))
          composerInput.current?.focus()
        }
        if (parsed.files?.length) {
          if (host?.enqueueTransfer) {
            void sendNativeEntries(parsed.files)
          } else {
            void Promise.all(parsed.files.map(readNativeFile))
              .then(resolved => { if (resolved.length) void sendFiles(resolved) })
              .catch(err => props.notify((err as Error).message))
          }
        }
      } catch { /* ignore malformed share payload */ }
    }
    processShare()
    window.addEventListener('lt:incoming-share', processShare)
    return () => window.removeEventListener('lt:incoming-share', processShare)
  }, [session.id])

  const editId = editing?.message.id
  useLayoutEffect(() => {
    if (!editId) return
    const input = composerInput.current
    if (!input) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }, [editId])

  const visibleRows = virtual.getVirtualItems()

  const handleMenuChange = useCallback((open: boolean) => { menuOpenRef.current = open }, [])
  const handleRetryPending = useCallback((id: string) => {
    setOutbox(prev => {
      const updated = prev.map(item => item.id === id ? {...item, failed: false} : item)
      writeOutbox(updated)
      return updated
    })
  }, [])
  const handleOpenFile = useCallback((file: Attachment) => {
    if (!openBrowserDocument(file, timeline.connected)) setPreviewFile(file)
  }, [timeline.connected])
  const handleTrash = useCallback((item: Message) => {
    setTrashTarget([item])
  }, [])
  const handleQueueAction = useCallback((job: Job, kind: 'retry' | 'cancel') => {
    void queue.action(job, kind)
  }, [queue.action])

  const edit = useCallback((message: Message) => {
    setEditing({message, body: message.body})
  }, [])

  function onScroll() {
    const area = scroller.current
    if (!area || !props.active) return
    if (menuOpenRef.current) {
      area.querySelector<HTMLElement>('.message-menu:popover-open')?.hidePopover()
      menuOpenRef.current = false
    }
    if (scrollRaf.current !== undefined) return
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = undefined
      const current = scroller.current
      if (!current) return
      const atEnd = current.scrollHeight - current.scrollTop - current.clientHeight < 95
      setAway(prev => prev === !atEnd ? prev : !atEnd)
      const first = virtual.getVirtualItems().find(item => item.end > current.scrollTop + 10)
      const nextDay = first ? rows[first.index]?.date ?? '' : ''
      setActiveDay(prev => prev === nextDay ? prev : nextDay)
      // Trigger prefetched bucket swap early (well before user hits the top of the scroll container).
      const prefetchThreshold = Math.max(1600, current.clientHeight * 2.2)
      if (timeline.connected && current.scrollTop < prefetchThreshold && timeline.before && oldPage.current !== timeline.before && initialScroll.current) {
        oldPage.current = timeline.before
        void timeline.loadOlder().finally(() => {oldPage.current = null})
      }
    })
  }

  const composerBody = editing?.body ?? draft
  const canSubmit = (!editing && !!draft.trim()) || (!!editing &&
    editing.body.trim() !== editing.message.body && (!!editing.message.attachment || !!editing.body.trim()))

  async function send(event: FormEvent) {
    event.preventDefault()
    if (!canSubmit || sending) return
    const body = composerBody.trim()
    if (editing && !timeline.connected) return
    if (!editing && !timeline.connected) {
      const next = [...outbox, {id: crypto.randomUUID(), body, created_at: new Date().toISOString(), thread_id: timeline.activeThreadId}]
      writeOutbox(next)
      setOutbox(next)
      setDraft(current => current.trim() === body ? '' : current)
      requestAnimationFrame(() => virtual.scrollToEnd())
      return
    }
    setSending(true)
    try {
      if (editing) {
        const message = await api<Message>('/messages/' + editing.message.id, 'PATCH', {body})
        timeline.replace(editing.message, message)
        setEditing(undefined)
      } else {
        const message = await api<Message>('/messages', 'POST', {id: crypto.randomUUID(), body, thread_id: timeline.activeThreadId})
        setDraft(current => current.trim() === body ? '' : current)
        timeline.add(message)
        requestAnimationFrame(() => virtual.scrollToEnd())
      }
    } catch (error) { props.notify((error as Error).message) }
    finally { setSending(false) }
  }

  async function sendNativeEntries(entries: NativeEntry[]) {
    if (editing || !entries.length) return
    if (queue.enqueueNative(entries, timeline.activeThreadId)) {
      requestAnimationFrame(() => virtual.scrollToEnd())
      return
    }
    try { await sendFiles(await Promise.all(entries.map(readNativeFile))) }
    catch (error) { props.notify((error as Error).message) }
  }

  async function sendFiles(files: File[]) {
    if (editing || !files.length) return
    await queue.enqueue(files, recipient || undefined, timeline.activeThreadId)
    requestAnimationFrame(() => virtual.scrollToEnd())
  }

  function handlePaste(event: ClipboardEvent) {
    if (editing) return
    const files: File[] = []
    if (event.clipboardData?.files?.length) {
      files.push(...event.clipboardData.files)
    } else if (event.clipboardData?.items) {
      for (const item of event.clipboardData.items) {
        if (item.kind === 'file') {
          const pasted = item.getAsFile()
          if (pasted) files.push(pasted)
        }
      }
    }
    if (!files.length) return
    event.preventDefault()
    const named = files.map((item, i) => {
      if (item.name && item.name !== 'image.png') return item
      const ext = item.type.split('/')[1] || 'png'
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      return new File([item], `pasted-${stamp}${i ? '-' + i : ''}.${ext}`, {type: item.type || 'image/png'})
    })
    setPastePreview({
      files: named,
      urls: named.map(f => f.type.startsWith('image/') ? URL.createObjectURL(f) : null),
      caption: '',
    })
  }

  function closePastePreview() {
    setPastePreview(prev => {
      prev?.urls.forEach(url => { if (url) URL.revokeObjectURL(url) })
      return undefined
    })
  }

  async function confirmPastePreview() {
    if (!pastePreview) return
    const {files, caption} = pastePreview
    closePastePreview()
    const trimmed = caption.trim()
    if (trimmed && timeline.connected) {
      await api<Message>('/messages', 'POST', {id: crypto.randomUUID(), body: trimmed, thread_id: timeline.activeThreadId})
        .then(msg => timeline.add(msg))
        .catch(() => {})
    }
    await sendFiles(files)
  }

  const selectedMessages = useMemo(
    () => timeline.messages.filter(m => selected.has(m.id)),
    [timeline.messages, selected],
  )
  const selectedText = selectedMessages.map(m => m.body).filter(Boolean).join('\n')

  async function copySelected() {
    if (!selectedText) return
    try {
      await navigator.clipboard.writeText(selectedText)
      props.notify('Copied')
      setSelected(new Set())
    } catch (error) { props.notify((error as Error).message) }
  }

  const activeQuery = props.searchOpen ? query.trim() : ''

  return <section className={'chat' + (dragging ? ' dragging' : '') + (selecting ? ' selecting' : '')} data-connection={timeline.connected ? 'online' : 'offline'}
    onPaste={handlePaste}
    onDragOver={event => {if (editing || !event.dataTransfer.types.includes('Files')) return; event.preventDefault(); setDragging(true)}}
    onDragLeave={event => {if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false)}}
    onDrop={event => {
      event.preventDefault()
      setDragging(false)
      void collectDroppedFiles(event.dataTransfer).then(files => {
        if (files.length) return sendFiles(files)
      }).catch(error => props.notify((error as Error).message))
    }}>
    <AnimatePresence>
      {selecting && <motion.div className="selection-bar" role="region" aria-label="Selected messages"
        initial={{opacity: 0, y: -10}}
        animate={{opacity: 1, y: 0}}
        exit={{opacity: 0, y: -10}}
        transition={{duration: 0.16}}>
        <button type="button" className="icon-button" aria-label="Clear selection" onClick={() => setSelected(new Set())}><X size={18}/></button>
        <strong>{selected.size} selected</strong>
        <div className="selection-actions">
          {selectedText && <button type="button" className="icon-button" title="Copy selected text" aria-label="Copy selected text" onClick={() => void copySelected()}><Copy size={18}/></button>}
          {timeline.connected && <button type="button" className="icon-button danger" title="Move selected to Trash" aria-label="Move selected to Trash"
            onClick={() => setTrashTarget(selectedMessages)}><Trash2 size={18}/></button>}
        </div>
      </motion.div>}
    </AnimatePresence>
    {props.searchOpen && <ChatSearch query={query} setQuery={value => {setSearchMatch(''); setQuery(value)}}
      connected={timeline.connected} revision={timeline.revision} timezone={timezone}
      threads={timeline.threads} activeThreadId={timeline.activeThreadId}
      onClose={props.onSearchClose}
      onJump={async (id, signal) => {
        if (!timeline.messages.some(message => message.id === id)) await timeline.jump(id, signal)
        signal.throwIfAborted()
        setSearchMatch(id)
        setSearchTarget({id})
      }}/>}
    <div className="chat-scroll" ref={scroller} onScroll={onScroll} aria-label="Chat history"
      style={!ready && rows.length > 0 ? {opacity: 0} : undefined}>
      {!rows.length ? (timeline.cacheReady ? <div className="empty-chat">
        <span className="empty-symbol"><MessageSquare size={26}/></span>
        <h2>{timeline.loading ? 'Loading chat…' : 'No messages yet'}</h2>
        <p>{timeline.historyError || 'Send a message or share a file.'}</p>
        {!timeline.loading && <button className="button secondary" onClick={() => fileInput.current?.click()}><FileUp size={17}/> Choose a file</button>}
      </div> : null) : <>
        {timeline.olderLoading && <div className="floating-day loading"><span className="history-loading" role="status"><LoaderCircle className="spin" size={14}/> Loading older messages</span></div>}
        {activeDay && away && <div className="floating-day"><span>{activeDay}</span></div>}
        <div className="virtual-space" style={{height: virtual.getTotalSize()}}>
          {visibleRows.map(item => {
            const row = rows[item.index]
            if (!row) return null
            return <div className="virtual-row" key={row.key} data-index={item.index} ref={virtual.measureElement}
              style={{transform: 'translate3d(0,' + item.start + 'px,0)'}}>
              {row.type === 'date' ? <div className="date-divider"><span>{row.date}</span></div> :
                row.type === 'pending-file' ? (
                  <PendingFileCard job={row.job} createdAt={row.createdAt}
                    time={formatting.time.format(new Date(row.createdAt))}
                    connected={timeline.connected} viewportW={viewport.w} viewportH={viewport.h}
                    onAction={handleQueueAction}/>
                ) :
                row.type === 'pending-batch' ? (
                  <PendingBatchCard jobs={row.jobs} createdAt={row.createdAt}
                    time={formatting.time.format(new Date(row.createdAt))}
                    connected={timeline.connected} onAction={handleQueueAction}/>
                ) :
                row.batch ? <BatchCard members={row.batch} connected={timeline.connected} own={row.message.device_id === session.id}
                  time={formatting.time.format(new Date(row.message.created_at))} onOpen={handleOpenFile} notify={props.notify}/> :
                <MessageCard message={row.message} sessionId={session.id} isOwner={session.is_owner}
                  mobile={props.mobile} connected={timeline.connected} loading={timeline.loading}
                  time={formatting.time.format(new Date(row.message.created_at))}
                  highlighted={highlight === row.key || (props.searchOpen && searchMatch === row.key)}
                  fresh={freshIds.current.has(row.message.id)}
                  pending={row.pending}
                  failed={row.failed}
                  selecting={selecting}
                  isSelected={selected.has(row.message.id)}
                  viewportW={viewport.w}
                  viewportH={viewport.h}
                  onToggleSelect={toggleSelect}
                  onRetryPending={handleRetryPending}
                  query={activeQuery}
                  onEdit={edit}
                  onTrash={handleTrash}
                  onOpen={handleOpenFile}
                  onMenuChange={handleMenuChange}
                  notify={props.notify}/>}
            </div>
          })}
        </div>
      </>}
    </div>
    <AnimatePresence>
      {(away || (timeline.hasNewer && timeline.connected)) && <motion.button className="jump button secondary"
        initial={{opacity: 0, y: 12, scale: 0.9}}
        animate={{opacity: 1, y: 0, scale: 1}}
        exit={{opacity: 0, y: 10, scale: 0.9}}
        transition={{type: 'spring', stiffness: 420, damping: 28}}
        onClick={async () => {
          if (timeline.hasNewer && timeline.connected) await timeline.reload().catch(error => props.notify(error.message))
          requestAnimationFrame(() => virtual.scrollToEnd())
        }}><ArrowDown size={16}/> Latest</motion.button>}
    </AnimatePresence>
    {dragging && <div className="drop-overlay"><FileUp size={35}/> Drop files or folders to send</div>}
    <AnimatePresence>
      {pastePreview && <motion.div className="paste-preview" role="dialog" aria-label="Pasted files preview"
        initial={{opacity: 0, y: 12}} animate={{opacity: 1, y: 0}} exit={{opacity: 0, y: 12}} transition={{duration: 0.16}}>
        <div className="paste-preview-header">
          <strong>Send {pastePreview.files.length === 1 ? pastePreview.files[0].name : `${pastePreview.files.length} pasted files`}</strong>
          <button type="button" className="icon-button" aria-label="Cancel paste" onClick={closePastePreview}><X size={17}/></button>
        </div>
        <div className="paste-preview-items">
          {pastePreview.files.map((file, i) => {
            const url = pastePreview.urls[i]
            return <div key={i} className="paste-preview-item">
              {url ? <img src={url} alt={file.name}/> : <FileUp size={22}/>}
              <span>{file.name} <small>{sizeLabel(file.size)}</small></span>
            </div>
          })}
        </div>
        <form className="paste-preview-actions" onSubmit={event => { event.preventDefault(); void confirmPastePreview() }}>
          <input type="text" placeholder="Add a note (optional)…" value={pastePreview.caption} maxLength={2000}
            autoFocus onChange={event => setPastePreview(prev => prev ? {...prev, caption: event.target.value} : prev)}
            onKeyDown={event => { if (event.key === 'Escape') closePastePreview() }}/>
          <button type="button" className="button secondary" onClick={closePastePreview}>Cancel</button>
          <button type="submit" className="button primary"><Send size={15}/> Send</button>
        </form>
      </motion.div>}
    </AnimatePresence>
    <div className="composer-zone">
      {attachOpen && !editing && (<>
        {phones.filter(phone => !phone.revoked_at).length > 1 && <label className="transfer-destination">Send files to <select value={recipient} onChange={event => setRecipient(event.target.value)}>
          <option value="">Default phone</option>{phones.filter(phone => !phone.revoked_at).map(phone => <option key={phone.id} value={phone.id}>{phone.name}</option>)}
        </select></label>}
        <AttachSheet
          messages={timeline.messages}
          connected={timeline.connected}
          onBrowse={() => fileInput.current?.click()}
          onSendFiles={sendFiles}
          onSendNative={sendNativeEntries}
          onClose={() => setAttachOpen(false)}
          notify={props.notify}
        />
      </>)}
      {editing && <div className="edit-strip">
        <Pencil size={15}/><strong>{editing.message.attachment ? 'Editing caption' : 'Editing message'}</strong>
        <button className="icon-button" type="button" title="Cancel edit" disabled={sending} onClick={() => setEditing(undefined)}><X size={16}/></button>
      </div>}
      <form className="composer" onSubmit={send}>
        <input type="file" ref={fileInput} multiple hidden onChange={event => {
          void sendFiles([...event.currentTarget.files ?? []])
          event.currentTarget.value = ''
        }}/>
        {!editing && <button type="button" className="icon-button attach" title="Attach files" aria-expanded={attachOpen} onClick={() => setAttachOpen(open => !open)}><Paperclip size={21}/></button>}
        <textarea ref={composerInput} placeholder={editing?.message.attachment ? 'Add a caption…' : 'Write a message…'}
          value={composerBody} rows={1} maxLength={12000} aria-label={editing?.message.attachment ? 'Caption' : 'Message'}
          readOnly={!!editing && sending}
          onChange={event => {
            const body = event.target.value
            if (editing) setEditing({...editing, body})
            else setDraft(body)
          }}
          onKeyDown={event => {
            if (event.key === 'Escape' && editing && !sending) setEditing(undefined)
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }}/>
        <motion.button whileHover={canSubmit ? {scale: 1.07} : undefined} whileTap={{scale: 0.88}}
          transition={{type: 'spring', stiffness: 500, damping: 28}}
          className="icon-button send" title={editing ? 'Save changes' : 'Send message'} type="submit" disabled={!canSubmit || sending || (!!editing && !timeline.connected)}>
          {sending ? <LoaderCircle className="spin" size={19}/> : editing ? <Save size={18}/> : <Send size={19}/>}
        </motion.button>
      </form>
    </div>
    {previewFile && <Suspense fallback={null}><FileViewer file={previewFile}
      files={timeline.messages.flatMap(message => message.attachment ? [message.attachment] : [])}
      onSelect={setPreviewFile}
      connected={timeline.connected} notify={props.notify} onClose={() => setPreviewFile(undefined)}/></Suspense>}
    <ConfirmDialog
      open={!!trashTarget?.length}
      title="Move to Trash"
      message={trashTarget && trashTarget.length > 1
        ? `Move ${trashTarget.length} items to Trash? They can be restored for 30 days.`
        : 'Move this item to Trash? It can be restored for 30 days.'}
      confirmLabel="Move to Trash"
      danger
      onCancel={() => setTrashTarget(undefined)}
      onConfirm={() => {
        const targets = trashTarget
        setTrashTarget(undefined)
        if (!targets?.length) return
        void Promise.all(targets.map(item => api('/messages/' + item.id, 'DELETE').then(() => timeline.discard(item))))
          .then(() => {
            setSelected(new Set())
            props.notify(targets.length > 1 ? `${targets.length} items moved to Trash` : 'Moved to Trash')
          })
          .catch(error => props.notify((error as Error).message))
      }}
    />
  </section>
}
