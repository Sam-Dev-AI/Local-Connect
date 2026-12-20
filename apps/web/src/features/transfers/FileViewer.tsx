import {useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type TouchEvent, type WheelEvent} from 'react'
import {AnimatePresence, motion} from 'framer-motion'
import {ArrowDownToLine, ArrowLeft, ChevronLeft, ChevronRight, ExternalLink, File, LoaderCircle, Share2, X, ZoomIn, ZoomOut} from 'lucide-react'
import {fileUrl, sizeLabel, type Attachment} from '../../shared/api'
import {readFile} from '../../shared/storage'
import {isBundledAndroidApp} from '../../../../android'
import {browserDocumentType, canNativeOpenFile, canShare, downloadDefault, openNativeFile, shareAttachment} from './files'

const TEXT_LIMIT = 512 * 1024
const IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'image/x-icon', 'image/vnd.microsoft.icon'])
type Preview = {source: string} | {text: string; truncated: boolean}
type Mode = 'image' | 'audio' | 'video' | 'pdf' | 'word' | 'text' | 'unsupported'

function previewMode(file: Attachment): Mode {
  const extension = file.filename.toLowerCase().split('.').at(-1)
  if (IMAGES.has(file.mime)) return 'image'
  if (file.kind === 'audio' || file.kind === 'video') return file.kind
  const document = browserDocumentType(file)
  if (document) return document
  if (file.mime.startsWith('text/') || ['txt', 'csv', 'tsv', 'json', 'xml', 'md', 'log'].includes(extension ?? '')) return 'text'
  return 'unsupported'
}

export function FileViewer({file, files, onSelect, connected, onClose, notify}: {
  file: Attachment; files?: Attachment[]; onSelect?: (file: Attachment) => void
  connected: boolean; onClose: () => void; notify: (message: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const [content, setContent] = useState<Preview>()
  const [error, setError] = useState('')
  const [downloadState, setDownloadState] = useState('')
  const [downloading, setDownloading] = useState(false)
  const [opening, setOpening] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [controls, setControls] = useState(true)
  const [zoom, setZoom] = useState({scale: 1, x: 0, y: 0})
  const gesture = useRef<{mode: 'pinch' | 'pan' | 'swipe'; startDist: number; startScale: number; startX: number; startY: number; baseX: number; baseY: number; moved: boolean} | null>(null)
  const lastTap = useRef(0)
  const nativeOpen = canNativeOpenFile()
  const shareable = canShare()
  const mode = previewMode(file)
  const failure = useCallback(() => setError('This file could not be previewed. Download a copy to open it on your device.'), [])
  const currentIndex = files?.findIndex(item => item.id === file.id) ?? -1
  const prevFile = currentIndex > 0 ? files?.[currentIndex - 1] : undefined
  const nextFile = currentIndex >= 0 && files && currentIndex < files.length - 1 ? files[currentIndex + 1] : undefined

  useLayoutEffect(() => {
    const node = dialog.current
    node?.showModal()
    const back = (event: Event) => {
      if (node?.matches(':modal')) {
        event.preventDefault()
        node.dispatchEvent(new Event('cancel', {cancelable: true}))
      }
    }
    document.addEventListener('lt:back', back)
    return () => {
      document.removeEventListener('lt:back', back)
      node?.close()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const {signal} = controller
    let temporaryUrl: string | undefined
    setContent(undefined)
    setError('')
    async function load() {
      if (mode === 'unsupported' || mode === 'word') return
      const local = await readFile(file).catch(() => undefined)
      signal.throwIfAborted()
      if (!connected && !local) throw new Error('Reconnect to open this file.')
      if (mode === 'text') {
        const headers = file.size > TEXT_LIMIT ? {Range: 'bytes=0-' + (TEXT_LIMIT - 1)} : undefined
        const response = local ? undefined : await fetch(fileUrl(file.id), {signal, headers, cache: 'no-store'})
        if (response && !response.ok) throw new Error('This file is unavailable.')
        const text = local ? await local.slice(0, TEXT_LIMIT).text() : await response!.text()
        if (!signal.aborted) setContent({text, truncated: file.size > TEXT_LIMIT})
      } else {
        if (local) temporaryUrl = URL.createObjectURL(local.slice(0, local.size, mode === 'pdf' ? 'application/pdf' : file.mime))
        setContent({source: temporaryUrl ?? fileUrl(file.id, 'inline')})
      }
    }
    void load().catch(reason => {if (!signal.aborted) setError((reason as Error).message)})
    return () => {
      controller.abort()
      if (temporaryUrl) URL.revokeObjectURL(temporaryUrl)
    }
  }, [file, connected, mode])

  async function download() {
    setDownloading(true)
    setDownloadState('')
    try {
      await downloadDefault(file, connected)
      if (mode === 'image') setDownloadState(isBundledAndroidApp() ? 'Saved to Downloads' : 'Download started')
    } catch (reason) {
      const message = (reason as Error).message
      setDownloadState(message)
      if (mode !== 'image') notify(message)
    } finally {
      setDownloading(false)
    }
  }

  async function openExternal() {
    setOpening(true)
    setDownloadState('')
    try {
      await openNativeFile(file, connected)
    } catch (reason) {
      const message = (reason as Error).message
      setDownloadState(message)
      notify(message)
    } finally {
      setOpening(false)
    }
  }

  async function share() {
    setSharing(true)
    setDownloadState('')
    try {
      await shareAttachment(file, connected)
    } catch (reason) {
      if ((reason as Error).name !== 'AbortError') {
        const message = (reason as Error).message
        setDownloadState(message)
        notify(message)
      }
    } finally {
      setSharing(false)
    }
  }

  useEffect(() => {
    setZoom({scale: 1, x: 0, y: 0})
    setDownloadState('')
  }, [file.id])

  useEffect(() => {
    if (!onSelect) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft' && prevFile) { event.preventDefault(); onSelect(prevFile) }
      else if (event.key === 'ArrowRight' && nextFile) { event.preventDefault(); onSelect(nextFile) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onSelect, prevFile, nextFile])

  function clampScale(next: number) {
    return Math.min(4, Math.max(1, next))
  }

  function stepZoom(delta: number) {
    setZoom(prev => {
      const scale = clampScale(prev.scale + delta)
      return scale === 1 ? {scale: 1, x: 0, y: 0} : {...prev, scale}
    })
  }

  function onPhotoWheel(event: WheelEvent<HTMLDivElement>) {
    if (!photo) return
    if (event.ctrlKey || zoom.scale > 1) {
      event.preventDefault()
      stepZoom(event.deltaY < 0 ? 0.35 : -0.35)
    }
  }

  function touchDistance(touches: TouchEvent['touches']) {
    return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY)
  }

  function onTouchStart(event: TouchEvent<HTMLDivElement>) {
    if (event.touches.length === 2) {
      gesture.current = {mode: 'pinch', startDist: touchDistance(event.touches), startScale: zoom.scale,
        startX: 0, startY: 0, baseX: zoom.x, baseY: zoom.y, moved: true}
    } else if (event.touches.length === 1) {
      const t = event.touches[0]
      gesture.current = {mode: zoom.scale > 1 ? 'pan' : 'swipe', startDist: 0, startScale: zoom.scale,
        startX: t.clientX, startY: t.clientY, baseX: zoom.x, baseY: zoom.y, moved: false}
    }
  }

  function onTouchMove(event: TouchEvent<HTMLDivElement>) {
    const active = gesture.current
    if (!active) return
    if (active.mode === 'pinch' && event.touches.length === 2 && active.startDist > 0) {
      const scale = clampScale(active.startScale * (touchDistance(event.touches) / active.startDist))
      setZoom(prev => scale === 1 ? {scale: 1, x: 0, y: 0} : {...prev, scale})
    } else if (active.mode === 'pan' && event.touches.length === 1) {
      const dx = event.touches[0].clientX - active.startX
      const dy = event.touches[0].clientY - active.startY
      if (Math.hypot(dx, dy) > 4) active.moved = true
      setZoom(prev => ({...prev, x: active.baseX + dx, y: active.baseY + dy}))
    } else if (active.mode === 'swipe' && event.touches.length === 1) {
      const dx = event.touches[0].clientX - active.startX
      if (Math.abs(dx) > 10) active.moved = true
    }
  }

  function onTouchEnd(event: TouchEvent<HTMLDivElement>) {
    const active = gesture.current
    gesture.current = null
    if (!active) return
    if (active.mode === 'swipe' && event.changedTouches.length === 1 && onSelect) {
      const dx = event.changedTouches[0].clientX - active.startX
      const dy = event.changedTouches[0].clientY - active.startY
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        if (dx < 0 && nextFile) onSelect(nextFile)
        else if (dx > 0 && prevFile) onSelect(prevFile)
      }
    }
  }

  function onPhotoTap() {
    if (gesture.current?.moved) return
    const now = Date.now()
    if (now - lastTap.current < 280) {
      lastTap.current = 0
      setZoom(prev => prev.scale > 1 ? {scale: 1, x: 0, y: 0} : {scale: 2.4, x: 0, y: 0})
    } else {
      lastTap.current = now
      if (zoom.scale === 1) setControls(visible => !visible)
    }
  }

  const photo = mode === 'image'
  return <dialog ref={dialog} className={'file-viewer ' + mode + (photo && !controls ? ' controls-hidden' : '')} aria-labelledby={title}
    onCancel={event => {event.preventDefault(); onClose()}} onClick={event => {if (event.target === event.currentTarget) onClose()}}>
    <section className="file-viewer-panel">
      <header className="file-viewer-header">
        {photo && <button className="icon-button" type="button" aria-label="Close viewer" title="Close viewer"
          onClick={onClose} autoFocus><ArrowLeft size={22}/></button>}
        <div><h2 id={title}>{file.filename}</h2><small>{sizeLabel(file.size)}{files && files.length > 1 && currentIndex >= 0 ? ` · ${currentIndex + 1} / ${files.length}` : ''}</small></div>
        {photo && <>
          <button className="icon-button" type="button" aria-label="Zoom out" title="Zoom out" disabled={zoom.scale <= 1} onClick={() => stepZoom(-0.5)}><ZoomOut size={19}/></button>
          <button className="icon-button" type="button" aria-label="Zoom in" title="Zoom in" disabled={zoom.scale >= 4} onClick={() => stepZoom(0.5)}><ZoomIn size={19}/></button>
        </>}
        {shareable && <button className="icon-button" type="button" aria-label="Share file" title="Share file" onClick={share} disabled={sharing}>
          {sharing ? <LoaderCircle className="spin" size={20}/> : <Share2 size={20}/>}
        </button>}
        <button className="icon-button" type="button" aria-label="Download file" title="Download file" onClick={download} disabled={downloading}>
          {downloading ? <LoaderCircle className="spin" size={20}/> : <ArrowDownToLine size={20}/>}
        </button>
        {!photo && <button className="icon-button" type="button" title="Close viewer" onClick={onClose} autoFocus><X size={21}/></button>}
      </header>
      <div className="file-viewer-body">
        {error || mode === 'unsupported' || mode === 'word' ? <div className="file-preview-state">
          <File size={26}/><p>{error || (nativeOpen ? 'Open this document in an app on your device.' : 'Download this file to open it in a compatible app.')}</p>
          {nativeOpen && <button className="button primary" onClick={openExternal} disabled={opening}>
            {opening ? <LoaderCircle className="spin" size={16}/> : <ExternalLink size={16}/>} Open with app
          </button>}
          <button className={'button ' + (nativeOpen ? 'secondary' : 'primary')} onClick={download} disabled={downloading}><ArrowDownToLine size={16}/> Download</button>
        </div> : !content ? <div className="file-preview-state" role="status"><LoaderCircle className="spin" size={21}/> Loading preview…</div> :
          'source' in content ? (
            mode === 'pdf' ? <div className="file-preview-state">
              <File size={26}/>
              {nativeOpen ? <button className="button primary" onClick={openExternal} disabled={opening}>
                {opening ? <LoaderCircle className="spin" size={16}/> : <ExternalLink size={16}/>} Open with app
              </button> :
              <a className="button primary" href={content.source} target="_blank" rel="noopener noreferrer">Open in browser</a>}
            </div> :
            photo ? <div className="viewer-photo" role="button" tabIndex={0}
              aria-label={controls ? 'Hide photo controls' : 'Show photo controls'}
              onClick={onPhotoTap}
              onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setControls(v => !v) } }}
              onWheel={onPhotoWheel}
              onTouchStart={onTouchStart}
              onTouchMove={onTouchMove}
              onTouchEnd={onTouchEnd}>
              <AnimatePresence mode="wait" initial={false}>
                <motion.img key={file.id} className="viewer-image" src={content.source} alt={file.filename} draggable={false} onError={failure}
                  initial={{opacity: 0, scale: 0.97}} animate={{opacity: 1, scale: 1}} exit={{opacity: 0, scale: 0.97}}
                  transition={{duration: 0.16}}
                  style={{transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.scale})`,
                    transition: gesture.current ? 'none' : 'transform 160ms ease-out'}}/>
              </AnimatePresence>
              {zoom.scale > 1.05 && <span className="viewer-zoom-badge">{zoom.scale.toFixed(1)}x</span>}
            </div> :
            mode === 'video' ? <video src={content.source} controls playsInline preload="metadata" onError={failure}/> :
              <audio src={content.source} controls onError={failure}/>
          ) :
            <div className="text-preview"><pre>{content.text}</pre>{content.truncated && <p>Download to read the full file.</p>}</div>}
        {onSelect && prevFile && (!photo || controls) && (
          <button type="button" className="icon-button viewer-nav prev" aria-label="Previous file" title="Previous file"
            onClick={event => { event.stopPropagation(); onSelect(prevFile) }}><ChevronLeft size={24}/></button>
        )}
        {onSelect && nextFile && (!photo || controls) && (
          <button type="button" className="icon-button viewer-nav next" aria-label="Next file" title="Next file"
            onClick={event => { event.stopPropagation(); onSelect(nextFile) }}><ChevronRight size={24}/></button>
        )}
      </div>
      {downloadState && <p className="file-viewer-status" role="status">{downloadState}</p>}
    </section>
  </dialog>
}
