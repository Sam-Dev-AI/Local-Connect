const HOST_ORIGIN_KEY = 'lt.android.hostOrigin'

/**
 * Runs a network probe with a tight timeout so an offline LAN host fails fast
 * instead of stalling the UI on a long TCP timeout.
 */
export async function probeWithTimeout<T>(task: (signal: AbortSignal) => Promise<T>, timeoutMs = 1000): Promise<T> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await task(controller.signal)
  } finally {
    window.clearTimeout(timer)
  }
}

export function isBundledAndroidApp(): boolean {
  if (typeof window === 'undefined') return false
  return location.hostname === 'appassets.androidplatform.net' ||
    (location.protocol === 'file:' && Boolean((window as Window & {LocalTransferHost?: unknown}).LocalTransferHost))
}

export function isAndroidApk(): boolean {
  if (typeof window === 'undefined') return false
  return Boolean((window as Window & {LocalTransferHost?: unknown}).LocalTransferHost)
}

export function saveHostOrigin(origin: string) {
  try {
    localStorage.setItem(HOST_ORIGIN_KEY, origin.replace(/\/+$/, ''))
  } catch {}
}

export function savedHostOrigin(): string | null {
  try {
    return localStorage.getItem(HOST_ORIGIN_KEY)
  } catch {
    return null
  }
}

export function apiOrigin(): string {
  const native = (window as Window & {LocalTransferHost?: {verifiedOrigin?: () => string}}).LocalTransferHost
  const discovered = native?.verifiedOrigin?.()
  if (discovered && isBundledAndroidApp()) return discovered
  if (!isBundledAndroidApp()) return ''
  return savedHostOrigin() ?? ''
}

export function wsOrigin(): string {
  const base = apiOrigin()
  if (base) {
    return base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
  }
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return protocol + '//' + location.host
}

export function parsePairingInput(raw: string): {origin: string; pairToken: string | null; pin: string | null} | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    if (/^localtransfer:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed)
      const nested = parsed.searchParams.get('url')
      if (nested) return parsePairingInput(nested)
      const origin = parsed.searchParams.get('origin')
      const token = parsed.searchParams.get('pair')
      if (origin) return {origin: new URL(origin).origin, pairToken: token, pin: parsed.searchParams.get('pin')}
    }
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed
    const url = new URL(normalized)
    const hash = new URLSearchParams(url.hash.slice(1))
    const pairToken = hash.get('pair') || url.searchParams.get('pair')
    return {origin: url.origin, pairToken, pin: hash.get('pin') || url.searchParams.get('pin')}
  } catch {
    return null
  }
}
