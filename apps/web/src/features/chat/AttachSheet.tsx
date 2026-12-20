import {useCallback, useEffect, useMemo, useRef, useState, type PointerEvent} from 'react'
import {AnimatePresence, motion} from 'framer-motion'
import gsap from 'gsap'
import {useGSAP} from '@gsap/react'
import {Check, CheckSquare, FileText, FolderOpen, Images, LoaderCircle, Send, X} from 'lucide-react'

gsap.registerPlugin(useGSAP)
import {fileUrl, sizeLabel, type Message} from '../../shared/api'
import {readFile} from '../../shared/storage'

type Tab = 'gallery' | 'docs'

export type NativeEntry = {
  uri: string
  name: string
  mime: string | null
  size: number
  thumb?: string
}

type BridgeWindow = Window & {
  LocalTransferHost?: {
    listRecentMedia?: (reqId: string, limit: number) => void
    listRecentDocs?: (reqId: string, limit: number) => void
    readUriBase64?: (reqId: string, uri: string) => void
  }
  __ltMediaCallback?: (reqId: string, json: string) => void
  __ltFileCallback?: (reqId: string, base64: string, error: string) => void
}

const pendingMedia = new Map<string, (items: NativeEntry[]) => void>()
const pendingFiles = new Map<string, {resolve: (b64: string) => void; reject: (err: Error) => void}>()

if (typeof window !== 'undefined') {
  const w = window as BridgeWindow
  w.__ltMediaCallback = (reqId, json) => {
    const cb = pendingMedia.get(reqId)
    if (!cb) return
    pendingMedia.delete(reqId)
    try { cb(JSON.parse(json) as NativeEntry[]) } catch { cb([]) }
  }
  w.__ltFileCallback = (reqId, b64, error) => {
    const job = pendingFiles.get(reqId)
    if (!job) return
    pendingFiles.delete(reqId)
    if (error) job.reject(new Error(error))
    else job.resolve(b64)
  }
}

function queryNative(kind: Tab): Promise<NativeEntry[]> {
  const bridge = (window as BridgeWindow).LocalTransferHost
  const fn = kind === 'gallery' ? bridge?.listRecentMedia : bridge?.listRecentDocs
  if (!fn) return Promise.resolve([])
  return new Promise(resolve => {
    const reqId = crypto.randomUUID()
    pendingMedia.set(reqId, resolve)
    fn.call(bridge, reqId, kind === 'gallery' ? 40 : 30)
  })
}

export async function readNativeFile(entry: NativeEntry): Promise<File> {
  const bridge = (window as BridgeWindow).LocalTransferHost
  if (!bridge?.readUriBase64) throw new Error('File access unavailable.')
  const b64 = await new Promise<string>((resolve, reject) => {
    const reqId = crypto.randomUUID()
    pendingFiles.set(reqId, {resolve, reject})
    bridge.readUriBase64!(reqId, entry.uri)
  })
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new File([bytes], entry.name, {type: entry.mime || 'application/octet-stream'})
}

export function AttachSheet({
  messages,
  connected,
  onBrowse,
  onSendFiles,
  onSendNative,
  onClose,
  notify,
}: {
  messages: Message[]
  connected: boolean
  onBrowse: () => void
  onSendFiles: (files: File[]) => Promise<void>
  onSendNative?: (entries: NativeEntry[]) => Promise<void>
  onClose: () => void
  notify: (msg: string) => void
}) {
  const [tab, setTab] = useState<Tab>('gallery')
  const [nativeItems, setNativeItems] = useState<NativeEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [sendingUri, setSendingUri] = useState('')
  const [multi, setMulti] = useState(false)
  const [selectedNative, setSelectedNative] = useState<Map<string, NativeEntry>>(() => new Map())
  const [selectedShared, setSelectedShared] = useState<Map<string, NonNullable<Message['attachment']>>>(() => new Map())
  const hasNative = Boolean((window as BridgeWindow).LocalTransferHost?.listRecentMedia)
  const bodyRef = useRef<HTMLDivElement>(null)
  const holdRef = useRef<{timer: number; x: number; y: number; key: string} | null>(null)
  const longPressedRef = useRef<string | null>(null)

  const cancelHold = useCallback(() => {
    if (holdRef.current) window.clearTimeout(holdRef.current.timer)
    holdRef.current = null
  }, [])

  useEffect(() => cancelHold, [cancelHold])

  useGSAP(() => {
    if (loading || !bodyRef.current) return
    const mm = gsap.matchMedia()
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      const targets = bodyRef.current?.querySelectorAll('.attach-thumb, .attach-doc')
      if (!targets?.length) return
      gsap.from(targets, {
        opacity: 0,
        y: 8,
        scale: 0.96,
        duration: 0.2,
        stagger: {each: 0.015, from: 'start'},
        ease: 'power2.out',
        clearProps: 'transform,opacity',
      })
    })
  }, {scope: bodyRef, dependencies: [tab, loading, nativeItems.length], revertOnUpdate: true})

  useEffect(() => {
    if (!hasNative) return
    let active = true
    const load = () => {
      setLoading(true)
      void queryNative(tab).then(items => {
        if (active) setNativeItems(items)
      }).finally(() => {
        if (active) setLoading(false)
      })
    }
    load()
    const onPerms = () => load()
    window.addEventListener('lt:permissions-granted', onPerms)
    return () => {
      active = false
      window.removeEventListener('lt:permissions-granted', onPerms)
    }
  }, [hasNative, tab])

  const recentShared = useMemo(() => {
    const seen = new Set<string>()
    const list: NonNullable<Message['attachment']>[] = []
    for (let i = messages.length - 1; i >= 0; i--) {
      const att = messages[i]?.attachment
      if (!att || messages[i].deleted_at || seen.has(att.id)) continue
      const isMedia = att.kind === 'image' || att.kind === 'video' || att.kind === 'photo'
      if ((tab === 'gallery' && isMedia) || (tab === 'docs' && !isMedia)) {
        seen.add(att.id)
        list.push(att)
        if (list.length >= 24) break
      }
    }
    return list
  }, [messages, tab])

  const nativeOrder = useMemo(() => {
    const map = new Map<string, number>()
    let idx = 1
    for (const key of selectedNative.keys()) map.set(key, idx++)
    return map
  }, [selectedNative])

  const sharedOrder = useMemo(() => {
    const map = new Map<string, number>()
    let idx = 1
    for (const key of selectedShared.keys()) map.set(key, idx++)
    return map
  }, [selectedShared])

  const pickedCount = hasNative ? selectedNative.size : selectedShared.size
  const isSelecting = multi || pickedCount > 0

  function toggleNative(entry: NativeEntry) {
    setSelectedNative(prev => {
      const next = new Map(prev)
      if (next.has(entry.uri)) next.delete(entry.uri)
      else next.set(entry.uri, entry)
      return next
    })
  }

  function toggleShared(att: NonNullable<Message['attachment']>) {
    setSelectedShared(prev => {
      const next = new Map(prev)
      if (next.has(att.id)) next.delete(att.id)
      else next.set(att.id, att)
      return next
    })
  }

  function startHold(event: PointerEvent<HTMLElement>, key: string, onSelect: () => void) {
    if (event.pointerType !== 'touch' || !event.isPrimary) return
    cancelHold()
    const timer = window.setTimeout(() => {
      longPressedRef.current = key
      setMulti(true)
      onSelect()
    }, 380)
    holdRef.current = {timer, x: event.clientX, y: event.clientY, key}
  }

  function moveHold(event: PointerEvent<HTMLElement>) {
    if (!holdRef.current) return
    if (Math.hypot(event.clientX - holdRef.current.x, event.clientY - holdRef.current.y) > 10) {
      cancelHold()
    }
  }

  async function pickNative(entry: NativeEntry) {
    if (longPressedRef.current === entry.uri) {
      longPressedRef.current = null
      return
    }
    if (isSelecting) {
      toggleNative(entry)
      return
    }
    if (sendingUri) return
    setSendingUri(entry.uri)
    try {
      const hasStreamUpload = Boolean((window as Window & {LocalTransferHost?: {enqueueTransfer?: unknown}}).LocalTransferHost?.enqueueTransfer)
      if (hasStreamUpload && onSendNative) {
        onClose()
        await onSendNative([entry])
        return
      }
      const file = await readNativeFile(entry)
      onClose()
      await onSendFiles([file])
    } catch (error) {
      notify((error as Error).message)
    } finally {
      setSendingUri('')
    }
  }

  async function pickShared(att: NonNullable<Message['attachment']>) {
    if (longPressedRef.current === att.id) {
      longPressedRef.current = null
      return
    }
    if (isSelecting) {
      toggleShared(att)
      return
    }
    if (sendingUri) return
    setSendingUri(att.id)
    try {
      let file = await readFile(att)
      if (!file) {
        if (!connected) throw new Error('Reconnect to attach this file.')
        const res = await fetch(fileUrl(att.id), {credentials: 'include'})
        if (!res.ok) throw new Error('Could not load attachment.')
        const blob = await res.blob()
        file = new File([blob], att.filename, {type: att.mime})
      }
      onClose()
      await onSendFiles([file])
    } catch (error) {
      notify((error as Error).message)
    } finally {
      setSendingUri('')
    }
  }

  function clearSelection() {
    setSelectedNative(new Map())
    setSelectedShared(new Map())
    setMulti(false)
  }

  async function sendSelected() {
    if (!pickedCount || sendingUri) return
    setSendingUri('batch')
    try {
      if (hasNative) {
        const entries = [...selectedNative.values()]
        const hasStreamUpload = Boolean((window as Window & {LocalTransferHost?: {enqueueTransfer?: unknown}}).LocalTransferHost?.enqueueTransfer)
        if (hasStreamUpload && onSendNative) {
          onClose()
          await onSendNative(entries)
          return
        }
        const files = await Promise.all(entries.map(readNativeFile))
        onClose()
        await onSendFiles(files)
      } else {
        const files: File[] = []
        for (const att of selectedShared.values()) {
          let file = await readFile(att)
          if (!file) {
            if (!connected) throw new Error('Reconnect to attach this file.')
            const res = await fetch(fileUrl(att.id), {credentials: 'include'})
            if (!res.ok) throw new Error('Could not load attachment.')
            file = new File([await res.blob()], att.filename, {type: att.mime})
          }
          files.push(file)
        }
        onClose()
        await onSendFiles(files)
      }
    } catch (error) {
      notify((error as Error).message)
    } finally {
      setSendingUri('')
    }
  }

  return (
    <motion.div className="attach-sheet" role="region" aria-label="Attach files"
      initial={{opacity: 0, y: 8, scale: 0.985}}
      animate={{opacity: 1, y: 0, scale: 1}}
      transition={{duration: 0.18}}>
      <div className="attach-tabs">
        <button type="button" className={tab === 'gallery' ? 'active' : ''} onClick={() => setTab('gallery')}>
          <Images size={15}/> Gallery
        </button>
        <button type="button" className={tab === 'docs' ? 'active' : ''} onClick={() => setTab('docs')}>
          <FileText size={15}/> Docs
        </button>
        <button type="button" onClick={() => { onClose(); onBrowse() }}>
          <FolderOpen size={15}/> Browse
        </button>
        <button type="button" className={'attach-multi' + (isSelecting ? ' active' : '')} aria-pressed={isSelecting}
          onClick={() => {
            if (isSelecting) clearSelection()
            else setMulti(true)
          }}>
          <CheckSquare size={15}/> {pickedCount > 0 ? pickedCount : 'Select'}
        </button>
        <button type="button" className="icon-button attach-close" aria-label="Close attachments" onClick={onClose}>
          <X size={16}/>
        </button>
      </div>
      <div className="attach-body" ref={bodyRef}>
        {loading ? (
          <div className="attach-empty"><LoaderCircle className="spin" size={18}/> Loading recent {tab === 'gallery' ? 'media' : 'documents'}…</div>
        ) : hasNative ? (
          nativeItems.length === 0 ? (
            <div className="attach-empty">
              <span>No recent {tab === 'gallery' ? 'photos or videos' : 'documents'} found.</span>
              <button type="button" className="button secondary" onClick={() => { onClose(); onBrowse() }}>Browse device</button>
            </div>
          ) : tab === 'gallery' ? (
            <div className="attach-grid">
              {nativeItems.map(item => {
                const order = nativeOrder.get(item.uri)
                const picked = order !== undefined
                return (
                  <div key={item.uri} className={'attach-thumb-wrap' + (picked ? ' picked' : '')}>
                    <button type="button" className={'attach-thumb' + (picked ? ' picked' : '')}
                      disabled={!!sendingUri}
                      onPointerDown={e => startHold(e, item.uri, () => toggleNative(item))}
                      onPointerMove={moveHold}
                      onPointerUp={cancelHold}
                      onPointerCancel={cancelHold}
                      onClick={() => void pickNative(item)}
                      title={item.name}>
                      {item.thumb ? <img src={item.thumb} alt={item.name} decoding="async"/> : <Images size={22}/>}
                    </button>
                    <button type="button"
                      className={'attach-badge' + (picked ? ' checked' : '')}
                      aria-label={(picked ? 'Deselect ' : 'Select ') + item.name}
                      aria-pressed={picked}
                      onClick={e => {
                        e.stopPropagation()
                        toggleNative(item)
                      }}>
                      {picked ? order : null}
                    </button>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="attach-docs">
              {nativeItems.map(item => {
                const order = nativeOrder.get(item.uri)
                const picked = order !== undefined
                return (
                  <div key={item.uri} className={'attach-doc-wrap' + (picked ? ' picked' : '')}>
                    <button type="button" className={'attach-doc' + (picked ? ' picked' : '')}
                      disabled={!!sendingUri}
                      onPointerDown={e => startHold(e, item.uri, () => toggleNative(item))}
                      onPointerMove={moveHold}
                      onPointerUp={cancelHold}
                      onPointerCancel={cancelHold}
                      onClick={() => void pickNative(item)}>
                      <FileText size={18}/>
                      <span><strong>{item.name}</strong><small>{sizeLabel(item.size)}</small></span>
                    </button>
                    <button type="button"
                      className={'attach-badge inline' + (picked ? ' checked' : '')}
                      aria-label={(picked ? 'Deselect ' : 'Select ') + item.name}
                      aria-pressed={picked}
                      onClick={e => {
                        e.stopPropagation()
                        toggleNative(item)
                      }}>
                      {picked ? order : <Check size={11} className="attach-badge-hint"/>}
                    </button>
                  </div>
                )
              })}
            </div>
          )
        ) : recentShared.length === 0 ? (
          <div className="attach-empty">
            <span>No recent {tab === 'gallery' ? 'media' : 'documents'} in chat yet. Paste or browse to send.</span>
            <button type="button" className="button secondary" onClick={() => { onClose(); onBrowse() }}>Browse files</button>
          </div>
        ) : tab === 'gallery' ? (
          <div className="attach-grid">
            {recentShared.map(att => {
              const order = sharedOrder.get(att.id)
              const picked = order !== undefined
              return (
                <div key={att.id} className={'attach-thumb-wrap' + (picked ? ' picked' : '')}>
                  <button type="button" className={'attach-thumb' + (picked ? ' picked' : '')}
                    disabled={!!sendingUri}
                    onPointerDown={e => startHold(e, att.id, () => toggleShared(att))}
                    onPointerMove={moveHold}
                    onPointerUp={cancelHold}
                    onPointerCancel={cancelHold}
                    onClick={() => void pickShared(att)}
                    title={att.filename}>
                    {att.has_preview ? <img src={fileUrl(att.id, 'preview')} alt={att.filename} decoding="async"/> : <Images size={22}/>}
                  </button>
                  <button type="button"
                    className={'attach-badge' + (picked ? ' checked' : '')}
                    aria-label={(picked ? 'Deselect ' : 'Select ') + att.filename}
                    aria-pressed={picked}
                    onClick={e => {
                      e.stopPropagation()
                      toggleShared(att)
                    }}>
                    {picked ? order : null}
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="attach-docs">
            {recentShared.map(att => {
              const order = sharedOrder.get(att.id)
              const picked = order !== undefined
              return (
                <div key={att.id} className={'attach-doc-wrap' + (picked ? ' picked' : '')}>
                  <button type="button" className={'attach-doc' + (picked ? ' picked' : '')}
                    disabled={!!sendingUri}
                    onPointerDown={e => startHold(e, att.id, () => toggleShared(att))}
                    onPointerMove={moveHold}
                    onPointerUp={cancelHold}
                    onPointerCancel={cancelHold}
                    onClick={() => void pickShared(att)}>
                    <FileText size={18}/>
                    <span><strong>{att.filename}</strong><small>{sizeLabel(att.size)}</small></span>
                  </button>
                  <button type="button"
                    className={'attach-badge inline' + (picked ? ' checked' : '')}
                    aria-label={(picked ? 'Deselect ' : 'Select ') + att.filename}
                    aria-pressed={picked}
                    onClick={e => {
                      e.stopPropagation()
                      toggleShared(att)
                    }}>
                    {picked ? order : <Check size={11} className="attach-badge-hint"/>}
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>
      <AnimatePresence>
        {pickedCount > 0 && (
          <motion.div className="attach-footer"
            initial={{opacity: 0, height: 0}}
            animate={{opacity: 1, height: 'auto'}}
            exit={{opacity: 0, height: 0}}
            transition={{duration: 0.16}}>
            <button type="button" className="button secondary attach-clear" onClick={clearSelection}>Clear</button>
            <span>{pickedCount} {pickedCount === 1 ? 'file' : 'files'} selected</span>
            <button type="button" className="button primary" disabled={!!sendingUri} onClick={() => void sendSelected()}>
              {sendingUri ? <LoaderCircle className="spin" size={15}/> : <Send size={15}/>} Send {pickedCount}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
