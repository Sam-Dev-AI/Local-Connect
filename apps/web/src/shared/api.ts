export type Session = {id: string; name: string; is_owner: boolean; expires_at: string}
export type Attachment = {id: string; filename: string; size: number; mime: string; kind: string; sha256: string; has_preview: boolean}
export type Message = {id: string; body: string; device_id: string; device_name: string; created_at: string; deleted_at: string | null; attachment: Attachment | null}
export type History = {items: Message[]; before: string | null; has_newer: boolean}
export type Change = {seq: number; id: string; message: Message | null}
export type Delta = {cursor: number; events: Change[]; more: boolean}
export type TransferProgress = {loaded: number; total: number; speed: number}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function api<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch('/api' + url, {
    method, headers: body === undefined ? undefined : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new ApiError(response.status, typeof data?.detail === 'string' ? data.detail : 'The request did not finish')
  }
  return response.status === 204 ? undefined as T : response.json()
}

export function fileUrl(id: string, mode?: 'preview' | 'inline') {
  return '/api/files/' + id + (mode === 'preview' ? '/preview' : mode === 'inline' ? '?inline=true' : '')
}

export function upload(file: File, id: string, onProgress: (progress: TransferProgress) => void): Promise<Message> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const start = performance.now()
    xhr.open('PUT', '/api/uploads/' + id + '?filename=' + encodeURIComponent(file.name))
    xhr.responseType = 'json'
    xhr.upload.onprogress = ({loaded}) => onProgress({loaded, total: file.size, speed: loaded / Math.max((performance.now() - start) / 1000, .1)})
    xhr.onload = () => xhr.status === 201 ? resolve(xhr.response) : reject(new ApiError(xhr.status, xhr.response?.detail ?? 'Upload failed'))
    xhr.onerror = () => reject(new Error('Connection lost. Select the file again to retry.'))
    xhr.send(file)
  })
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
