import {openDB} from 'idb'
import {messageOrder, type Attachment, type Message, type Session} from './api'

export type MediaEntry = {id: string; sha256: string; size: number; accessed: number; pinned: boolean}
export const archiveFolderName = 'Local Transfer Library'
let cachedMessages: Message[] = []
let messagesPreloaded = false
let dbPromise: ReturnType<typeof openDB> | null = null
export function peekMessages(): Message[] { return cachedMessages }
export function hasPreloadedMessages(): boolean { return messagesPreloaded }
const database = () => {
  if (!dbPromise) {
    dbPromise = openDB('local-transfer', 1, {
      upgrade(db) {
        db.createObjectStore('metadata')
        db.createObjectStore('messages', {keyPath: 'id'})
        db.createObjectStore('media', {keyPath: 'id'})
        db.createObjectStore('skipped')
      },
    }).catch(error => {
      dbPromise = null
      throw error
    })
  }
  return dbPromise
}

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
  const items = ((await (await database()).getAll('messages')) as Message[]).sort(messageOrder)
  cachedMessages = items
  messagesPreloaded = true
  return items
}
export function peekMessagesForThread(threadId: string, fallbackDefaultId: string): Message[] {
  return cachedMessages.filter(m => (m.thread_id || fallbackDefaultId) === threadId)
}
export async function readMessagesForThread(threadId: string, fallbackDefaultId: string) {
  const all = await readMessages()
  return all.filter(m => (m.thread_id || fallbackDefaultId) === threadId)
}
export async function updateMessages(items: Message[], removed: string[] = []) {
  const tx = (await database()).transaction('messages', 'readwrite')
  for (const item of items) await tx.store.put(item)
  for (const id of removed) await tx.store.delete(id)
  const all = ((await tx.store.getAll()) as Message[]).sort(messageOrder)
  if (all.length > 2000) {
    for (const {id} of all.slice(0, all.length - 2000)) await tx.store.delete(id)
  }
  await tx.done
  cachedMessages = all.length > 2000 ? all.slice(all.length - 2000) : all
  messagesPreloaded = true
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
  try {
    const storage = await navigator.storage.getDirectory()
    for (const folder of ['attachments', archiveFolderName]) {
      await storage.removeEntry(folder, {recursive: true}).catch(() => {})
    }
  } catch {}
  const db = await database()
  for (const name of ['metadata', 'messages', 'media', 'skipped']) await db.clear(name)
  cachedMessages = []
  messagesPreloaded = false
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
