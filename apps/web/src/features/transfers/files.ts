import {fileUrl, type Attachment, type TransferProgress} from '../../shared/api'
import {cacheEntries, isSkipped, readFile, removeCached, setPinned, storeFile} from '../../shared/storage'

const GIGABYTE = 1_000_000_000
let queue: Promise<unknown> = Promise.resolve()
type Options = {auto?: boolean; pinned?: boolean; source?: File; mobile: boolean; progress?: (value: TransferProgress) => void}

export function cacheFile(attachment: Attachment, options: Options): Promise<boolean> {
  const work = queue.catch(() => {}).then(async () => {
    if (options.auto && await isSkipped(attachment.id)) return false
    if (await readFile(attachment)) {
      if (options.pinned) await setPinned(attachment.id, true)
      return true
    }
    if (typeof navigator.storage?.getDirectory !== 'function') {
      if (options.auto) return false
      throw new Error('This browser cannot store offline files. Use Save as instead.')
    }
    const max = (options.mobile ? 2 : 5) * GIGABYTE
    const estimate = await navigator.storage.estimate().catch(() => ({} as StorageEstimate))
    const room = Math.max(0, estimate.quota === undefined ? max : estimate.quota - (estimate.usage ?? 0))
    const entries = await cacheEntries()
    let used = entries.reduce((sum, entry) => sum + entry.size, 0)
    let available = room
    const candidates = entries.filter(entry => !entry.pinned).sort((a, b) => a.accessed - b.accessed)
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
    await storeFile(attachment, stream.pipeThrough(progress), options.pinned ?? false)
    return true
  })
  queue = work
  return work
}

type FilePickerWindow = Window & {showSaveFilePicker?: (options: {suggestedName: string}) => Promise<FileSystemFileHandle>}

export async function saveAs(attachment: Attachment) {
  const picker = (window as FilePickerWindow).showSaveFilePicker
  if (picker) {
    const handle = await picker.call(window, {suggestedName: attachment.filename})
    const local = await readFile(attachment)
    const response = local ? undefined : await fetch(fileUrl(attachment.id), {cache: 'no-store'})
    const stream = local?.stream() ?? (response?.ok ? response.body : undefined)
    if (!stream) throw new Error('This attachment is not available to save')
    await stream.pipeTo(await handle.createWritable())
    return
  }
  const local = await readFile(attachment)
  const anchor = document.createElement('a')
  anchor.href = local ? URL.createObjectURL(local) : fileUrl(attachment.id)
  anchor.download = attachment.filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  if (local) setTimeout(() => URL.revokeObjectURL(anchor.href), 60_000)
}
