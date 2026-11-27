import {openDB} from 'idb'
import {messageOrder, type Attachment, type Message, type Session} from './api'

export type MediaEntry = {id: string; sha256: string; size: number; accessed: number; pinned: boolean}
const database = () => openDB('local-transfer', 1, {
  upgrade(db) {
    db.createObjectStore('metadata')
    db.createObjectStore('messages', {keyPath: 'id'})
    db.createObjectStore('media', {keyPath: 'id'})
    db.createObjectStore('skipped')
  },
})

export async function readMeta<T>(key: string): Promise<T | undefined> {
  return (await database()).get('metadata', key)
}
export async function writeMeta(key: string, value: unknown) {
  return (await database()).put('metadata', value, key)
}
export async function savedSession() {
  const value = await readMeta<Session | null>('session')
  return value && Date.parse(value.expires_at) > Date.now() ? value : null
}
export async function readMessages() {
  return ((await (await database()).getAll('messages')) as Message[]).sort(messageOrder)
}
export async function updateMessages(items: Message[], removed: string[] = []) {
  const tx = (await database()).transaction('messages', 'readwrite')
  for (const item of items) await tx.store.put(item)
  for (const id of removed) await tx.store.delete(id)
  const all = await tx.store.getAll() as Message[]
  if (all.length > 2000) {
    for (const {id} of all.sort(messageOrder).slice(0, all.length - 2000)) await tx.store.delete(id)
  }
  await tx.done
}

async function mediaDir() {
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle('attachments', {create: true})
}
export async function cacheEntry(id: string): Promise<MediaEntry | undefined> {
  return (await database()).get('media', id)
}
export async function cacheEntries(): Promise<MediaEntry[]> {
  return (await database()).getAll('media')
}
export async function readFile(attachment: Attachment): Promise<File | undefined> {
  try {
    const entry = await cacheEntry(attachment.id)
    if (!entry || entry.sha256 !== attachment.sha256) return
    const handle = await (await mediaDir()).getFileHandle(attachment.id)
    const file = await handle.getFile()
    if (file.size !== attachment.size) return
    await (await database()).put('media', {...entry, accessed: Date.now()})
    return file
  } catch {
    return undefined
  }
}
export async function isSkipped(id: string) {
  return (await database()).get('skipped', id)
}
export async function removeCached(id: string, skip = false) {
  try {
    await (await mediaDir()).removeEntry(id)
  } catch (error) {
    if (!(error instanceof DOMException && ['NotFoundError', 'NotSupportedError'].includes(error.name))) {
      if (typeof navigator.storage?.getDirectory === 'function') throw error
    }
  }
  const db = await database()
  await db.delete('media', id)
  if (skip) await db.put('skipped', true, id)
}
export async function clearPrivateStorage() {
  try { await (await navigator.storage.getDirectory()).removeEntry('attachments', {recursive: true}) } catch {}
  const db = await database()
  for (const name of ['metadata', 'messages', 'media', 'skipped']) await db.clear(name)
}
export async function storeFile(attachment: Attachment, bytes: ReadableStream<Uint8Array>, pinned: boolean) {
  const directory = await mediaDir()
  const file = await directory.getFileHandle(attachment.id, {create: true})
  try {
    const sink = await file.createWritable()
    await bytes.pipeTo(sink)
    if ((await file.getFile()).size !== attachment.size) throw new Error('The download was incomplete')
    const db = await database()
    await db.put('media', {id: attachment.id, sha256: attachment.sha256, size: attachment.size, accessed: Date.now(), pinned})
    await db.delete('skipped', attachment.id)
  } catch (error) {
    await directory.removeEntry(attachment.id).catch(() => {})
    throw error
  }
}
export async function setPinned(id: string, pinned: boolean) {
  const db = await database()
  const entry = await db.get('media', id)
  if (entry) await db.put('media', {...entry, pinned})
}
