import {useCallback, useEffect, useRef, useState} from 'react'
import {api, ApiError, messageOrder, type Delta, type History, type Message, type Session} from '../../shared/api'
import {hasPreloadedMessages, peekMessages, readMessages, readMeta, removeCached, updateMessages, writeMeta} from '../../shared/storage'
import {apiOrigin, probeWithTimeout, saveHostOrigin, wsOrigin} from '../../../../android'
import {cacheFile} from '../transfers/files'

function sameMessages(a: Message[], b: Message[]) {
  return a.length === b.length && a.every((m, i) =>
    m.id === b[i].id && m.body === b[i].body && m.delivered_at === b[i].delivered_at &&
    m.deleted_at === b[i].deleted_at && m.attachment?.has_preview === b[i].attachment?.has_preview &&
    m.attachment?.width === b[i].attachment?.width && m.attachment?.height === b[i].attachment?.height)
}

function merge(items: Message[], additions: Message[], removed = new Set<string>()) {
  const index = new Map(items.filter(item => !removed.has(item.id)).map(item => [item.id, item]))
  for (const item of additions) index.set(item.id, item)
  return [...index.values()].sort(messageOrder)
}

export function useTimeline(session: Session, mobile: boolean, onUnauthorized: () => void) {
  const [messages, setMessages] = useState<Message[]>(() => peekMessages())
  const [cacheReady, setCacheReady] = useState(() => hasPreloadedMessages())
  const [before, setBefore] = useState<string | null>(null)
  const beforeRef = useRef<string | null>(null)
  const updateBefore = useCallback((value: string | null) => {
    beforeRef.current = value
    setBefore(value)
  }, [])
  const [connected, setConnected] = useState(false)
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

  const reload = useCallback(async () => {
    const page = await api<History>('/messages')
    historyEpoch.current++
    browsing.current = false
    setHasNewer(false)
    updateBefore(page.before)
    setMessages(prev => sameMessages(prev, page.items) ? prev : page.items)
    await updateMessages(page.items).catch(() => {})
    autoCache(page.items.slice().reverse())
  }, [autoCache])

  useEffect(() => {
    let alive = true
    let active = false
    let initial = true
    let isOnline = false
    let socket: WebSocket | undefined
    let retryTimer: number | undefined
    let fallbackTimer: number | undefined
    let wsBackoff = 1000
    let syncBackoff = 1000
    let reconnectAfter = 0
    let nextSyncAt = 0
    let lastAlive = 0
    let refreshAgain = false
    const native = (window as Window & {LocalTransferHost?: {discoverHost?: (origin: string) => void}}).LocalTransferHost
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
          await reload()
          initial = false
        }
        let more: boolean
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
            setRevision(value => value + 1)
            if ([...changes.values()].some(message => message?.attachment)) setFileRevision(value => value + 1)
            setMessages(items => merge(items, valid.filter(message => {
              const index = items.findIndex(item => item.id === message.id)
              if (index >= 0) return true
              if (browsing.current) return !!items.length && messageOrder(message, items[0]) >= 0 && messageOrder(message, items[items.length - 1]) <= 0
              return !beforeRef.current || !items.length || messageOrder(message, items[0]) >= 0
            }), new Set(removed)))
            await updateMessages(valid, removed).catch(() => {})
            if (!browsing.current) autoCache(valid.slice().reverse())
          }
          cursor.current = delta.cursor
          await writeMeta('sync:' + session.id, delta.cursor).catch(() => {})
          more = delta.more
        } while (more && alive)
        if (alive) {
          isOnline = true
          lastAlive = Date.now()
          syncBackoff = 1000
          nextSyncAt = 0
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
        nextSyncAt = Date.now() + syncBackoff
        if (!(error instanceof ApiError)) native?.discoverHost?.(wsOrigin().replace(/^wss:/, 'https:'))
        if (error instanceof ApiError && error.status === 401) onUnauthorized()
        else if (initial) {
          const last = await readMessages().catch(() => [])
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
      if (!socket || socket.readyState > WebSocket.OPEN) {
        socket = new WebSocket(wsOrigin() + '/api/events')
        socket.onopen = () => { wsBackoff = 1000; lastAlive = Date.now() }
        socket.onmessage = () => { lastAlive = Date.now(); void refresh() }
        socket.onerror = () => {
          socket?.close()
        }
        socket.onclose = () => {
          if (!alive) return
          void refresh()
          reconnectAfter = Date.now() + wsBackoff
          window.clearTimeout(retryTimer)
          retryTimer = window.setTimeout(connect, wsBackoff)
          wsBackoff = Math.min(15000, wsBackoff * 2)
        }
      }
      void refresh()
    }
    refreshRef.current = () => { nextSyncAt = 0; connect() }
    const offline = () => { isOnline = false; setConnected(false); socket?.close() }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        nextSyncAt = 0
        connect()
      }
    }
    const onRediscovered = () => {
      const next = apiOrigin()
      if (next) saveHostOrigin(next)
      nextSyncAt = 0
      connect()
    }
    window.addEventListener('online', connect)
    window.addEventListener('lt:rediscovered', onRediscovered)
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
      void readMessages().then(last => {
        if (!alive) return
        setCacheReady(true)
        if (initial && last.length) setMessages(prev => sameMessages(prev, last) ? prev : last)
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
      window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [autoCache, onUnauthorized, reload, session.id])

  const loadOlder = async () => {
    if (!before || olderLoading || !connected) return
    const epoch = historyEpoch.current
    setOlderLoading(true)
    try {
      const page = await api<History>('/messages?before=' + encodeURIComponent(before))
      if (epoch !== historyEpoch.current) return
      setMessages(items => merge(items, page.items))
      updateBefore(page.before)
      await updateMessages(page.items).catch(() => {})
    } catch {
      if (epoch === historyEpoch.current) setHistoryError('Could not load older messages. Scroll up to retry.')
    }
    finally { setOlderLoading(false) }
  }
  const jump = async (id: string, signal?: AbortSignal) => {
    if (!connected) {
      const cached = await readMessages()
      signal?.throwIfAborted()
      const index = cached.findIndex(message => message.id === id)
      if (index < 0) throw new Error('Reconnect to open this message in chat.')
      historyEpoch.current++
      setMessages(cached)
      updateBefore(null)
      setHasNewer(true)
      browsing.current = true
      return
    }
    const page = await api<History>('/messages?around=' + encodeURIComponent(id), 'GET', undefined, signal)
    signal?.throwIfAborted()
    historyEpoch.current++
    browsing.current = page.has_newer
    setHasNewer(page.has_newer)
    updateBefore(page.before)
    setMessages(prev => sameMessages(prev, page.items) ? prev : page.items)
    await updateMessages(page.items).catch(() => {})
  }
  const add = useCallback((message: Message) => {
    if (browsing.current) void reload().catch(() => {})
    else setMessages(items => merge(items, [message]))
    void updateMessages([message]).catch(() => {})
  }, [reload])
  const replace = (previous: Message, message: Message) => {
    setMessages(items => items.map(item => item.id === message.id && item.body === previous.body ? message : item))
    refreshRef.current()
  }
  const discard = (message: Message) => {
    setMessages(items => items.filter(item => item.id !== message.id))
    void updateMessages([], [message.id]).catch(() => {})
    if (message.attachment) void removeCached(message.attachment.id).catch(() => {})
  }
  const retry = useCallback(() => refreshRef.current(), [])
  return {messages, before, connected, loading, cacheReady, historyError, olderLoading, hasNewer, loadOlder, jump,
    add, replace, discard, reload, revision, fileRevision, retry}
}
