import {apiOrigin, isBundledAndroidApp} from '../../../../android'
import {api, ApiError} from '../../shared/api'

export type PcMode = 'quick_explore' | 'live_screen'
export type RouteKind = 'lan' | 'remote' | 'offline' | string

export type PcFeatures = {
  files: boolean
  apps: boolean
  power: boolean
  media_stream: boolean
  live_screen: boolean
  screen_audio: boolean
}

export type PcSession = {
  id: string
  device_id?: string
  device_name?: string
  mode: PcMode
  route: string
  connected_at: string
  last_seen_at: string
}

export type PcStatus = {
  hostname: string
  route: string
  features: PcFeatures
  require_mobile_pin: boolean
  has_pin: boolean
  pin_unlocked: boolean
  active_session: PcSession | null
  ffmpeg_available: boolean
  modes: {
    quick_explore: {ready: boolean}
    live_screen: {ready: boolean; phase?: number}
  }
}

export type PcSettings = {
  enabled_files: boolean
  enabled_apps: boolean
  enabled_power: boolean
  enabled_media_stream: boolean
  enabled_live_screen: boolean
  enabled_screen_audio: boolean
  allowed_drives: string[]
  require_mobile_pin: boolean
  has_pin: boolean
  updated_at?: string
}

export type PcAuditEntry = {
  id: number
  device_id: string | null
  device_name: string | null
  route: string
  action: string
  target: string
  ok: boolean
  detail: string
  created_at: string
}

export type DriveInfo = {
  name: string
  letter: string
  label: string
  path: string
  fstype: string
  total_bytes: number
  used_bytes: number
  free_bytes: number
  percent: number
}

export type QuickAccessItem = {
  name: string
  path: string
}

export type DrivesResponse = {
  drives: DriveInfo[]
  quick_access: QuickAccessItem[]
}

export type BreadcrumbItem = {
  name: string
  path: string
}

export type FsKind = 'folder' | 'video' | 'audio' | 'photo' | 'pdf' | 'text' | 'archive' | 'other'

export type FsEntry = {
  name: string
  path: string
  is_dir: boolean
  size: number
  mtime: string
  hidden: boolean
  ext: string
  mime: string
  kind: FsKind
  streamable: boolean
  native_playable: boolean
  previewable: boolean
}

export type FsListResponse = {
  path: string
  parent: string | null
  breadcrumbs: BreadcrumbItem[]
  items: FsEntry[]
  etag?: string
}

export type FsSearchResponse = {
  root: string
  query: string
  items: FsEntry[]
  truncated: boolean
}

export type FsTextPreview = {
  kind: 'text'
  name: string
  path: string
  size: number
  mime: string
  truncated: boolean
  content: string
}

export type FsMetaPreview = {
  kind: 'pdf' | 'audio' | 'video'
  name: string
  path: string
  size: number
  mime: string
  previewable?: boolean
  streamable?: boolean
  native_playable?: boolean
}

export type CatalogApp = {
  id: string
  name: string
  category: string
  shortcut_path: string
  target_path: string | null
}

export type PinnedApp = {
  id: string
  name: string
  exe_path: string
  args: string
  sort_order: number
  created_at: string
}

export type RunningWindow = {
  hwnd: number
  pid: number
  title: string
  process_name: string
  exe_path?: string
  memory_mb: number
  minimized: boolean
  maximized: boolean
  focused: boolean
}

export type ControlLevel = {
  level: number | null
  muted?: boolean | null
  supported: boolean
}

export type SystemStatus = {
  hostname: string
  cpu_percent: number
  cpu_count: number
  ram_used_bytes: number
  ram_total_bytes: number
  ram_percent: number
  disks: DriveInfo[]
  battery: {
    percent: number
    plugged: boolean
    secs_left: number | null
  } | null
  uptime_seconds: number
  volume: ControlLevel
  brightness: {level: number | null; supported: boolean}
  route: string
}

export type StreamQuality = 'original' | '720p' | '480p' | 'audio-low'

export type StreamTicket = {
  ticket: string
  expires_at: string
  path: string
  name: string
  size: number
  mime: string
  media_kind: 'audio' | 'video'
  native_playable: boolean
  ffmpeg_available: boolean
  available_qualities: StreamQuality[]
}

export type StreamPlaylist = {
  folder: string
  media_kind: 'audio' | 'video'
  current_index: number
  items: FsEntry[]
}

export type MediaKey = 'play_pause' | 'next' | 'prev' | 'stop' | 'volume_up' | 'volume_down' | 'mute'
export type PowerAction = 'lock' | 'sleep' | 'restart' | 'shutdown'
export type WindowAction = 'focus' | 'minimize' | 'maximize' | 'restore' | 'close' | 'kill'
export type FsSort = 'name' | 'size' | 'mtime' | 'type'
export type FsSortDir = 'asc' | 'desc'

const BLOCKED_OPEN_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.hta', '.msi', '.msp', '.mst',
  '.scr', '.com', '.pif', '.cpl', '.reg', '.inf', '.lnk', '.url', '.jar',
])

export function isBlockedOpenExt(ext: string) {
  return BLOCKED_OPEN_EXTS.has((ext || '').toLowerCase())
}

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const hrs = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  return `${mins}:${String(secs).padStart(2, '0')}`
}

export function formatUptime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--'
  const days = Math.floor(seconds / 86400)
  const hrs = Math.floor((seconds % 86400) / 3600)
  const mins = Math.floor((seconds % 3600) / 60)
  if (days > 0) return `${days}d ${hrs}h`
  if (hrs > 0) return `${hrs}h ${mins}m`
  return `${mins}m`
}

export function formatShortDate(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameYear = date.getFullYear() === now.getFullYear()
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : {year: 'numeric'}),
  })
}

export function formatDateTime(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function pcPreviewUrl(path: string, maxDim = 640, raw = false) {
  const params = new URLSearchParams({path, max_dim: String(maxDim)})
  if (raw) params.set('raw', 'true')
  return `${apiOrigin()}/api/pc/fs/preview?${params.toString()}`
}

export function pcDownloadUrl(path: string, inline = false) {
  const params = new URLSearchParams({path})
  if (inline) params.set('inline', 'true')
  return `${apiOrigin()}/api/pc/fs/download?${params.toString()}`
}

export function pcZipUrl(path: string) {
  const params = new URLSearchParams({path})
  return `${apiOrigin()}/api/pc/fs/zip?${params.toString()}`
}

export function pcAppIconUrl(ref: {catalog_id?: string; pinned_id?: string; pid?: number}) {
  const params = new URLSearchParams()
  if (ref.catalog_id) params.set('catalog_id', ref.catalog_id)
  else if (ref.pinned_id) params.set('pinned_id', ref.pinned_id)
  else if (ref.pid) params.set('pid', String(ref.pid))
  return `${apiOrigin()}/api/pc/apps/icon?${params.toString()}`
}

export function pcStreamUrl(ticket: string, quality: StreamQuality = 'original', start?: number) {
  const params = new URLSearchParams({ticket, quality})
  if (start !== undefined && start > 0) params.set('start', start.toFixed(1))
  return `${apiOrigin()}/api/pc/stream?${params.toString()}`
}

export const pcApi = {
  status: (signal?: AbortSignal) => api<PcStatus>('/pc/status', 'GET', undefined, signal),
  settings: () => api<PcSettings>('/pc/settings'),
  updateSettings: (body: Partial<Omit<PcSettings, 'has_pin' | 'updated_at'>>) =>
    api<PcSettings>('/pc/settings', 'PUT', body),
  setPin: (pin: string | null) => api<{has_pin: boolean}>('/pc/pin/set', 'POST', {pin}),
  verifyPin: (pin: string) => api<{unlocked: boolean; unlocked_until: string | null}>('/pc/pin/verify', 'POST', {pin}),
  audit: (limit = 40) => api<PcAuditEntry[]>(`/pc/audit?limit=${limit}`),
  sessions: () => api<PcSession[]>('/pc/sessions'),
  connect: (mode: PcMode) => api<PcSession>('/pc/sessions/connect', 'POST', {mode}),
  heartbeat: (sessionId: string) => api<PcSession>('/pc/sessions/heartbeat', 'POST', {session_id: sessionId}),
  disconnect: (sessionId?: string) => {
    const base = apiOrigin()
    const payload = JSON.stringify({session_id: sessionId ?? null})
    if (!isBundledAndroidApp() && typeof fetch === 'function') {
      return fetch(`${base}/api/pc/sessions/disconnect`, {
        method: 'POST',
        credentials: 'include',
        headers: {'Content-Type': 'application/json'},
        body: payload,
        keepalive: true,
      }).then(() => ({disconnected: 1})).catch(() => ({disconnected: 0}))
    }
    return api<{disconnected: number}>('/pc/sessions/disconnect', 'POST', {session_id: sessionId ?? null})
  },
  disconnectAll: () => api<{disconnected: number}>('/pc/sessions/disconnect-all', 'POST'),

  drives: (signal?: AbortSignal) => api<DrivesResponse>('/pc/fs/drives', 'GET', undefined, signal),
  list: (path: string, sort: FsSort = 'name', dir: FsSortDir = 'asc', showHidden = false, signal?: AbortSignal) => {
    const params = new URLSearchParams({path, sort, dir, show_hidden: String(showHidden)})
    return api<FsListResponse>(`/pc/fs/list?${params.toString()}`, 'GET', undefined, signal)
  },
  search: (root: string, q: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({root, q, limit: '100', max_depth: '6'})
    return api<FsSearchResponse>(`/pc/fs/search?${params.toString()}`, 'GET', undefined, signal)
  },
  mkdir: (parent: string, name: string) => api<FsEntry>('/pc/fs/mkdir', 'POST', {parent, name}),
  rename: (path: string, newName: string) => api<FsEntry>('/pc/fs/rename', 'POST', {path, new_name: newName}),
  move: (source: string, destinationDir: string, conflict: 'rename' | 'skip' | 'overwrite' = 'rename') =>
    api<{skipped: boolean; item: FsEntry}>('/pc/fs/move', 'POST', {source, destination_dir: destinationDir, conflict}),
  copy: (source: string, destinationDir: string, conflict: 'rename' | 'skip' | 'overwrite' = 'rename') =>
    api<{skipped: boolean; item: FsEntry}>('/pc/fs/copy', 'POST', {source, destination_dir: destinationDir, conflict}),
  recycle: (path: string) => {
    const params = new URLSearchParams({path})
    return api<{recycled: boolean; path: string}>(`/pc/fs/item?${params.toString()}`, 'DELETE')
  },
  sendToChat: (path: string, caption = '', threadId?: string) =>
    api<{id: string}>('/pc/fs/send-to-chat', 'POST', {path, caption, ...(threadId ? {thread_id: threadId} : {})}),
  previewMeta: (path: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({path})
    return api<FsTextPreview | FsMetaPreview>(`/pc/fs/preview?${params.toString()}`, 'GET', undefined, signal)
  },
  openOnPc: (path: string) => api<{opened: boolean; path: string}>('/pc/fs/open', 'POST', {path}),

  catalog: (q = '', refresh = false, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    if (q.trim()) params.set('q', q.trim())
    if (refresh) params.set('refresh', 'true')
    const qs = params.toString()
    return api<{items: CatalogApp[]}>(`/pc/apps/catalog${qs ? `?${qs}` : ''}`, 'GET', undefined, signal)
  },
  batchIcons: (body: {catalog_ids?: string[]; pinned_ids?: string[]; pids?: number[]}, signal?: AbortSignal) =>
    api<{icons: Record<string, string>}>('/pc/apps/icons/batch', 'POST', body, signal),
  pinnedApps: (signal?: AbortSignal) => api<PinnedApp[]>('/pc/apps/pinned', 'GET', undefined, signal),
  pinCatalogApp: (catalogId: string) => api<PinnedApp>('/pc/apps/pinned', 'POST', {catalog_id: catalogId}),
  pinCustomApp: (name: string, exePath: string, args = '') =>
    api<PinnedApp>('/pc/apps/pinned', 'POST', {name, exe_path: exePath, args}),
  unpinApp: (id: string) => api<void>(`/pc/apps/pinned/${id}`, 'DELETE'),
  launchApp: (ref: {catalog_id?: string; pinned_id?: string}) =>
    api<{launched: boolean; name: string; pid: number | null}>('/pc/apps/launch', 'POST', ref),
  runningWindows: (signal?: AbortSignal) => api<{windows: RunningWindow[]}>('/pc/apps/running', 'GET', undefined, signal),
  windowAction: (body: {hwnd?: number; pid?: number; action: WindowAction; confirm?: boolean}) =>
    api<{ok: boolean; action: string}>('/pc/apps/window', 'POST', body),

  systemStatus: (signal?: AbortSignal) => api<SystemStatus>('/pc/system/status', 'GET', undefined, signal),
  setVolume: (body: {level?: number; muted?: boolean; toggle_mute?: boolean}) =>
    api<ControlLevel>('/pc/system/volume', 'POST', body),
  mediaKey: (key: MediaKey) => api<{ok: boolean; key: string}>('/pc/system/media-key', 'POST', {key}),
  setBrightness: (level: number) =>
    api<{level: number | null; supported: boolean}>('/pc/system/brightness', 'POST', {level}),
  power: (action: PowerAction, confirm = false) =>
    api<{ok: boolean; action: string; delay_seconds?: number}>('/pc/system/power', 'POST', {action, confirm}),

  streamTicket: (path: string) => api<StreamTicket>('/pc/stream/ticket', 'POST', {path}),
  streamPlaylist: (path: string) => {
    const params = new URLSearchParams({path})
    return api<StreamPlaylist>(`/pc/stream/playlist?${params.toString()}`)
  },
}

export function uploadFileToPc(
  dir: string,
  file: File,
  onProgress?: (loaded: number, total: number) => void,
  conflict: 'rename' | 'overwrite' = 'rename',
): {promise: Promise<FsEntry & {sha256: string}>; abort: () => void} {
  const params = new URLSearchParams({dir, filename: file.name, conflict})
  const url = `${apiOrigin()}/api/pc/fs/upload?${params.toString()}`
  const xhr = new XMLHttpRequest()
  const promise = new Promise<FsEntry & {sha256: string}>((resolve, reject) => {
    xhr.open('PUT', url, true)
    xhr.withCredentials = true
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && onProgress) onProgress(event.loaded, event.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as FsEntry & {sha256: string})
        } catch {
          reject(new ApiError(xhr.status, 'Upload completed with an unexpected response'))
        }
        return
      }
      let detail = 'Upload failed'
      try {
        const parsed = JSON.parse(xhr.responseText)
        if (typeof parsed?.detail === 'string') detail = parsed.detail
      } catch {}
      reject(new ApiError(xhr.status, detail))
    }
    xhr.onerror = () => reject(new Error('Network error while uploading file'))
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'))
    xhr.send(file)
  })
  return {promise, abort: () => xhr.abort()}
}

type PcNativeHost = {
  saveToDownloads?: (reqId: string, fullUrl: string, filename: string, mime: string) => void
  savePostUrlToDownloads?: (reqId: string, fullUrl: string, jsonBody: string, filename: string, mime: string) => void
  shareFile?: (reqId: string, fullUrl: string, filename: string, mime: string) => void
  sharePostUrl?: (reqId: string, fullUrl: string, jsonBody: string, filename: string, mime: string) => void
  openFile?: (reqId: string, fullUrl: string, filename: string, mime: string) => void
  pickAndUploadToPc?: (reqId: string, targetDir: string) => void
  cancelPcUpload?: () => void
  readClipboardText?: () => string
}

type GalleryJob = {resolve: (status: 'saved' | 'already_saved') => void; reject: (err: Error) => void}

type PcNativeWindow = Window & {
  LocalTransferHost?: PcNativeHost
  __ltGalleryCallback?: (reqId: string, status: string, error: string) => void
  __ltGalleryPending?: Map<string, GalleryJob>
  __ltPcUploadProgress?: (reqId: string, filename: string, loaded: number, total: number) => void
  __ltPcUploadDone?: (reqId: string, count: number, error: string) => void
}

function getSharedPendingMap(): Map<string, GalleryJob> {
  const w = window as PcNativeWindow
  if (!w.__ltGalleryPending) w.__ltGalleryPending = new Map()
  if (!w.__ltGalleryCallback) {
    w.__ltGalleryCallback = (reqId, status, error) => {
      const job = w.__ltGalleryPending?.get(reqId)
      if (!job) return
      w.__ltGalleryPending!.delete(reqId)
      if (status === 'saved' || status === 'already_saved') job.resolve(status)
      else job.reject(new Error(error || 'Transfer failed'))
    }
  }
  return w.__ltGalleryPending
}

function invokeNativeTransfer(
  action: 'saveToDownloads' | 'shareFile' | 'openFile',
  url: string,
  filename: string,
  mime: string,
): Promise<boolean> {
  const w = window as PcNativeWindow
  const bridge = w.LocalTransferHost
  const fn = bridge?.[action]
  if (!isBundledAndroidApp() || typeof fn !== 'function') return Promise.resolve(false)
  const reqId = crypto.randomUUID()
  const pending = getSharedPendingMap()
  return new Promise<boolean>((resolve, reject) => {
    pending.set(reqId, {
      resolve: () => resolve(true),
      reject,
    })
    fn.call(bridge, reqId, url, filename, mime)
  })
}

export async function saveMultiPcItemsToPhone(entries: FsEntry[]): Promise<void> {
  if (entries.length === 1) {
    await savePcItemToPhone(entries[0])
    return
  }
  const url = `${apiOrigin()}/api/pc/fs/zip-multi`
  const jsonBody = JSON.stringify({paths: entries.map(e => e.path)})
  const filename = 'LocalConnect-Selection.zip'
  const w = window as PcNativeWindow
  if (isBundledAndroidApp() && typeof w.LocalTransferHost?.savePostUrlToDownloads === 'function') {
    const reqId = crypto.randomUUID()
    const pending = getSharedPendingMap()
    await new Promise<void>((resolve, reject) => {
      pending.set(reqId, {resolve: () => resolve(), reject})
      w.LocalTransferHost!.savePostUrlToDownloads!(reqId, url, jsonBody, filename, 'application/zip')
    })
    return
  }
  const res = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: jsonBody,
  })
  if (!res.ok) throw new Error('Could not create archive')
  const blobUrl = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = blobUrl
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000)
}

export async function shareMultiPcItemsToApp(entries: FsEntry[]): Promise<boolean> {
  if (entries.length === 1) {
    return sharePcItemToApp(entries[0])
  }
  const w = window as PcNativeWindow
  if (!isBundledAndroidApp() || typeof w.LocalTransferHost?.sharePostUrl !== 'function') {
    return false
  }
  const url = `${apiOrigin()}/api/pc/fs/zip-multi`
  const jsonBody = JSON.stringify({paths: entries.map(e => e.path)})
  const reqId = crypto.randomUUID()
  const pending = getSharedPendingMap()
  await new Promise<void>((resolve, reject) => {
    pending.set(reqId, {resolve: () => resolve(), reject})
    w.LocalTransferHost!.sharePostUrl!(reqId, url, jsonBody, 'LocalConnect-Selection.zip', 'application/zip')
  })
  return true
}

export async function savePcItemToPhone(entry: FsEntry): Promise<void> {
  const url = entry.is_dir ? pcZipUrl(entry.path) : pcDownloadUrl(entry.path)
  const filename = entry.is_dir ? `${entry.name}.zip` : entry.name
  const mime = entry.is_dir ? 'application/zip' : (entry.mime || 'application/octet-stream')
  const handled = await invokeNativeTransfer('saveToDownloads', url, filename, mime)
  if (handled) return
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

export async function sharePcItemToApp(entry: FsEntry): Promise<boolean> {
  const url = entry.is_dir ? pcZipUrl(entry.path) : pcDownloadUrl(entry.path)
  const filename = entry.is_dir ? `${entry.name}.zip` : entry.name
  const mime = entry.is_dir ? 'application/zip' : (entry.mime || 'application/octet-stream')
  return invokeNativeTransfer('shareFile', url, filename, mime)
}

/**
 * Temporarily downloads the actual file into Android's cache directory and opens it
 * with an installed phone app (ACTION_VIEW). Does NOT save to Downloads permanently.
 * Returns true if handled natively by Android, false on desktop/browser fallback.
 */
export async function openPcItemOnPhone(entry: FsEntry): Promise<boolean> {
  if (entry.is_dir) return false
  const url = pcDownloadUrl(entry.path, true)
  const mime = entry.mime || 'application/octet-stream'
  return invokeNativeTransfer('openFile', url, entry.name, mime)
}

export function canUseNativePcUpload(): boolean {
  const bridge = (window as PcNativeWindow).LocalTransferHost
  return isBundledAndroidApp() && typeof bridge?.pickAndUploadToPc === 'function'
}

export function pickAndUploadToPcNative(
  targetDir: string,
  onProgress?: (name: string, loaded: number, total: number) => void,
): {promise: Promise<number>; cancel: () => void} {
  const w = window as PcNativeWindow
  const bridge = w.LocalTransferHost
  const reqId = crypto.randomUUID()
  const promise = new Promise<number>((resolve, reject) => {
    const prevProg = w.__ltPcUploadProgress
    const prevDone = w.__ltPcUploadDone
    w.__ltPcUploadProgress = (id, name, loaded, total) => {
      if (id === reqId) onProgress?.(name, loaded, total)
      else prevProg?.(id, name, loaded, total)
    }
    w.__ltPcUploadDone = (id, count, error) => {
      if (id !== reqId) {
        prevDone?.(id, count, error)
        return
      }
      w.__ltPcUploadProgress = prevProg
      w.__ltPcUploadDone = prevDone
      if (error) reject(new Error(error))
      else resolve(count)
    }
    bridge?.pickAndUploadToPc?.(reqId, targetDir)
  })
  return {promise, cancel: () => bridge?.cancelPcUpload?.()}
}

export async function readSystemClipboardText(): Promise<string> {
  const bridge = (window as PcNativeWindow).LocalTransferHost
  if (isBundledAndroidApp() && typeof bridge?.readClipboardText === 'function') {
    return bridge.readClipboardText() || ''
  }
  if (navigator.clipboard?.readText) {
    return await navigator.clipboard.readText()
  }
  return ''
}

export function isPcPinLockedError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 423
}

export function isPcSessionEndedError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 410
}
