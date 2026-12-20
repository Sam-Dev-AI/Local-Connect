import {apiOrigin} from '../../../android'

export type Session = {id: string; name: string; is_owner: boolean; expires_at: string; token?: string}
export type Thread = {
  id: string; name: string; is_default: boolean; sort_order: number
  created_at: string; updated_at: string; message_count: number
  last_message_at: string | null; last_preview: string | null
}
export const TEMP_THREAD_ID = '00000000-0000-0000-0000-000000000001'
export type Attachment = {
  id: string; filename: string; size: number; mime: string; kind: string; sha256: string; has_preview: boolean
  width?: number | null; height?: number | null
}
export type Message = {id: string; body: string; device_id: string; device_name: string; created_at: string; deleted_at: string | null; attachment: Attachment | null; recipient_id?: string | null; batch_id?: string | null; delivered_at?: string | null; thread_id?: string}
export type History = {items: Message[]; before: string | null; has_newer: boolean}
export type Change = {seq: number; id: string; message: Message | null}
export type Delta = {cursor: number; events: Change[]; more: boolean}
export type TransferProgress = {loaded: number; total: number; speed: number}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

type NativeApiWindow = Window & {
  LocalTransferHost?: {
    apiRequest?: (reqId: string, fullUrl: string, method: string, jsonBody: string) => void
    apiRequestWithTimeout?: (reqId: string, fullUrl: string, method: string, jsonBody: string, timeoutMs: number) => void
  }
  __ltApiCallback?: (reqId: string, status: number, body: string, error: string) => void
}

const pendingApi = new Map<string, {resolve: (res: {status: number; body: string}) => void; reject: (err: Error) => void}>()

if (typeof window !== 'undefined') {
  const w = window as NativeApiWindow
  w.__ltApiCallback = (reqId, status, body, error) => {
    const job = pendingApi.get(reqId)
    if (!job) return
    pendingApi.delete(reqId)
    if (error || status === 0) job.reject(new Error(error || 'Network error'))
    else job.resolve({status, body})
  }
}

export async function api<T>(url: string, method = 'GET', body?: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  const base = apiOrigin()
  if (location.hostname === 'appassets.androidplatform.net' && !base) {
    throw new Error('Scan a QR code or enter your laptop address to connect.')
  }
  const fullUrl = base + '/api' + url
  const bridge = (window as NativeApiWindow).LocalTransferHost
  if (location.hostname === 'appassets.androidplatform.net' && (bridge?.apiRequestWithTimeout || bridge?.apiRequest)) {
    const reqId = crypto.randomUUID()
    const res = await new Promise<{status: number; body: string}>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'))
        return
      }
      const onAbort = () => {
        pendingApi.delete(reqId)
        reject(new DOMException('Aborted', 'AbortError'))
      }
      signal?.addEventListener('abort', onAbort, {once: true})
      pendingApi.set(reqId, {
        resolve: val => { signal?.removeEventListener('abort', onAbort); resolve(val) },
        reject: err => { signal?.removeEventListener('abort', onAbort); reject(err) },
      })
      const payload = body === undefined ? '' : JSON.stringify(body)
      if (bridge.apiRequestWithTimeout) bridge.apiRequestWithTimeout(reqId, fullUrl, method, payload, timeoutMs ?? 30000)
      else bridge.apiRequest!(reqId, fullUrl, method, payload)
    })
    if (res.status < 200 || res.status >= 300) {
      let detail = 'The request did not finish'
      try { const data = JSON.parse(res.body); if (typeof data?.detail === 'string') detail = data.detail } catch {}
      throw new ApiError(res.status, detail)
    }
    return res.status === 204 ? undefined as T : JSON.parse(res.body)
  }
  const response = await fetch(fullUrl, {
    method,
    credentials: 'include',
    headers: body === undefined ? undefined : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new ApiError(response.status, typeof data?.detail === 'string' ? data.detail : 'The request did not finish')
  }
  return response.status === 204 ? undefined as T : response.json()
}

export function fileUrl(id: string, mode?: 'preview' | 'inline') {
  return apiOrigin() + '/api/files/' + id + (mode === 'preview' ? '/preview' : mode === 'inline' ? '?inline=true' : '')
}

export function sizeLabel(size: number) {
  if (size < 1000) return size + ' B'
  if (size < 1e6) return (size / 1e3).toFixed(0) + ' KB'
  if (size < 1e9) return (size / 1e6).toFixed(1) + ' MB'
  return (size / 1e9).toFixed(2) + ' GB'
}

export function messageOrder(a: Message, b: Message) {
  return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)
}
