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

export type RouteKind = 'lan' | 'remote' | 'offline'
export type ConnectionMode = 'auto' | 'local' | 'global' | 'lan'

export type NativeBridge = {
  verifiedOrigin?: () => string
  lanOrigin?: () => string
  remoteOrigin?: () => string
  directLanOrigin?: () => string
  connectionMode?: () => string
  setConnectionMode?: (mode: ConnectionMode) => void
  setDirectLanOrigin?: (origin: string) => boolean
  detectLanHost?: () => void
  activeRoute?: () => string
  routeRttMs?: () => number
  bearerToken?: () => string
  setBearerToken?: (token: string) => void
  clearAuth?: () => void
  setPairing?: (origin: string, pin: string) => void
  setPairingExtended?: (
    lanUrl: string,
    remoteUrl: string,
    pin: string,
    discoveryKey: string,
    serverId: string,
    pairToken: string,
  ) => void
  raceRoute?: () => void
  discoverHost?: (origin: string) => void
  tryHostAddress?: (origin: string) => void
}

export function getConnectionMode(): ConnectionMode {
  const raw = nativeBridge()?.connectionMode?.()
  if (raw === 'local' || raw === 'global' || raw === 'lan' || raw === 'auto') return raw
  return 'auto'
}

export function nativeBridge(): NativeBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as Window & {LocalTransferHost?: NativeBridge}).LocalTransferHost
}

export function activeRoute(): RouteKind {
  const raw = nativeBridge()?.activeRoute?.()
  if (raw === 'lan' || raw === 'remote' || raw === 'offline') return raw
  return isBundledAndroidApp() ? 'offline' : 'lan'
}

export function routeRttMs(): number | null {
  const raw = nativeBridge()?.routeRttMs?.()
  return typeof raw === 'number' && raw >= 0 ? raw : null
}

export function apiOrigin(): string {
  const discovered = nativeBridge()?.verifiedOrigin?.()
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

export type ParsedPairing = {
  origin: string
  pairToken: string | null
  pin: string | null
  remote: string | null
  dk: string | null
  sid: string | null
}

export function parsePairingInput(raw: string): ParsedPairing | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    if (/^localtransfer:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed)
      const nested = parsed.searchParams.get('url')
      if (nested) return parsePairingInput(nested)
      const origin = parsed.searchParams.get('origin')
      if (origin) {
        return {
          origin: new URL(origin).origin,
          pairToken: parsed.searchParams.get('pair'),
          pin: parsed.searchParams.get('pin'),
          remote: parsed.searchParams.get('remote'),
          dk: parsed.searchParams.get('dk'),
          sid: parsed.searchParams.get('sid'),
        }
      }
    }
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed
    const url = new URL(normalized)
    const hash = new URLSearchParams(url.hash.slice(1))
    return {
      origin: url.origin,
      pairToken: hash.get('pair') || url.searchParams.get('pair'),
      pin: hash.get('pin') || url.searchParams.get('pin'),
      remote: hash.get('remote') || url.searchParams.get('remote'),
      dk: hash.get('dk') || url.searchParams.get('dk'),
      sid: hash.get('sid') || url.searchParams.get('sid'),
    }
  } catch {
    return null
  }
}
