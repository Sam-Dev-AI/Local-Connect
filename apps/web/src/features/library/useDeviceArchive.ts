import {useEffect, useState} from 'react'
import {api, fileUrl} from '../../shared/api'
import {archiveFolderName, readMeta, writeMeta} from '../../shared/storage'
import {
  ensureDefaultLibraryFolders,
  hasFolderAccess,
  READ_WRITE_MODE,
  requestFolderAccess,
  type DirectoryHandleWithPermission,
} from '../../../../android'

const preferenceKey = 'library-archive-folder'

type Folder = DirectoryHandleWithPermission
type FolderPicker = (options: {mode: 'readwrite'; id: string; startIn: 'downloads'}) => Promise<Folder>
type Preference = {id: string; handle?: Folder}
type Entry = {
  id: string; time: string; sender: string; text: string
  attachment: {id: string; name: string; size: number; path: string} | null
}
type State = {status: 'waiting' | 'syncing' | 'ready' | 'permission' | 'error'; message?: string}

const defaultPreference: Preference = {id: 'private'}
const picker = () => (window as Window & {showDirectoryPicker?: FolderPicker}).showDirectoryPicker

async function openFile(root: FileSystemDirectoryHandle, path: string, create: boolean) {
  const parts = path.split('/')
  const name = parts.pop()!
  let folder = root
  for (const part of parts) folder = await folder.getDirectoryHandle(part, {create})
  return folder.getFileHandle(name, {create})
}

async function saveAttachment(root: FileSystemDirectoryHandle, attachment: NonNullable<Entry['attachment']>, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const existing = await openFile(root, attachment.path, false)
    if ((await existing.getFile()).size === attachment.size) return
  } catch (error) {
    if ((error as Error).name !== 'NotFoundError') throw error
  }
  const response = await fetch(fileUrl(attachment.id), {signal, cache: 'no-store'})
  if (response.status === 404) return
  if (!response.ok || !response.body) throw new Error('An attachment could not be archived. Local Transfer will retry.')
  const file = await openFile(root, attachment.path, true)
  await response.body.pipeTo(await file.createWritable(), {signal})
}

async function syncArchive(preference: Preference, signal: AbortSignal, setState: (state: State) => void) {
  const parent = preference.handle ?? await navigator.storage.getDirectory()
  if (!(await hasFolderAccess(preference.handle))) {
    setState({status: 'permission'})
    return
  }
  const cursorKey = 'library-archive-cursor:' + preference.id
  let after = await readMeta<number>(cursorKey)
  const {root, created} = await ensureDefaultLibraryFolders(parent, archiveFolderName)
  if (created) after = undefined
  const plan = await api<{cursor: number; days: string[]}>('/library/archive' + (after === undefined ? '' : '?after=' + after),
    'GET', undefined, signal)
  if (plan.days.length) setState({status: 'syncing'})
  for (const day of plan.days) {
    const items = await api<Entry[]>('/library/archive/' + day, 'GET', undefined, signal)
    for (const item of items) {
      if (item.attachment) await saveAttachment(root, item.attachment, signal)
    }
    const file = await openFile(root, 'Messages/' + day.slice(0, 4) + '/' + day.slice(5, 7) + '/' + day + '.json', true)
    signal.throwIfAborted()
    await new Blob([JSON.stringify(items, null, 2) + '\n']).stream().pipeTo(await file.createWritable(), {signal})
  }
  signal.throwIfAborted()
  if (after !== plan.cursor) await writeMeta(cursorKey, plan.cursor)
  setState({status: 'ready'})
}

export function useDeviceArchive(enabled: boolean, connected: boolean) {
  const [preference, setPreference] = useState<Preference>()
  const [state, setState] = useState<State>({status: 'waiting'})
  const [request, setRequest] = useState(0)

  useEffect(() => {
    if (!enabled) return
    let current = true
    void readMeta<Preference>(preferenceKey).then(saved => {
      if (current) setPreference(saved ?? defaultPreference)
    }).catch(() => {
      if (current) setState({status: 'error', message: 'Chrome storage is unavailable.'})
    })
    return () => {current = false}
  }, [enabled])

  useEffect(() => {
    if (!enabled || !preference || !connected) return
    const controller = new AbortController()
    const {signal} = controller
    let running = false

    async function sync() {
      if (signal.aborted || running || document.visibilityState === 'hidden' || !preference) return
      running = true
      const selected = preference
      try {
        const job = async () => {
          const saved = (await readMeta<Preference>(preferenceKey)) ?? defaultPreference
          signal.throwIfAborted()
          if (saved.id !== selected.id) {
            setPreference(saved)
            return
          }
          await syncArchive(selected, signal, value => {if (!signal.aborted) setState(value)})
        }
        if (navigator.locks) await navigator.locks.request('local-transfer-library-archive', {signal}, job)
        else await job()
      } catch (error) {
        if (signal.aborted) return
        if ((error as Error).name === 'NotAllowedError') setState({status: 'permission'})
        else setState({status: 'error', message: (error as Error).name === 'QuotaExceededError' ?
          'Chrome storage is full. Choose a phone folder with more space.' : 'The archive could not sync. Local Transfer will retry.'})
      } finally {running = false}
    }

    void sync()
    document.addEventListener('visibilitychange', sync)
    const timer = window.setInterval(sync, 15000)
    return () => {
      controller.abort()
      document.removeEventListener('visibilitychange', sync)
      window.clearInterval(timer)
    }
  }, [enabled, connected, preference, request])

  async function savePreference(next: Preference) {
    await writeMeta(preferenceKey, next)
    setState({status: 'waiting'})
    setPreference(next)
  }

  async function choose() {
    const open = picker()
    if (!open) return
    try {
      const handle = await open.call(window, {mode: READ_WRITE_MODE.mode, id: 'local-transfer-library', startIn: 'downloads'})
      await ensureDefaultLibraryFolders(handle, archiveFolderName)
      await savePreference({id: crypto.randomUUID(), handle})
    } catch (error) {
      if ((error as Error).name !== 'AbortError') setState({status: 'error', message: 'Chrome could not open that folder. Try another folder.'})
    }
  }

  async function allow() {
    try {
      if (await requestFolderAccess(preference?.handle)) setRequest(value => value + 1)
      else setState({status: 'permission'})
    } catch { setState({status: 'permission'}) }
  }

  return {
    state: connected ? state : {status: 'waiting'} as State,
    folder: preference?.handle?.name,
    canChoose: typeof picker() === 'function',
    canAllow: typeof preference?.handle?.requestPermission === 'function',
    choose,
    allow,
    useDefault: () => savePreference(defaultPreference).catch(() => setState({status: 'error', message: 'Chrome could not save that setting.'})),
  }
}
