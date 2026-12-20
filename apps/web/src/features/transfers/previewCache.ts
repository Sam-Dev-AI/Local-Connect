import {useEffect, useState} from 'react'
import type {Attachment} from '../../shared/api'
import {cacheEntries, readFile, type MediaEntry} from '../../shared/storage'

const MAX_PREVIEW_URLS = 250
const previewUrlMap = new Map<string, {url: string; revoke: boolean}>()
const inflightPreview = new Map<string, Promise<string>>()
const decodedPreviewIds = new Set<string>()
const warmQueue: string[] = []
const warmedUrls = new Set<string>()
let warming = false

export function isPreviewDecoded(id: string): boolean {
  return decodedPreviewIds.has(id)
}

export function markPreviewDecoded(id: string) {
  decodedPreviewIds.add(id)
  if (decodedPreviewIds.size > 600) {
    const first = decodedPreviewIds.values().next().value
    if (first !== undefined) decodedPreviewIds.delete(first)
  }
}

function drainWarmQueue() {
  if (warming || !warmQueue.length) return
  warming = true
  let active = 0
  const maxConcurrent = 2
  const next = () => {
    while (active < maxConcurrent && warmQueue.length) {
      const url = warmQueue.shift()!
      if (warmedUrls.has(url)) continue
      warmedUrls.add(url)
      if (warmedUrls.size > 400) {
        const oldest = warmedUrls.values().next().value
        if (oldest !== undefined) warmedUrls.delete(oldest)
      }
      active++
      const img = new Image()
      img.decoding = 'async'
      const done = () => { active--; next() }
      img.onload = done
      img.onerror = done
      img.src = url
    }
    if (active === 0) warming = false
  }
  next()
}

export function warmPreviewUrls(urls: {id: string; url: string}[]) {
  for (const item of urls) {
    if (!item.url || decodedPreviewIds.has(item.id) || warmedUrls.has(item.url)) continue
    warmQueue.push(item.url)
  }
  drainWarmQueue()
}

export function peekPreviewUrl(id: string): string {
  const hit = previewUrlMap.get(id)
  if (!hit) return ''
  // Refresh LRU recency
  previewUrlMap.delete(id)
  previewUrlMap.set(id, hit)
  return hit.url
}

function storePreviewUrl(id: string, url: string, revoke: boolean) {
  const existing = previewUrlMap.get(id)
  if (existing && existing.url !== url && existing.revoke) {
    URL.revokeObjectURL(existing.url)
  }
  previewUrlMap.delete(id)
  previewUrlMap.set(id, {url, revoke})
  while (previewUrlMap.size > MAX_PREVIEW_URLS) {
    const oldestKey = previewUrlMap.keys().next().value
    if (oldestKey === undefined) break
    const oldest = previewUrlMap.get(oldestKey)
    previewUrlMap.delete(oldestKey)
    if (oldest?.revoke) URL.revokeObjectURL(oldest.url)
  }
}

export function loadLocalPreview(file: Attachment): Promise<string> {
  const hit = peekPreviewUrl(file.id)
  if (hit) return Promise.resolve(hit)
  const pending = inflightPreview.get(file.id)
  if (pending) return pending
  const work = readFile(file)
    .then(local => {
      if (!local) return ''
      const url = URL.createObjectURL(local)
      storePreviewUrl(file.id, url, true)
      return url
    })
    .catch(() => '')
    .finally(() => { inflightPreview.delete(file.id) })
  inflightPreview.set(file.id, work)
  return work
}

export function androidCachedPreviewUrl(fileId: string): string {
  return 'https://appassets.androidplatform.net/__preview/' + encodeURIComponent(fileId)
}

export function androidOutgoingThumbUrl(jobId: string): string {
  return 'https://appassets.androidplatform.net/__outgoing_thumb/' + encodeURIComponent(jobId)
}

export function computePhotoBox(
  dims: {w: number; h: number} | undefined,
  viewportWidth: number,
  viewportHeight: number,
): {width: number; height: number} {
  const maxBubbleWidth = viewportWidth <= 600 ? Math.min(262, Math.floor(viewportWidth * 0.85) - 10) : Math.min(300, Math.floor(viewportWidth * 0.8) - 10)
  const maxHeight = Math.min(360, Math.floor(viewportHeight * 0.6))
  if (!dims || dims.w <= 0 || dims.h <= 0) {
    const width = Math.min(240, maxBubbleWidth)
    return {width, height: Math.round(width * 0.75)}
  }
  const scale = Math.min(1, maxBubbleWidth / dims.w, maxHeight / dims.h)
  return {
    width: Math.max(120, Math.round(dims.w * scale)),
    height: Math.max(90, Math.round(dims.h * scale)),
  }
}

// Single shared media-cache index so MessageCard instances don't each run a 3.5s IDB timer.
const mediaIndex = new Map<string, MediaEntry>()
const listeners = new Set<() => void>()
let pollTimer: number | undefined
let indexLoaded = false
let refreshing = false

function notifyListeners() {
  for (const listener of listeners) listener()
}

export async function refreshMediaIndex() {
  if (refreshing) return
  refreshing = true
  try {
    const entries = await cacheEntries()
    let changed = !indexLoaded || entries.length !== mediaIndex.size
    if (!changed) {
      for (const entry of entries) {
        const prev = mediaIndex.get(entry.id)
        if (!prev || prev.pinned !== entry.pinned || prev.size !== entry.size) {
          changed = true
          break
        }
      }
    }
    if (changed) {
      mediaIndex.clear()
      for (const entry of entries) mediaIndex.set(entry.id, entry)
      indexLoaded = true
      notifyListeners()
    }
  } catch {
    // Ignore transient IDB failures
  } finally {
    refreshing = false
  }
}

function ensurePolling() {
  if (pollTimer !== undefined) return
  void refreshMediaIndex()
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') void refreshMediaIndex()
  }, 5000)
}

function stopPollingIfIdle() {
  if (listeners.size === 0 && pollTimer !== undefined) {
    window.clearInterval(pollTimer)
    pollTimer = undefined
  }
}

export function useMediaStatus(fileId: string | undefined): {cached: boolean; pinned: boolean} {
  const read = () => {
    if (!fileId) return {cached: false, pinned: false}
    const entry = mediaIndex.get(fileId)
    return {cached: !!entry, pinned: !!entry?.pinned}
  }
  const [status, setStatus] = useState(read)

  useEffect(() => {
    if (!fileId) return
    setStatus(read())
    const onUpdate = () => {
      const next = read()
      setStatus(prev => prev.cached === next.cached && prev.pinned === next.pinned ? prev : next)
    }
    listeners.add(onUpdate)
    ensurePolling()
    return () => {
      listeners.delete(onUpdate)
      stopPollingIfIdle()
    }
  }, [fileId])

  return status
}
