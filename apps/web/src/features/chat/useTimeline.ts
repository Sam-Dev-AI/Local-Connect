import {useCallback, useEffect, useRef, useState} from 'react'
import {api, ApiError, messageOrder, type Delta, type History, type Message, type Session} from '../../shared/api'
import {readMessages, readMeta, removeCached, updateMessages, writeMeta} from '../../shared/storage'
import {cacheFile} from '../transfers/files'

function merge(items: Message[], additions: Message[], removed = new Set<string>()) {
  const index = new Map(items.filter(item => !removed.has(item.id)).map(item => [item.id, item]))
  for (const item of additions) index.set(item.id, item)
  return [...index.values()].sort(messageOrder)
}

export function useTimeline(session: Session, mobile: boolean, onUnauthorized: () => void) {
  const [messages, setMessages] = useState<Message[]>([])
  const [before, setBefore] = useState<string | null>(null)
  const [connected, setConnected] = useState(false)
  const [loading, setLoading] = useState(true)
  const [historyError, setHistoryError] = useState('')
  const [olderLoading, setOlderLoading] = useState(false)
  const [hasNewer, setHasNewer] = useState(false)
  const [revision, setRevision] = useState(0)
  const cursor = useRef<number | undefined>(undefined)
  const browsing = useRef(false)
  const cacheEpoch = useRef(0)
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
    browsing.current = false
    setHasNewer(false)
    setBefore(page.before)
    setMessages(page.items)
    await updateMessages(page.items).catch(() => {})
    autoCache(page.items.slice().reverse())
  }, [autoCache])

  useEffect(() => {
    let alive = true
    let active = false
    let initial = true
    let socket: WebSocket | undefined
    let retryTimer: number | undefined
    let fallbackTimer: number | undefined
    cacheEpoch.current++
    const epoch = cacheEpoch.current
    cursor.current = undefined
    browsing.current = false
    seen.current.clear()
    setLoading(true)
    setHistoryError('')
    setConnected(false)

    async function refresh() {
      if (active || !alive) return
      active = true
      try {
        if (initial) {
          const baseline = await api<Delta>('/sync')
          cursor.current = (await readMeta<number>('sync:' + session.id).catch(() => undefined)) ?? baseline.cursor
          if (cursor.current > baseline.cursor) cursor.current = baseline.cursor
          if (!alive) return
          await reload()
          initial = false
        }
        let more: boolean
        do {
          const delta: Delta = await api<Delta>('/sync?after=' + cursor.current)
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
            setMessages(items => merge(items, valid.filter(message => {
              const index = items.findIndex(item => item.id === message.id)
              if (index >= 0) return true
              if (browsing.current) return !!items.length && messageOrder(message, items[0]) >= 0 && messageOrder(message, items[items.length - 1]) <= 0
              return !items.length || messageOrder(message, items[0]) >= 0
            }), new Set(removed)))
            await updateMessages(valid, removed).catch(() => {})
            if (!browsing.current) autoCache(valid.slice().reverse())
          }
          cursor.current = delta.cursor
          await writeMeta('sync:' + session.id, delta.cursor).catch(() => {})
          more = delta.more
        } while (more && alive)
        if (alive) {
          setConnected(true)
          setHistoryError('')
        }
      } catch (error) {
        if (!alive) return
        setConnected(false)
        if (error instanceof ApiError && error.status === 401) onUnauthorized()
        else if (initial) {
          const last = await readMessages().catch(() => [])
          if (alive) {
            setMessages(last)
            if (!last.length) setHistoryError('Waiting for the laptop to reconnect.')
          }
        }
      } finally {
        active = false
        if (alive) setLoading(false)
      }
    }

    function connect() {
      if (!alive || document.visibilityState === 'hidden') return
      if (!socket || socket.readyState > WebSocket.OPEN) {
        const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
        socket = new WebSocket(protocol + '//' + location.host + '/api/events')
        socket.onmessage = () => void refresh()
        socket.onclose = () => {
          if (!alive) return
          void refresh()
          retryTimer = window.setTimeout(connect, 3000)
        }
      }
      void refresh()
    }
    refreshRef.current = connect
    const offline = () => setConnected(false)
    window.addEventListener('online', connect)
    window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', connect)
    fallbackTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') connect()
    }, 5000)
    void readMessages().then(last => { if (alive && initial && last.length) setMessages(last) }).catch(() => {})
    connect()
    return () => {
      alive = false
      if (cacheEpoch.current === epoch) cacheEpoch.current++
      socket?.close()
      window.clearTimeout(retryTimer)
      window.clearInterval(fallbackTimer)
      window.removeEventListener('online', connect)
      window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', connect)
    }
  }, [autoCache, onUnauthorized, reload, session.id])

  const loadOlder = async () => {
    if (!before || olderLoading || !connected) return
    setOlderLoading(true)
    try {
      const page = await api<History>('/messages?before=' + encodeURIComponent(before))
      setMessages(items => merge(items, page.items))
      setBefore(page.before)
      await updateMessages(page.items).catch(() => {})
    } catch { setHistoryError('Could not load older messages. Scroll up to retry.') }
    finally { setOlderLoading(false) }
  }
  const jump = async (id: string) => {
    const page = await api<History>('/messages?around=' + encodeURIComponent(id))
    browsing.current = page.has_newer
    setHasNewer(page.has_newer)
    setBefore(page.before)
    setMessages(page.items)
    await updateMessages(page.items).catch(() => {})
  }
  const add = (message: Message) => {
    if (browsing.current) void reload().catch(() => {})
    else setMessages(items => merge(items, [message]))
    void updateMessages([message]).catch(() => {})
  }
  const discard = (message: Message) => {
    setMessages(items => items.filter(item => item.id !== message.id))
    void updateMessages([], [message.id]).catch(() => {})
    if (message.attachment) void removeCached(message.attachment.id).catch(() => {})
  }
  return {messages, before, connected, loading, historyError, olderLoading, hasNewer, loadOlder, jump,
    add, discard, reload, revision, retry: () => refreshRef.current()}
}
