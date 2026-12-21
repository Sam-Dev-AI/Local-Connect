import type {CatalogApp, DrivesResponse, FsListResponse, PinnedApp, RunningWindow} from './pcApi'

const MAX_CACHED_FOLDERS = 24
const MAX_CACHED_ICONS = 260

type CacheState = {
  drives: DrivesResponse | null
  folders: Map<string, FsListResponse>
  catalog: CatalogApp[] | null
  pinned: PinnedApp[] | null
  windows: RunningWindow[] | null
  icons: Map<string, string>
  iconMisses: Set<string>
  controller: AbortController | null
}

const state: CacheState = {
  drives: null,
  folders: new Map(),
  catalog: null,
  pinned: null,
  windows: null,
  icons: new Map(),
  iconMisses: new Set(),
  controller: null,
}

export function startPcSessionScope(): AbortSignal {
  state.controller?.abort()
  state.controller = new AbortController()
  return state.controller.signal
}

export function abortPcSessionRequests() {
  state.controller?.abort()
  state.controller = null
}

export function clearPcSessionCache() {
  abortPcSessionRequests()
  state.drives = null
  state.folders.clear()
  state.catalog = null
  state.pinned = null
  state.windows = null
  state.icons.clear()
  state.iconMisses.clear()
}

export function getCachedDrives() {
  return state.drives
}

export function setCachedDrives(drives: DrivesResponse) {
  state.drives = drives
}

export function getCachedFolder(path: string, sort: string, dir: string, showHidden: boolean) {
  const key = `${path}|${sort}|${dir}|${showHidden ? '1' : '0'}`
  const hit = state.folders.get(key)
  if (!hit) return undefined
  // Refresh LRU order
  state.folders.delete(key)
  state.folders.set(key, hit)
  return hit
}

export function setCachedFolder(path: string, sort: string, dir: string, showHidden: boolean, data: FsListResponse) {
  const key = `${path}|${sort}|${dir}|${showHidden ? '1' : '0'}`
  state.folders.delete(key)
  state.folders.set(key, data)
  while (state.folders.size > MAX_CACHED_FOLDERS) {
    const oldest = state.folders.keys().next().value
    if (oldest === undefined) break
    state.folders.delete(oldest)
  }
}

export function getCachedCatalog() {
  return state.catalog
}

export function setCachedCatalog(items: CatalogApp[]) {
  state.catalog = items
}

export function getCachedPinned() {
  return state.pinned
}

export function setCachedPinned(items: PinnedApp[]) {
  state.pinned = items
}

export function getCachedWindows() {
  return state.windows
}

export function setCachedWindows(items: RunningWindow[]) {
  state.windows = items
}

export function getCachedIcon(key: string): string | undefined {
  return state.icons.get(key)
}

export function isIconMiss(key: string): boolean {
  return state.iconMisses.has(key)
}

export function mergeCachedIcons(entries: Record<string, string>, requestedKeys: string[]) {
  for (const [k, v] of Object.entries(entries)) {
    state.iconMisses.delete(k)
    state.icons.delete(k)
    state.icons.set(k, v)
  }
  for (const key of requestedKeys) {
    if (!entries[key] && !state.icons.has(key)) {
      state.iconMisses.add(key)
    }
  }
  while (state.icons.size > MAX_CACHED_ICONS) {
    const oldest = state.icons.keys().next().value
    if (oldest === undefined) break
    state.icons.delete(oldest)
  }
}
