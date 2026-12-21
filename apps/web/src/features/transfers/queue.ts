import {useCallback, useEffect, useState} from 'react'
import {openDB} from 'idb'
import {apiOrigin} from '../../../../android'
import {api, ApiError, TEMP_THREAD_ID, type Message, type Session} from '../../shared/api'
import {markPreviewDecoded, saveDims, storePreviewUrl} from './previewCache'

export type Job = {
  id: string; account: string; name: string; size: number; offset: number; created: number
  recipient?: string; batch?: string; thread_id?: string; file?: File; desktop?: boolean
  mime?: string; kind?: string; width?: number; height?: number; has_thumb?: boolean
  state: 'waiting' | 'sending' | 'attention' | 'cancelled'; error?: string; speed?: number
}
type Snapshot = {offset: number; state: 'open' | 'complete' | 'cancelled'; message: Message | null; chunks?: [number, number][]}
type NativeEntry = {uri: string; name: string; size: number; mime: string | null}
type DesktopEntry = {id: string; name: string; size: number; batch?: string; created: number; recipient?: string}
type Bridge = Window & {
  LocalTransferHost?: {
    enqueueTransfer?: (origin: string, files: string) => void
    transferQueue?: () => string
    transferAction?: (origin: string, id: string, action: string) => void
    transferActive?: (origin: string) => void
    stageChunk?: (id: string, offset: number, size: number, chunk: string) => boolean
    stageFile?: (origin: string, file: string) => boolean
    discardStage?: (id: string) => void
  }
  pywebview?: {api: {
    queued_files: () => Promise<DesktopEntry[]>
    read_chunk: (id: string, offset: number, size: number) => Promise<string>
    remove_queued_file: (id: string) => Promise<void>
    queued_text: () => Promise<{id: string; body: string}[]>
    remove_queued_text: (id: string) => Promise<void>
    stage_browser_chunk?: (id: string, offset: number, size: number, chunk: string) => Promise<boolean>
    stage_browser_file?: (item: DesktopEntry) => Promise<boolean>
    discard_browser_stage?: (id: string) => Promise<void>
  }}
}
const platform = window as Bridge
const db = openDB('local-transfer-outgoing', 1, {upgrade(database) {
  database.createObjectStore('files', {keyPath: 'id'})
}})
const updateEvent = 'lt:transfer-queue'
const controllers = new Map<string, AbortController>()
const chunkSize = 4 * 1024 * 1024
const directLimit = 8 * 1024 * 1024
const parallelChunks = 3
const parallelFiles = 3
const refresh = () => window.dispatchEvent(new Event(updateEvent))
const jobPreviewUrls = new Map<string, string>()

function inferKind(name: string, mime?: string): string {
  const m = (mime || '').toLowerCase()
  if (m.startsWith('image/') && m !== 'image/svg+xml') return 'photo'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  const lower = name.toLowerCase()
  if (/\.(png|jpe?g|gif|webp|avif|bmp|ico|heic|heif)$/.test(lower)) return 'photo'
  if (/\.(mp4|webm|mov|mkv|avi|m4v|ogg)$/.test(lower)) return 'video'
  if (/\.(mp3|wav|m4a|aac|flac|ogg)$/.test(lower)) return 'audio'
  if (/\.(pdf|txt|md|csv|tsv|doc|docx|xlsx|xls|ppt|pptx|odt|ods|rtf|epub)$/.test(lower)) return 'document'
  return 'other'
}

export function getJobPreviewUrl(job: Job): string {
  if (job.has_thumb) {
    return 'https://appassets.androidplatform.net/__outgoing_thumb/' + encodeURIComponent(job.id)
  }
  const existing = jobPreviewUrls.get(job.id)
  if (existing) return existing
  if (job.file && inferKind(job.name, job.file.type || job.mime) === 'photo') {
    const url = URL.createObjectURL(job.file)
    jobPreviewUrls.set(job.id, url)
    return url
  }
  return ''
}

function revokeJobPreviewUrl(id: string) {
  const url = jobPreviewUrls.get(id)
  if (url) {
    URL.revokeObjectURL(url)
    jobPreviewUrls.delete(id)
  }
}

function promoteJobPreviewUrl(id: string) {
  const url = jobPreviewUrls.get(id)
  if (url) {
    jobPreviewUrls.delete(id)
    storePreviewUrl(id, url, true)
    markPreviewDecoded(id)
  }
}

export function jobKind(job: Job): string {
  return job.kind || inferKind(job.name, job.file?.type || job.mime)
}

function base64(bytes: Uint8Array) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

async function stageLocally(file: File, batch: string | undefined, recipient: string | undefined, threadId: string) {
  const native = platform.LocalTransferHost
  const desktop = platform.pywebview?.api
  if (!native?.stageChunk && !desktop?.stage_browser_chunk) return false
  const id = crypto.randomUUID()
  const item = {id, name: file.name, mime: file.type || undefined, size: file.size, created: Date.now(), batch, recipient, thread_id: threadId}
  try {
    const stride = 512 * 1024
    for (let offset = 0; offset < Math.max(file.size, 1); offset += stride) {
      const bytes = new Uint8Array(await file.slice(offset, offset + stride).arrayBuffer())
      const encoded = base64(bytes)
      const accepted = native?.stageChunk ? native.stageChunk(id, offset, bytes.byteLength, encoded) :
        await desktop?.stage_browser_chunk?.(id, offset, bytes.byteLength, encoded)
      if (!accepted) throw new Error('Could not store ' + file.name + ' in the local queue')
    }
    const saved = native?.stageFile ? native.stageFile(apiOrigin(), JSON.stringify(item)) :
      await desktop?.stage_browser_file?.(item)
    if (!saved) throw new Error('Could not queue ' + file.name)
    return true
  } catch (error) {
    native?.discardStage?.(id)
    await desktop?.discard_browser_stage?.(id)
    throw error
  }
}

async function put(job: Job) {
  await (await db).put('files', job)
  refresh()
}

async function remove(job: Job, preservePreview = false) {
  if (preservePreview) promoteJobPreviewUrl(job.id)
  else revokeJobPreviewUrl(job.id)
  if (job.desktop) await platform.pywebview?.api.remove_queued_file(job.id)
  await (await db).delete('files', job.id)
  refresh()
}

async function list(account: string): Promise<Job[]> {
  return ((await (await db).getAll('files')) as Job[]).filter(job => job.account === account)
    .sort((a, b) => a.created - b.created)
}

async function sha256Hex(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

async function transmit(job: Job, signal: AbortSignal) {
  if (job.file && job.size > 0 && job.size <= directLimit) {
    const started = performance.now()
    const bytes = await job.file.arrayBuffer()
    const sha = await sha256Hex(bytes)
    const params = new URLSearchParams({filename: job.name, sha256: sha})
    if (job.batch) params.set('batch_id', job.batch)
    if (job.recipient) params.set('recipient_id', job.recipient)
    if (job.thread_id) params.set('thread_id', job.thread_id)
    const response = await fetch(apiOrigin() + '/api/transfers/direct/' + job.id + '?' + params, {
      method: 'POST', credentials: 'include', signal,
      headers: {'Content-Type': 'application/octet-stream'}, body: bytes,
    })
    if (!response.ok) {
      const error = await response.json().catch(() => null)
      throw new ApiError(response.status, error?.detail ?? 'The transfer was interrupted')
    }
    const result = await response.json() as Snapshot
    signal.throwIfAborted()
    await put({...job, offset: job.size, state: 'sending',
      speed: job.size / Math.max(.05, (performance.now() - started) / 1000)})
    return result.message
  }

  const base = '/transfers/' + job.id
  let result = await api<Snapshot>(base, 'PUT', {
    filename: job.name, size: job.size, batch_id: job.batch, recipient_id: job.recipient,
    thread_id: job.thread_id,
  }, signal)
  const started = performance.now()

  if (job.file && result.state === 'open' && job.size > 0) {
    const doneOffsets = new Set((result.chunks ?? []).map(([offset]) => offset))
    let uploaded = (result.chunks ?? []).reduce((sum, [, length]) => sum + length, 0) || result.offset
    const pending: {offset: number; end: number}[] = []
    for (let offset = 0; offset < job.size; offset += chunkSize) {
      if (!doneOffsets.has(offset)) pending.push({offset, end: Math.min(offset + chunkSize, job.size)})
    }
    const initial = uploaded
    let cursor = 0
    const uploadSlice = async () => {
      while (cursor < pending.length) {
        signal.throwIfAborted()
        const slice = pending[cursor++]
        const bytes = await job.file!.slice(slice.offset, slice.end).arrayBuffer()
        const sha = await sha256Hex(bytes)
        const response = await fetch(apiOrigin() + '/api' + base + '?offset=' + slice.offset + '&sha256=' + sha + '&parallel=1', {
          method: 'PATCH', credentials: 'include', signal,
          headers: {'Content-Type': 'application/octet-stream'}, body: bytes,
        })
        if (!response.ok) {
          const error = await response.json().catch(() => null)
          throw new ApiError(response.status, error?.detail ?? 'The transfer was interrupted')
        }
        uploaded = Math.min(job.size, uploaded + (slice.end - slice.offset))
        signal.throwIfAborted()
        await put({...job, offset: uploaded, state: 'sending',
          speed: Math.max(0, uploaded - initial) / Math.max(.1, (performance.now() - started) / 1000)})
      }
    }
    await Promise.all(Array.from({length: Math.min(parallelChunks, pending.length)}, uploadSlice))
    result = await api<Snapshot>(base + '/finish', 'POST', {}, signal)
    return result.message
  }

  const initial = result.offset
  while (result.state === 'open' && result.offset < job.size) {
    const offset = result.offset
    const end = Math.min(offset + chunkSize, job.size)
    let bytes: ArrayBuffer | Uint8Array<ArrayBuffer>
    if (job.desktop && platform.pywebview) {
      const encoded = await platform.pywebview.api.read_chunk(job.id, offset, end - offset)
      if (!encoded) throw new ApiError(422, 'The staged Windows file is unavailable')
      bytes = Uint8Array.from(atob(encoded), item => item.charCodeAt(0))
    } else throw new ApiError(422, 'Select the source file again')
    const sha = await sha256Hex(bytes)
    const response = await fetch(apiOrigin() + '/api' + base + '?offset=' + offset + '&sha256=' + sha, {
      method: 'PATCH', credentials: 'include', signal,
      headers: {'Content-Type': 'application/octet-stream'}, body: bytes,
    })
    if (!response.ok) {
      const error = await response.json().catch(() => null)
      throw new ApiError(response.status, error?.detail ?? 'The transfer was interrupted')
    }
    result = await response.json() as Snapshot
    if (result.state === 'open' && result.offset <= offset) throw new ApiError(409, 'The laptop could not accept this chunk')
    signal.throwIfAborted()
    await put({...job, offset: result.offset, state: 'sending',
      speed: Math.max(0, result.offset - initial) / Math.max(.1, (performance.now() - started) / 1000)})
  }
  if (result.state === 'open') result = await api<Snapshot>(base + '/finish', 'POST', {}, signal)
  return result.message
}

export function useTransferQueue(
  session: Session,
  connected: boolean,
  onMessage: (message: Message) => void,
  notify: (message: string) => void,
  onFinished?: () => void,
) {
  const [jobs, setJobs] = useState<Job[]>([])
  const [nativeJobs, setNativeJobs] = useState<Job[]>([])
  const account = session.id
  const onComplete = useCallback((message: Message) => onMessage(message), [onMessage])

  useEffect(() => {
    let alive = true
    let lastNative = ''
    let activePoll: number | undefined
    function update() {
      void list(account).then(value => { if (alive) setJobs(value) }).catch(() => {})
    }
    function updateNative() {
      const raw = platform.LocalTransferHost?.transferQueue?.()
      if (raw && raw !== lastNative) {
        lastNative = raw
        try {
          const parsed = JSON.parse(raw) as Job[]
          setNativeJobs(parsed)
          if (parsed.length > 0 && activePoll === undefined) {
            activePoll = window.setInterval(updateNative, 750)
          } else if (parsed.length === 0 && activePoll !== undefined) {
            window.clearInterval(activePoll)
            activePoll = undefined
          }
        } catch {}
      }
    }
    function handleTransferMessage(event: Event) {
      const detail = (event as CustomEvent<string>).detail
      if (!detail) return
      try {
        const message = JSON.parse(detail) as Message
        if (message?.id) {
          if (message.attachment?.width && message.attachment?.height) {
            saveDims(message.attachment.id, message.attachment.width, message.attachment.height)
          }
          if (message.attachment?.kind === 'photo') {
            markPreviewDecoded(message.attachment.id)
          }
          onComplete(message)
        }
      } catch {}
    }
    function handleFinished() {
      updateNative()
      onFinished?.()
    }
    update()
    updateNative()
    window.addEventListener(updateEvent, update)
    window.addEventListener(updateEvent, updateNative)
    window.addEventListener('lt:transfer-message', handleTransferMessage)
    window.addEventListener('lt:transfer-finished', handleFinished)
    return () => {
      alive = false
      window.removeEventListener(updateEvent, update)
      window.removeEventListener(updateEvent, updateNative)
      window.removeEventListener('lt:transfer-message', handleTransferMessage)
      window.removeEventListener('lt:transfer-finished', handleFinished)
      if (activePoll !== undefined) window.clearInterval(activePoll)
    }
  }, [account, onComplete, onFinished])

  useEffect(() => {
    if (!connected) return
    platform.LocalTransferHost?.transferActive?.(apiOrigin())
    let active = true
    let running = false
    let next = 0
    let retry = 1000

    async function drain() {
      if (running || !active || Date.now() < next) return
      running = true
      try {
        const desktop = session.is_owner ? platform.pywebview?.api : undefined
        const items = await list(account)
        if (desktop?.queued_files && desktop.queued_text) {
          const known = new Set(items.map(item => item.id))
          for (const entry of await desktop.queued_files()) {
            if (!known.has(entry.id)) await put({...entry, account, offset: 0, state: 'waiting', desktop: true})
          }
          for (const entry of await desktop.queued_text()) {
            const delivered = await api<Message>('/messages', 'POST', {id: entry.id, body: entry.body, direct: true})
            onComplete(delivered)
            await desktop.remove_queued_text(entry.id)
          }
        }
        const pendingJobs = await list(account)
        let jobIndex = 0
        let firstTransientError: unknown
        const runJob = async () => {
          while (active && jobIndex < pendingJobs.length) {
            const job = pendingJobs[jobIndex++]
            if (job.state === 'attention') continue
            if (job.state === 'cancelled') {
              try { await api('/transfers/' + job.id, 'DELETE') }
              catch (error) { if (!(error instanceof ApiError && error.status === 409)) throw error }
              await remove(job)
              continue
            }
            const controller = new AbortController()
            controllers.set(job.id, controller)
            try {
              await put({...job, state: 'sending'})
              const message = await transmit(job, controller.signal)
              if (controller.signal.aborted) continue
              promoteJobPreviewUrl(job.id)
              if (message?.attachment?.width && message.attachment.height) {
                saveDims(message.attachment.id, message.attachment.width, message.attachment.height)
              }
              if (message) onComplete(message)
              await remove(job, true)
              retry = 1000
            } catch (error) {
              if (controller.signal.aborted) continue
              const terminal = error instanceof ApiError && [400, 401, 403, 404, 409, 413, 422, 507].includes(error.status)
              const current = await (await db).get('files', job.id) as Job | undefined
              if (current?.state !== 'cancelled') await put({...current ?? job, state: terminal ? 'attention' : 'waiting',
                speed: undefined, error: terminal ? (error as Error).message : undefined})
              if (!terminal) {
                firstTransientError = firstTransientError ?? error
                return
              }
            } finally { controllers.delete(job.id) }
          }
        }
        await Promise.all(Array.from({length: Math.min(parallelFiles, pendingJobs.length)}, runJob))
        if (firstTransientError) throw firstTransientError
      } catch {
        next = Date.now() + retry
        retry = Math.min(15000, retry * 2)
      } finally { running = false }
    }
    const timer = window.setInterval(kick, 800)
    function kick() {
      if (!active) return
      const work = () => drain()
      if (navigator.locks) void navigator.locks.request('lt-transfer-' + account, {ifAvailable: true}, lock => lock ? work() : undefined)
      else void work()
    }
    kick()
    window.addEventListener('online', kick)
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('online', kick) }
  }, [account, connected, onComplete, session.is_owner])

  async function enqueue(files: File[], recipient?: string, threadId: string = TEMP_THREAD_ID) {
    if (!files.length) return
    const batch = files.length > 1 ? crypto.randomUUID() : undefined
    try {
      const tooLarge = files.find(file => file.size > 10 * 1024 ** 3)
      if (tooLarge) throw new Error(tooLarge.name + ' exceeds the 10 GiB limit')
      const now = Date.now()
      for (const [index, file] of files.entries()) {
        if (await stageLocally(file, batch, recipient, threadId)) continue
        const kind = inferKind(file.name, file.type)
        await put({id: crypto.randomUUID(), account, name: file.name, mime: file.type || undefined, kind,
          size: file.size, offset: 0, created: now + index, state: 'waiting', file, batch, recipient, thread_id: threadId})
      }
      refresh()
    } catch (error) { notify((error as Error).message) }
  }

  function enqueueNative(files: NativeEntry[], threadId: string = TEMP_THREAD_ID) {
    if (!platform.LocalTransferHost?.enqueueTransfer) return false
    const tagged = files.map(f => ({...f, thread_id: threadId}))
    platform.LocalTransferHost.enqueueTransfer(apiOrigin(), JSON.stringify(tagged))
    return true
  }

  async function action(job: Job, kind: 'retry' | 'cancel') {
    if (nativeJobs.some(item => item.id === job.id)) {
      platform.LocalTransferHost?.transferAction?.(apiOrigin(), job.id, kind)
      refresh()
      return
    }
    if (kind === 'cancel') controllers.get(job.id)?.abort()
    await put({...job, state: kind === 'retry' ? 'waiting' : 'cancelled', error: undefined})
  }

  return {jobs: [...nativeJobs, ...jobs].filter(job => job.state !== 'cancelled'), enqueue, enqueueNative, action}
}
