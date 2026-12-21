import {fileUrl, type Attachment, type TransferProgress} from '../../shared/api'
import {cacheEntries, isSkipped, readFile, readMeta, removeCached, setPinned, storeFile, writeMeta} from '../../shared/storage'

const GIGABYTE = 1_000_000_000
let queue: Promise<unknown> = Promise.resolve()
type Options = {auto?: boolean; pinned?: boolean; source?: File; mobile: boolean; progress?: (value: TransferProgress) => void}

export function cacheFile(attachment: Attachment, options: Options): Promise<boolean> {
  const work = queue.catch(() => {}).then(async () => {
    if (options.auto && await isSkipped(attachment.id)) return false
    const permanent = options.mobile || options.pinned
    if (await readFile(attachment)) {
      if (permanent) await setPinned(attachment.id, true)
      return true
    }
    if (typeof navigator.storage?.getDirectory !== 'function') {
      if (options.auto) return false
      throw new Error('This browser cannot store offline files. Use Save as instead.')
    }
    const max = (options.mobile ? 20 : 5) * GIGABYTE
    const estimate = await navigator.storage.estimate().catch(() => ({} as StorageEstimate))
    const room = Math.max(0, estimate.quota === undefined ? max : estimate.quota - (estimate.usage ?? 0))
    const entries = await cacheEntries()
    let used = entries.reduce((sum, entry) => sum + entry.size, 0)
    let available = room
    const candidates = options.mobile ? [] : entries.filter(entry => !entry.pinned).sort((a, b) => a.accessed - b.accessed)
    const fits = () => used + attachment.size <= max && attachment.size <= available
    if (attachment.size > max || !fits() && options.auto) return false
    for (const entry of candidates) {
      if (fits()) break
      await removeCached(entry.id, true)
      used -= entry.size
      available += entry.size
    }
    if (!fits()) throw new Error('There is not enough app storage. Save the file to a folder instead.')
    const response = options.source ? undefined : await fetch(fileUrl(attachment.id), {cache: 'no-store'})
    if (response && (!response.ok || !response.body)) throw new Error('This attachment could not be downloaded')
    const stream = options.source?.stream() ?? response!.body!
    const start = performance.now()
    let loaded = 0
    const progress = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        loaded += chunk.length
        options.progress?.({loaded, total: attachment.size, speed: loaded / Math.max((performance.now() - start) / 1000, .1)})
        controller.enqueue(chunk)
      },
    })
    await storeFile(attachment, stream.pipeThrough(progress), Boolean(permanent))
    return true
  })
  queue = work
  return work
}

type FilePickerWindow = Window & {
  showSaveFilePicker?: (options: {suggestedName: string}) => Promise<FileSystemFileHandle>
  showDirectoryPicker?: (options: {mode: 'readwrite'}) => Promise<FileSystemDirectoryHandle>
}

export function browserDocumentType(file: Attachment): 'pdf' | 'word' | undefined {
  const name = file.filename.toLowerCase()
  if (name.endsWith('.pdf') || file.mime === 'application/pdf') return 'pdf'
  if (/\.docx?$/.test(name) || file.mime === 'application/msword' ||
    file.mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'word'
}

export function openBrowserDocument(file: Attachment, connected: boolean) {
  if ((window as GalleryWindow).LocalTransferHost?.openFile) return false
  const type = browserDocumentType(file)
  if (!type || !connected) return false
  const link = document.createElement('a')
  link.href = fileUrl(file.id, 'inline')
  link.rel = 'noopener noreferrer'
  if (type === 'pdf') link.target = '_blank'
  document.body.append(link)
  link.click()
  link.remove()
  return true
}

export async function downloadDefault(attachment: Attachment, connected: boolean) {
  const bridge = (window as GalleryWindow).LocalTransferHost
  if (bridge?.saveToDownloads) {
    const local = await readFile(attachment)
    if (!connected && !local) throw new Error('Reconnect to download this file.')
    const reqId = crypto.randomUUID()
    const promise = new Promise<'saved' | 'already_saved'>((resolve, reject) => {
      pendingGallery.set(reqId, {resolve, reject})
    })
    if (!connected && local && bridge.saveToDownloadsBase64) {
      const b64 = await fileToBase64(local)
      bridge.saveToDownloadsBase64(reqId, b64, attachment.filename, attachment.mime)
    } else {
      bridge.saveToDownloads(reqId, fileUrl(attachment.id), attachment.filename, attachment.mime)
    }
    await promise
    return
  }
  const local = connected ? undefined : await readFile(attachment)
  if (!connected && !local) throw new Error('Reconnect to download this file.')
  const objectUrl = local && URL.createObjectURL(local)
  const anchor = document.createElement('a')
  anchor.href = objectUrl || fileUrl(attachment.id)
  anchor.download = attachment.filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000)
}

type AndroidHostBridge = {
  saveToGallery?: (reqId: string, url: string, filename: string, mime: string, sha256: string) => void
  saveToGalleryBase64?: (reqId: string, base64Data: string, filename: string, mime: string, sha256: string) => void
  saveToDownloads?: (reqId: string, url: string, filename: string, mime: string) => void
  saveToDownloadsBase64?: (reqId: string, base64Data: string, filename: string, mime: string) => void
  openFile?: (reqId: string, url: string, filename: string, mime: string) => void
  openFileBase64?: (reqId: string, base64Data: string, filename: string, mime: string) => void
  shareFile?: (reqId: string, url: string, filename: string, mime: string) => void
  shareFileBase64?: (reqId: string, base64Data: string, filename: string, mime: string) => void
  shareText?: (text: string) => void
}

type GalleryJob = {resolve: (status: 'saved' | 'already_saved') => void; reject: (err: Error) => void}

type GalleryWindow = Window & {
  LocalTransferHost?: AndroidHostBridge
  __ltGalleryCallback?: (reqId: string, status: string, error: string) => void
  __ltGalleryPending?: Map<string, GalleryJob>
}

export function getSharedGalleryPending(): Map<string, GalleryJob> {
  const w = window as GalleryWindow
  if (!w.__ltGalleryPending) w.__ltGalleryPending = new Map()
  if (!w.__ltGalleryCallback) {
    w.__ltGalleryCallback = (reqId, status, error) => {
      const pending = w.__ltGalleryPending
      const job = pending?.get(reqId)
      if (!job) return
      pending!.delete(reqId)
      if (status === 'saved' || status === 'already_saved') job.resolve(status)
      else job.reject(new Error(error || 'Transfer failed.'))
    }
  }
  return w.__ltGalleryPending
}

const pendingGallery = typeof window !== 'undefined' ? getSharedGalleryPending() : new Map<string, GalleryJob>()

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  const chunk = 0x2000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export async function saveToGallery(attachment: Attachment, connected: boolean): Promise<'saved' | 'already_saved'> {
  const bridge = (window as GalleryWindow).LocalTransferHost
  if (bridge?.saveToGallery) {
    const local = await readFile(attachment)
    if (!connected && !local) throw new Error('Reconnect to save this file to gallery.')
    const reqId = crypto.randomUUID()
    const promise = new Promise<'saved' | 'already_saved'>((resolve, reject) => {
      pendingGallery.set(reqId, {resolve, reject})
    })
    if (local && bridge.saveToGalleryBase64) {
      const b64 = await fileToBase64(local)
      bridge.saveToGalleryBase64(reqId, b64, attachment.filename, attachment.mime, attachment.sha256)
    } else {
      bridge.saveToGallery(reqId, fileUrl(attachment.id), attachment.filename, attachment.mime, attachment.sha256)
    }
    return promise
  }
  const key = 'gallery:' + attachment.sha256
  if (await readMeta<boolean>(key)) return 'already_saved'
  await downloadDefault(attachment, connected)
  await writeMeta(key, true)
  return 'saved'
}

async function pickDestination(filename: string) {
  const browser = window as FilePickerWindow
  if (browser.showSaveFilePicker) return browser.showSaveFilePicker({suggestedName: filename})
  if (!browser.showDirectoryPicker) throw new Error('Use Download to save to this browser’s default folder.')
  const folder = await browser.showDirectoryPicker({mode: 'readwrite'})
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const extension = dot > 0 ? filename.slice(dot) : ''
  for (let i = 0; ; i++) {
    const name = i ? stem + ' (' + i + ')' + extension : filename
    try {
      await folder.getFileHandle(name)
    } catch (error) {
      if ((error as Error).name === 'NotFoundError') return folder.getFileHandle(name, {create: true})
      if ((error as Error).name !== 'TypeMismatchError') throw error
    }
  }
}

async function uniqueDestination(folder: FileSystemDirectoryHandle, filename: string) {
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const suffix = dot > 0 ? filename.slice(dot) : ''
  for (let index = 1; ; index++) {
    const name = index === 1 ? filename : stem + ' (' + index + ')' + suffix
    try { await folder.getFileHandle(name) }
    catch (error) {
      if ((error as Error).name === 'TypeMismatchError') continue
      if ((error as Error).name !== 'NotFoundError') throw error
      return folder.getFileHandle(name, {create: true})
    }
  }
}

export async function saveAs(attachment: Attachment, connected: boolean, folder?: FileSystemDirectoryHandle) {
  const bridge = (window as GalleryWindow).LocalTransferHost
  if (bridge?.saveToDownloads) {
    await downloadDefault(attachment, connected)
    return
  }
  const handle = folder ? await uniqueDestination(folder, attachment.filename) : await pickDestination(attachment.filename)
  const local = await readFile(attachment)
  const response = !local && connected ? await fetch(fileUrl(attachment.id), {cache: 'no-store'}) : undefined
  const stream = local?.stream() ?? (response?.ok ? response.body : undefined)
  if (!stream) throw new Error('This attachment is not available to save.')
  await stream.pipeTo(await handle.createWritable())
}

export function canNativeOpenFile(): boolean {
  return Boolean((window as GalleryWindow).LocalTransferHost?.openFile)
}

export function canShare(): boolean {
  return Boolean((window as GalleryWindow).LocalTransferHost?.shareFile || typeof navigator.share === 'function')
}

async function runNativeFileAction(action: 'open' | 'share', attachment: Attachment, connected: boolean) {
  const bridge = (window as GalleryWindow).LocalTransferHost
  const local = await readFile(attachment)
  if (!connected && !local) throw new Error('Reconnect to access this file.')
  const reqId = crypto.randomUUID()
  const promise = new Promise<'saved' | 'already_saved'>((resolve, reject) => {
    pendingGallery.set(reqId, {resolve, reject})
  })
  const b64Method = action === 'open' ? bridge?.openFileBase64 : bridge?.shareFileBase64
  const urlMethod = action === 'open' ? bridge?.openFile : bridge?.shareFile
  if (!connected && local && b64Method) {
    const b64 = await fileToBase64(local)
    b64Method.call(bridge, reqId, b64, attachment.filename, attachment.mime)
  } else if (urlMethod) {
    urlMethod.call(bridge, reqId, fileUrl(attachment.id), attachment.filename, attachment.mime)
  } else {
    pendingGallery.delete(reqId)
    throw new Error('Action not supported on this device.')
  }
  await promise
}

export async function openNativeFile(attachment: Attachment, connected: boolean) {
  await runNativeFileAction('open', attachment, connected)
}

export async function shareAttachment(attachment: Attachment, connected: boolean) {
  const bridge = (window as GalleryWindow).LocalTransferHost
  if (bridge?.shareFile) {
    await runNativeFileAction('share', attachment, connected)
    return
  }
  if (typeof navigator.share !== 'function') throw new Error('Sharing is not supported in this browser.')
  const local = await readFile(attachment)
  const file = local ?? await (async () => {
    if (!connected) throw new Error('Reconnect to share this file.')
    const res = await fetch(fileUrl(attachment.id), {cache: 'no-store'})
    if (!res.ok) throw new Error('Could not load file to share.')
    return new File([await res.blob()], attachment.filename, {type: attachment.mime || 'application/octet-stream'})
  })()
  await navigator.share({files: [file], title: attachment.filename})
}

export async function shareTextMessage(text: string) {
  const bridge = (window as GalleryWindow).LocalTransferHost
  if (bridge?.shareText) {
    bridge.shareText(text)
    return
  }
  if (typeof navigator.share !== 'function') throw new Error('Sharing is not supported in this browser.')
  await navigator.share({text})
}

export function openActionMenu(popup: HTMLElement, button: HTMLButtonElement, alignRight: boolean, focus: boolean,
                               point?: {x: number; y: number}) {
  const anchor = button.getBoundingClientRect()
  popup.showPopover()
  const {offsetWidth: width, offsetHeight: height} = popup
  const maxLeft = window.innerWidth - width - 8
  const left = Math.max(8, Math.min(point?.x ?? (alignRight ? anchor.right - width : anchor.left), maxLeft))
  const below = (point?.y ?? anchor.bottom) + 4
  const top = below + height <= window.innerHeight - 8 ? Math.max(8, below) : Math.max(8, (point?.y ?? anchor.top) - height - 4)
  popup.style.left = left + 'px'
  popup.style.top = top + 'px'
  if (focus) popup.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}
