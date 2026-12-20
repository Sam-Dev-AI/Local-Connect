import {useCallback, useEffect, useRef, useState} from 'react'
import {Download, LoaderCircle, X} from 'lucide-react'
import {apiOrigin, probeWithTimeout} from '../../../../android'
import {api, ApiError} from '../../shared/api'

type Release = {version_code: number; version_name: string; size: number}
type UpdateBridge = {
  installedAppVersion?: () => number
  installAppUpdate?: (origin: string, versionCode: number, size: number) => void
}

export function AndroidUpdate({sessionId}: {sessionId?: string}) {
  const bridge = (window as Window & {LocalTransferHost?: UpdateBridge}).LocalTransferHost
  const supported = Boolean(bridge?.installedAppVersion && bridge.installAppUpdate)
  const [release, setRelease] = useState<Release | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const installPending = useRef(false)

  const check = useCallback(async () => {
    const latest = await probeWithTimeout(signal => api<Release | null>('/android/update', 'GET', undefined, signal), 6500)
    return latest && latest.version_code > (bridge?.installedAppVersion?.() ?? Infinity) ? latest : null
  }, [bridge])

  useEffect(() => {
    setRelease(null)
    if (!sessionId || !supported) return
    let active = true
    let checking = false
    async function refresh() {
      if (checking || installPending.current || document.visibilityState !== 'visible') return
      checking = true
      try {
        const latest = await check()
        if (active && !installPending.current) setRelease(latest)
      } catch {
        if (active && !installPending.current) setRelease(null)
      } finally {
        checking = false
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, 60_000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', refresh)
    return () => {
      active = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', refresh)
    }
  }, [check, sessionId, supported])

  useEffect(() => {
    function complete(event: Event) {
      installPending.current = false
      setBusy(false)
      setMessage((event as CustomEvent<string>).detail)
    }
    window.addEventListener('lt:apk-update', complete)
    return () => window.removeEventListener('lt:apk-update', complete)
  }, [])

  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => setMessage(''), busy ? 9000 : 5500)
    return () => window.clearTimeout(timer)
  }, [busy, message])

  async function update() {
    if (installPending.current) return
    const origin = apiOrigin()
    if (!sessionId || !origin) {
      setMessage('Pair with your laptop to check for updates.')
      return
    }
    installPending.current = true
    setBusy(true)
    setMessage('Checking for updates…')
    let installing = false
    try {
      const latest = await check()
      setRelease(latest)
      if (!latest) {
        setMessage('Local Transfer is up to date.')
        return
      }
      setMessage('Downloading the update. Follow the Android installer prompts.')
      bridge?.installAppUpdate?.(origin, latest.version_code, latest.size)
      installing = true
    } catch (error) {
      setMessage(error instanceof ApiError && error.status === 404
        ? 'Restart Local Transfer on your laptop to enable updates.'
        : error instanceof ApiError && error.status === 401
          ? 'Pair with your laptop to check for updates.'
          : 'Could not check for updates. Make sure your laptop is connected.')
    } finally {
      if (!installing) {
        installPending.current = false
        setBusy(false)
      }
    }
  }

  if (!supported) return null
  const label = busy ? 'Updating app' : release ? 'Install app update' : 'Check for app updates'
  return <>
    <button className="icon-button android-update-button" type="button" aria-label={label}
      title={release ? `Update to ${release.version_name} (build ${release.version_code})` : label}
      disabled={busy} aria-busy={busy} onClick={() => void update()}>
      {busy ? <LoaderCircle className="spin" size={19}/> : <Download size={19}/>}
      {release && !busy && <span className="android-update-dot" aria-hidden="true"/>}
    </button>
    {message && <div className="toast android-update-status" role="status"><span>{message}</span>
      <button className="icon-button" type="button" aria-label="Dismiss update status" onClick={() => setMessage('')}><X size={16}/></button>
    </div>}
  </>
}
