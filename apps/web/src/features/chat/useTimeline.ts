import {useCallback, useEffect, useRef, useState} from 'react'
import {api, ApiError, fileUrl, messageOrder, TEMP_THREAD_ID, type Delta, type History, type Message, type Session, type Thread} from '../../shared/api'
import {hasPreloadedMessages, peekMessagesForThread, readMessages, readMessagesForThread, readMeta, removeCached, updateMessages, writeMeta} from '../../shared/storage'
import {activeRoute, apiOrigin, isBundledAndroidApp, nativeBridge, probeWithTimeout, routeRttMs, saveHostOrigin, wsOrigin, type RouteKind} from '../../../../android'
import {cacheFile} from '../transfers/files'
import {androidCachedPreviewUrl, clearFailedWarms, warmPreviewUrls} from '../transfers/previewCache'

const BUCKET_SIZE = 80
const ANDROID_BUNDLED = isBundledAndroidApp()

const DEFAULT_TEMP_THREAD: Thread = {
  id: TEMP_THREAD_ID,
  name: 'Temp',
  is_default: true,
  sort_order: 0,
  created_at: new Date(0).toISOString(),
  updated_at: new Date(0).toISOString(),
  message_count: 0,
  last_message_at: null,
  last_preview: null,
}

function sameMessages(a: Message[], b: Message[]) {
  return a.length === b.length && a.every((m, i) =>
    m.id === b[i].id && m.body === b[i].body && m.delivered_at === b[i].delivered_at &&
    m.deleted_at === b[i].deleted_at && m.attachment?.has_preview === b[i].attachment?.has_preview &&
    m.attachment?.width === b[i].attachment?.width && m.attachment?.height === b[i].attachment?.height &&
    (m.thread_id || TEMP_THREAD_ID) === (b[i].thread_id || TEMP_THREAD_ID))
}

function merge(items: Message[], additions: Message[], removed = new Set<string>()) {
  const index = new Map(items.filter(item => !removed.has(item.id)).map(item => [item.id, item]))
  for (const item of additions) index.set(item.id, item)
  return [...index.values()].sort(messageOrder)
}

function warmBucketPhotos(items: Message[]) {
  const urls: {id: string; url: string}[] = []
  for (let i = items.length - 1; i >= 0; i--) {
    const att = items[i]?.attachment
    if (!att || att.kind !== 'photo' || !att.has_preview) continue
    urls.push({id: att.id, url: ANDROID_BUNDLED ? androidCachedPreviewUrl(att.id) : fileUrl(att.id, 'preview')})
  }
  if (urls.length) warmPreviewUrls(urls)
}

function threadOf(message: Message): string {
  return message.thread_id || TEMP_THREAD_ID
}

export function useTimeline(session: Session, mobile: boolean, onUnauthorized: () => void) {
  const [activeThreadId, setActiveThreadIdState] = useState<string>(TEMP_THREAD_ID)
  const activeThreadRef = useRef<string>(TEMP_THREAD_ID)
  const [threads, setThreads] = useState<Thread[]>([DEFAULT_TEMP_THREAD])
  const [messages, setMessages] = useState<Message[]>(() => peekMessagesForThread(TEMP_THREAD_ID, TEMP_THREAD_ID))
  const [cacheReady, setCacheReady] = useState(() => hasPreloadedMessages())
  const [before, setBefore] = useState<string | null>(null)
  const beforeRef = useRef<string | null>(null)
  const updateBefore = useCallback((value: string | null) => {
    beforeRef.current = value
    setBefore(value)
  }, [])
  const [connected, setConnected] = useState(false)
  const [route, setRoute] = useState<RouteKind>(() => activeRoute())
  const [rttMs, setRttMs] = useState<number | null>(() => routeRttMs())
  const [loading, setLoading] = useState(true)
  const [historyError, setHistoryError] = useState('')
  const [olderLoading, setOlderLoading] = useState(false)
  const [hasNewer, setHasNewer] = useState(false)
  const [revision, setRevision] = useState(0)
  const [fileRevision, setFileRevision] = useState(0)
  const cursor = useRef<number | undefined>(undefined)
  const browsing = useRef(false)
  const cacheEpoch = useRef(0)
  const historyEpoch = useRef(0)
  const seen = useRef(new Set<string>())
  const refreshRef = useRef(() => {})

  // Keep one full older bucket preloaded in memory for zero-lag fast upward scrolling!
  const prefetchedBucket = useRef<{threadId: string; forCursor: string; page: History} | null>(null)
  const prefetchingCursor = useRef<string | null>(null)

  const autoCache = useCallback((items: Message[]) => {
    if (!mobile || !navigator.onLine || document.visibilityState !== 'visible') return
    const connection = (navigator as Navigator & {connection?: {type?: string; saveData?: boolean}}).connection
    if (connection?.type === 'cellular' || connection?.saveData) return
    const epoch = cacheEpoch.current
    void (async () => {
      for (const item of items) {
        if (epoch !== cacheEpoch.current || document.visibilityState !== 'visible') break
        const file = item.attachment
        if (!file || seen.current.has(file.id) || item.deleted_at) continue
        seen.current.add(file.id)
        await cacheFile(file, {mobile, auto: true}).catch(() => false)
      }
    })()
  }, [mobile])

  const loadThreads = useCallback(async () => {
    try {
      const list = await api<Thread[]>('/threads')
      if (Array.isArray(list) && list.length) {
        setThreads(list)
        void writeMeta('threads:' + session.id, list).catch(() => {})
        if (!list.some(t => t.id === activeThreadRef.current)) {
          activeThreadRef.current = TEMP_THREAD_ID
          setActiveThreadIdState(TEMP_THREAD_ID)
        }
      }
    } catch {
      // Keep cached threads when offline
    }
  }, [session.id])

  const schedulePrefetch = useCallback((threadId: string, nextCursor: string | null, epoch: number) => {
    if (!nextCursor || prefetchingCursor.current === threadId + '|' + nextCursor) return
    if (prefetchedBucket.current?.threadId === threadId && prefetchedBucket.current.forCursor === nextCursor) return
    const key = threadId + '|' + nextCursor
    prefetchingCursor.current = key
    void api<History>(`/messages?thread_id=${encodeURIComponent(threadId)}&limit=${BUCKET_SIZE}&before=${encodeURIComponent(nextCursor)}`)
      .then(page => {
        if (epoch !== historyEpoch.current || activeThreadRef.current !== threadId) return
        prefetchedBucket.current = {threadId, forCursor: nextCursor, page}
        warmBucketPhotos(page.items)
        void updateMessages(page.items).catch(() => {})
      })
      .catch(() => {})
      .finally(() => {
        if (prefetchingCursor.current === key) prefetchingCursor.current = null
      })
  }, [])

  const reload = useCallback(async (targetThread?: string) => {
    const threadId = targetThread ?? activeThreadRef.current
    const page = await api<History>(`/messages?thread_id=${encodeURIComponent(threadId)}&limit=${BUCKET_SIZE}`)
    if (activeThreadRef.current !== threadId) return
    const epoch = ++historyEpoch.current
    prefetchedBucket.current = null
    prefetchingCursor.current = null
    browsing.current = false
    setHasNewer(false)
    updateBefore(page.before)
    setMessages(prev => sameMessages(prev, page.items) ? prev : page.items)
    await updateMessages(page.items).catch(() => {})
    warmBucketPhotos(page.items)
    autoCache(page.items.slice().reverse())
    if (page.before) schedulePrefetch(threadId, page.before, epoch)
  }, [autoCache, schedulePrefetch, updateBefore])

  const setActiveThread = useCallback((threadId: string) => {
    if (threadId === activeThreadRef.current) return
    activeThreadRef.current = threadId
    historyEpoch.current++
    prefetchedBucket.current = null
    prefetchingCursor.current = null
    browsing.current = false
    setHasNewer(false)
    updateBefore(null)
    setActiveThreadIdState(threadId)
    const cached = peekMessagesForThread(threadId, TEMP_THREAD_ID)
    setMessages(cached)
    void readMessagesForThread(threadId, TEMP_THREAD_ID).then(items => {
      if (activeThreadRef.current === threadId) {
        setMessages(prev => sameMessages(prev, items) ? prev : items)
        warmBucketPhotos(items)
      }
    }).catch(() => {})
    void reload(threadId).catch(() => {})
  }, [reload, updateBefore])

  const createThread = useCallback(async (name: string): Promise<Thread> => {
    const created = await api<Thread>('/threads', 'POST', {name: name.trim()})
    setThreads(prev => {
      const next = prev.some(t => t.id === created.id) ? prev.map(t => t.id === created.id ? created : t) : [...prev, created]
      void writeMeta('threads:' + session.id, next).catch(() => {})
      return next
    })
    setActiveThread(created.id)
    void loadThreads()
    return created
  }, [loadThreads, session.id, setActiveThread])

  const renameThread = useCallback(async (threadId: string, name: string): Promise<Thread> => {
    const updated = await api<Thread>('/threads/' + encodeURIComponent(threadId), 'PATCH', {name: name.trim()})
    setThreads(prev => {
      const next = prev.map(t => t.id === threadId ? updated : t)
      void writeMeta('threads:' + session.id, next).catch(() => {})
      return next
    })
    void loadThreads()
    return updated
  }, [loadThreads, session.id])

  const deleteThread = useCallback(async (threadId: string): Promise<void> => {
    await api('/threads/' + encodeURIComponent(threadId), 'DELETE')
    setThreads(prev => {
      const next = prev.filter(t => t.id !== threadId)
      void writeMeta('threads:' + session.id, next).catch(() => {})
      return next
    })
    if (activeThreadRef.current === threadId) {
      setActiveThread(TEMP_THREAD_ID)
    }
    void loadThreads()
  }, [loadThreads, session.id, setActiveThread])

  useEffect(() => {
    void readMeta<Thread[]>('threads:' + session.id).then(saved => {
      if (Array.isArray(saved) && saved.length) setThreads(saved)
    }).catch(() => {})
  }, [session.id])

  useEffect(() => {
    let alive = true
    let active = false
    let initial = true
    let isOnline = false
    let socket: WebSocket | undefined
    let socketOrigin = ''
    let retryTimer: number | undefined
    let fallbackTimer: number | undefined
    let wsBackoff = 1000
    let syncBackoff = 1000
    let reconnectAfter = 0
    let nextSyncAt = 0
    let lastAlive = 0
    let refreshAgain = false
    const native = nativeBridge()
    cacheEpoch.current++
    const epoch = cacheEpoch.current
    cursor.current = undefined
    browsing.current = false
    seen.current.clear()
    setLoading(true)
    setHistoryError('')
    setConnected(false)

    async function refresh() {
      if (!alive) return
      if (active) { refreshAgain = true; return }
      active = true
      try {
        if (initial) {
          const baseline = await probeWithTimeout(signal => api<Delta>('/sync', 'GET', undefined, signal, 1500), 1500)
          cursor.current = (await readMeta<number>('sync:' + session.id).catch(() => undefined)) ?? baseline.cursor
          if (cursor.current > baseline.cursor) cursor.current = baseline.cursor
          if (!alive) return
          await Promise.all([loadThreads(), reload()])
          initial = false
        }
        let more: boolean
        let sawAnyChange = false
        do {
          const delta: Delta = await probeWithTimeout(
            signal => api<Delta>('/sync?after=' + cursor.current, 'GET', undefined, signal, 2500),
            2500,
          )
          if (!alive) return
          const changes = new Map(delta.events.map(change => [change.id, change.message]))
          const valid = [...changes.values()].filter((message): message is Message => !!message && !message.deleted_at)
          const removed = [...changes].filter(([, message]) => !message || message.deleted_at).map(([id]) => id)
          for (const message of changes.values()) {
            if (message?.deleted_at && message.attachment) {
              seen.current.delete(message.attachment.id)
              await removeCached(message.attachment.id).catch(() => {})
            }
          }
          if (valid.length || removed.length) {
            sawAnyChange = true
            setRevision(value => value + 1)
            if ([...changes.values()].some(message => message?.attachment)) setFileRevision(value => value + 1)
            const activeId = activeThreadRef.current
            const forActive = valid.filter(message => threadOf(message) === activeId)
            if (forActive.length || removed.length) {
              setMessages(items => merge(items, forActive.filter(message => {
                const index = items.findIndex(item => item.id === message.id)
                if (index >= 0) return true
                if (browsing.current) return !!items.length && messageOrder(message, items[0]) >= 0 && messageOrder(message, items[items.length - 1]) <= 0
                return !beforeRef.current || !items.length || messageOrder(message, items[0]) >= 0
              }), new Set(removed)))
            }
            await updateMessages(valid, removed).catch(() => {})
            if (!browsing.current && forActive.length) {
              warmBucketPhotos(forActive)
              autoCache(forActive.slice().reverse())
            }
          }
          cursor.current = delta.cursor
          await writeMeta('sync:' + session.id, delta.cursor).catch(() => {})
          more = delta.more
        } while (more && alive)
        if (sawAnyChange) void loadThreads()
        if (alive) {
          isOnline = true
          lastAlive = Date.now()
          syncBackoff = 1000
          nextSyncAt = 0
          clearFailedWarms()
          setConnected(true)
          if (socket?.readyState === WebSocket.OPEN) wsBackoff = 1000
          setHistoryError('')
        }
      } catch (error) {
        if (!alive) return
        isOnline = false
        setConnected(false)
        if (socket && socket.readyState === WebSocket.OPEN) socket.close()
        syncBackoff = Math.min(8000, syncBackoff * 2)
        const syncJitter = Math.round(syncBackoff * (0.8 + Math.random() * 0.4))
        nextSyncAt = Date.now() + syncJitter
        if (!(error instanceof ApiError)) native?.discoverHost?.(wsOrigin().replace(/^wss:/, 'https:'))
        if (error instanceof ApiError && error.status === 401) onUnauthorized()
        else if (initial) {
          const last = await readMessagesForThread(activeThreadRef.current, TEMP_THREAD_ID).catch(() => [])
          if (alive) {
            setCacheReady(true)
            setMessages(prev => sameMessages(prev, last) ? prev : last)
            if (!last.length) setHistoryError('Waiting for the laptop to reconnect.')
          }
        }
      } finally {
        active = false
        if (alive) setLoading(false)
        if (refreshAgain) { refreshAgain = false; void refresh() }
      }
    }

    function connect() {
      if (!alive || document.visibilityState === 'hidden') return
      const targetWs = wsOrigin()
      if (socket && socketOrigin && socketOrigin !== targetWs) {
        try { socket.close() } catch {}
        socket = undefined
      }
      if (!socket || socket.readyState > WebSocket.OPEN) {
        socketOrigin = targetWs
        socket = new WebSocket(targetWs + '/api/events')
        socket.onopen = () => {
          const bearer = native?.bearerToken?.() ?? ''
          if (bearer) {
            try { socket?.send(JSON.stringify({auth: bearer})) } catch {}
          }
          wsBackoff = 1000
          lastAlive = Date.now()
        }
        socket.onmessage = () => { lastAlive = Date.now(); void refresh(); void loadThreads() }
        socket.onerror = () => {
          socket?.close()
        }
        socket.onclose = () => {
          if (!alive) return
          void refresh()
          const wsJitter = Math.round(wsBackoff * (0.8 + Math.random() * 0.4))
          reconnectAfter = Date.now() + wsJitter
          window.clearTimeout(retryTimer)
          retryTimer = window.setTimeout(connect, wsJitter)
          wsBackoff = Math.min(15000, wsBackoff * 2)
        }
      }
      void refresh()
    }
    refreshRef.current = () => { nextSyncAt = 0; connect() }
    const offline = () => {
      isOnline = false
      setConnected(false)
      socket?.close()
      native?.raceRoute?.()
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        nextSyncAt = 0
        connect()
      }
    }
    const onRediscovered = () => {
      const next = apiOrigin()
      if (next) saveHostOrigin(next)
      setRoute(activeRoute())
      setRttMs(routeRttMs())
      nextSyncAt = 0
      connect()
    }
    const onRouteChange = (event: Event) => {
      const detail = (event as CustomEvent<{origin?: string; route?: RouteKind; rttMs?: number}>).detail
      if (!detail) return
      if (detail.route === 'lan' || detail.route === 'remote' || detail.route === 'offline') {
        setRoute(detail.route)
      }
      setRttMs(typeof detail.rttMs === 'number' && detail.rttMs >= 0 ? detail.rttMs : null)
      if (detail.origin) saveHostOrigin(detail.origin)
      if (detail.route === 'offline') {
        setConnected(false)
        return
      }
      const nextWs = wsOrigin()
      const originChanged = !!(socket && socketOrigin && socketOrigin !== nextWs)
      if (originChanged) {
        const prevSocket = socket
        socket = undefined
        if (prevSocket) {
          // Detach close handler so switching LAN <-> Remote never flashes offline or triggers backoff.
          prevSocket.onclose = null
          prevSocket.onerror = null
          try { prevSocket.close() } catch {}
        }
      }
      wsBackoff = 1000
      nextSyncAt = 0
      connect()
    }
    window.addEventListener('online', connect)
    window.addEventListener('lt:rediscovered', onRediscovered)
    window.addEventListener('lt:route-change', onRouteChange)
    window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', onVisible)
    fallbackTimer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        if (now >= reconnectAfter) connect()
        else if (isOnline && now - lastAlive >= 2500) void refresh()
        else if (!isOnline && now >= nextSyncAt) void refresh()
      } else if (isOnline && now - lastAlive >= 4500) {
        void refresh()
      }
    }, 1000)
    if (!hasPreloadedMessages()) {
      void readMessages().then(all => {
        if (!alive) return
        setCacheReady(true)
        const scoped = all.filter(m => threadOf(m) === activeThreadRef.current)
        if (initial && scoped.length) {
          setMessages(prev => sameMessages(prev, scoped) ? prev : scoped)
          warmBucketPhotos(scoped)
        }
      }).catch(() => { if (alive) setCacheReady(true) })
    }
    connect()
    return () => {
      alive = false
      if (cacheEpoch.current === epoch) cacheEpoch.current++
      socket?.close()
      window.clearTimeout(retryTimer)
      window.clearInterval(fallbackTimer)
      window.removeEventListener('online', connect)
      window.removeEventListener('lt:rediscovered', onRediscovered)
      window.removeEventListener('lt:route-change', onRouteChange)
      window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [autoCache, loadThreads, onUnauthorized, reload, session.id])

  const loadOlder = useCallback(async () => {
    const currentCursor = beforeRef.current
    const threadId = activeThreadRef.current
    if (!currentCursor || olderLoading || !connected) return
    const epoch = historyEpoch.current

    // Fast path: consume already-prefetched bucket synchronously with zero network wait!
    const ready = prefetchedBucket.current
    if (ready && ready.threadId === threadId && ready.forCursor === currentCursor) {
      prefetchedBucket.current = null
      setMessages(items => merge(items, ready.page.items))
      updateBefore(ready.page.before)
      if (ready.page.before) schedulePrefetch(threadId, ready.page.before, epoch)
      return
    }

    setOlderLoading(true)
    try {
      const page = await api<History>(`/messages?thread_id=${encodeURIComponent(threadId)}&limit=${BUCKET_SIZE}&before=${encodeURIComponent(currentCursor)}`)
      if (epoch !== historyEpoch.current || activeThreadRef.current !== threadId) return
      setMessages(items => merge(items, page.items))
      updateBefore(page.before)
      warmBucketPhotos(page.items)
      await updateMessages(page.items).catch(() => {})
      if (page.before) schedulePrefetch(threadId, page.before, epoch)
    } catch {
      if (epoch === historyEpoch.current) setHistoryError('Could not load older messages. Scroll up to retry.')
    }
    finally { setOlderLoading(false) }
  }, [connected, olderLoading, schedulePrefetch, updateBefore])

  const jump = useCallback(async (id: string, signal?: AbortSignal) => {
    if (!connected) {
      const cached = await readMessages()
      signal?.throwIfAborted()
      const found = cached.find(message => message.id === id)
      if (!found) throw new Error('Reconnect to open this message in chat.')
      const targetThread = threadOf(found)
      activeThreadRef.current = targetThread
      setActiveThreadIdState(targetThread)
      historyEpoch.current++
      prefetchedBucket.current = null
      setMessages(cached.filter(m => threadOf(m) === targetThread))
      updateBefore(null)
      setHasNewer(true)
      browsing.current = true
      return
    }
    const page = await api<History & {thread_id?: string}>('/messages?around=' + encodeURIComponent(id) + `&limit=${BUCKET_SIZE}`, 'GET', undefined, signal)
    signal?.throwIfAborted()
    const targetThread = page.thread_id || TEMP_THREAD_ID
    activeThreadRef.current = targetThread
    setActiveThreadIdState(targetThread)
    const epoch = ++historyEpoch.current
    prefetchedBucket.current = null
    browsing.current = page.has_newer
    setHasNewer(page.has_newer)
    updateBefore(page.before)
    setMessages(prev => sameMessages(prev, page.items) ? prev : page.items)
    warmBucketPhotos(page.items)
    await updateMessages(page.items).catch(() => {})
    if (page.before) schedulePrefetch(targetThread, page.before, epoch)
  }, [connected, schedulePrefetch, updateBefore])

  const add = useCallback((message: Message) => {
    if (threadOf(message) !== activeThreadRef.current) {
      void updateMessages([message]).catch(() => {})
      void loadThreads()
      return
    }
    if (browsing.current) void reload().catch(() => {})
    else setMessages(items => merge(items, [message]))
    void updateMessages([message]).catch(() => {})
    void loadThreads()
  }, [loadThreads, reload])

  const replace = useCallback((previous: Message, message: Message) => {
    setMessages(items => items.map(item => item.id === message.id && item.body === previous.body ? message : item))
    refreshRef.current()
  }, [])

  const discard = useCallback((message: Message) => {
    setMessages(items => items.filter(item => item.id !== message.id))
    void updateMessages([], [message.id]).catch(() => {})
    if (message.attachment) void removeCached(message.attachment.id).catch(() => {})
    void loadThreads()
  }, [loadThreads])

  const retry = useCallback(() => refreshRef.current(), [])
  const activeThread = threads.find(t => t.id === activeThreadId) ?? DEFAULT_TEMP_THREAD

  return {
    messages, before, connected, route, rttMs, loading, cacheReady, historyError, olderLoading, hasNewer,
    loadOlder, jump, add, replace, discard, reload, revision, fileRevision, retry,
    threads, activeThreadId, activeThread, setActiveThread, createThread, renameThread, deleteThread,
  }
}
