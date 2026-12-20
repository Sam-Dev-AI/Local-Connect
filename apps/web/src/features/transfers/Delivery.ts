import {useEffect, useRef} from 'react'
import {api, type Message, type Session} from '../../shared/api'

type Notifications = Window & {
  LocalTransferHost?: {notifyArrival?: (id: string, title: string) => void}
  pywebview?: {api?: {notify_arrival?: (id: string, title: string) => void}}
}

export function useDelivery(messages: Message[], session: Session, connected: boolean) {
  const sent = useRef(new Set<string>())
  const inFlight = useRef(new Set<string>())
  useEffect(() => {
    if (!connected) return
    let stopped = false
    async function acknowledge() {
      for (const item of messages) {
        if (stopped) break
        if (item.recipient_id !== session.id || item.delivered_at || item.deleted_at ||
            sent.current.has(item.id) || inFlight.current.has(item.id)) continue
        inFlight.current.add(item.id)
        try {
          await api('/messages/' + item.id + '/receipt', 'POST')
          sent.current.add(item.id)
          if (item.attachment) {
            const bridge = window as Notifications
            bridge.LocalTransferHost?.notifyArrival?.(item.id, item.attachment.filename)
            bridge.pywebview?.api?.notify_arrival?.(item.id, item.attachment.filename)
          }
        } catch { /* The next connection or inbox refresh retries delivery. */ }
        finally { inFlight.current.delete(item.id) }
      }
    }
    void acknowledge()
    const retry = window.setInterval(() => void acknowledge(), 15000)
    return () => { stopped = true; window.clearInterval(retry) }
  }, [messages, session.id, connected])
}
