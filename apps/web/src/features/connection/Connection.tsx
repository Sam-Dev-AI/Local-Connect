import {useEffect, useState} from 'react'
import {ArrowUpRight, Cable, Check, ChevronDown, Clock3, Copy, Download, Globe, Laptop, LoaderCircle, QrCode, RefreshCw, ShieldCheck, Smartphone, Wifi, Zap} from 'lucide-react'
import QRCode from 'qrcode'
import {api, sizeLabel, type Session} from '../../shared/api'
import {useInstallPrompt} from '../../shared/useInstallPrompt'
import {
  apiOrigin,
  getConnectionMode,
  isBundledAndroidApp,
  nativeBridge,
  parsePairingInput,
  savedHostOrigin,
  type ConnectionMode,
  type RouteKind,
} from '../../../../android'
import {ConfirmDialog} from '../../shared/ConfirmDialog'
import {WindowsSettings} from './WindowsSettings'
import {SpeedTest} from './SpeedTest'
import {QrScanner} from './QrScanner'

type Pair = {url: string; expires_at: string; has_remote?: boolean; remote_origin?: string | null}
type Device = {id: string; name: string; paired_at: string; revoked_at: string | null; last_seen_at?: string | null; is_trusted_permanent?: boolean}
type WindowsTrust = 'trusted' | 'required' | 'unavailable'
type Host = {
  origin: string
  remote_origin?: string | null
  tailscale_hostname?: string | null
  free_bytes: number
  pairing_available: boolean
  windows_trust: WindowsTrust
}
type RemoteStatus = {
  installed: boolean
  running: boolean
  dns_name: string | null
  tailnet_ip: string | null
  remote_origin: string | null
  active_remote_origin: string | null
  serve_active: boolean
  needs_login: boolean
  needs_https_certs: boolean
  admin_url: string | null
  error: string | null
}
type Props = {session: Session | null; connected: boolean; route?: RouteKind; rttMs?: number | null; notice: string; retry: () => void; onChat?: () => void}

const MODE_OPTIONS: {id: ConnectionMode; label: string; hint: string; icon: typeof Zap}[] = [
  {id: 'auto', label: 'Auto', hint: 'Fastest route', icon: Zap},
  {id: 'local', label: 'Local', hint: 'Same Wi-Fi', icon: Wifi},
  {id: 'global', label: 'Global', hint: 'Internet / 4G', icon: Globe},
  {id: 'lan', label: 'LAN', hint: 'USB / Hotspot', icon: Cable},
]

export function Connection({session, connected, route, rttMs, notice, retry, onChat}: Props) {
  const [defaultPhone, setDefaultPhone] = useState<string | null>(null)
  const [devices, setDevices] = useState<Device[]>([])
  const [host, setHost] = useState<Host>()
  const [remote, setRemote] = useState<RemoteStatus>()
  const [remoteBusy, setRemoteBusy] = useState(false)
  const [remoteCopied, setRemoteCopied] = useState(false)
  const [qr, setQr] = useState<{src: string; expires: number; hasRemote?: boolean}>()
  const [now, setNow] = useState(Date.now())
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [trustBusy, setTrustBusy] = useState(false)
  const [trustNotice, setTrustNotice] = useState('')
  const [scannerOpen, setScannerOpen] = useState(false)
  const [manualHost, setManualHost] = useState(() => savedHostOrigin() ?? '')
  const [connMode, setConnMode] = useState<ConnectionMode>(() => getConnectionMode())
  const [directLanInput, setDirectLanInput] = useState(() => nativeBridge()?.directLanOrigin?.() ?? '')
  const [detectingLan, setDetectingLan] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<Device>()
  const androidApp = isBundledAndroidApp()
  const owner = !!session?.is_owner
  const windowsGuest = !session && !androidApp && /Windows/i.test(navigator.userAgent)
  const pairedDevices = devices.filter(device => !device.revoked_at)
  const {canInstall, promptInstall} = useInstallPrompt()

  useEffect(() => {
    const onDetected = (event: Event) => {
      const found = (event as CustomEvent<string>).detail || ''
      setDetectingLan(false)
      if (found) {
        setDirectLanInput(found)
        setConnMode('lan')
        setStatus(`Found host at ${found}`)
      } else {
        setStatus('No host detected on USB/Hotspot. Enter the laptop IP manually.')
      }
    }
    window.addEventListener('lt:lan-detected', onDetected)
    return () => window.removeEventListener('lt:lan-detected', onDetected)
  }, [])

  function selectConnectionMode(next: ConnectionMode) {
    setConnMode(next)
    setStatus('')
    nativeBridge()?.setConnectionMode?.(next)
  }

  function saveDirectLan(event: React.FormEvent) {
    event.preventDefault()
    const raw = directLanInput.trim()
    if (!raw) return
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}${raw.includes(':') ? '' : ':8443'}`
    const ok = nativeBridge()?.setDirectLanOrigin?.(normalized)
    if (ok) {
      setDirectLanInput(normalized)
      setConnMode('lan')
      setStatus(`Connecting to ${normalized}…`)
    } else {
      setStatus('Enter a valid private HTTPS address (e.g. https://192.168.42.129:8443).')
    }
  }

  function handlePairInput(raw: string) {
    const parsed = parsePairingInput(raw)
    if (!parsed) {
      setStatus('Invalid QR code or server address.')
      return
    }
    setStatus('')
    setScannerOpen(false)
    setManualHost(parsed.origin)
    const native = (window as Window & {LocalTransferHost?: {tryHostAddress?: (origin: string) => void}}).LocalTransferHost
    if (!parsed.pairToken && native?.tryHostAddress) {
      const finish = (event: Event) => {
        if ((event as CustomEvent<boolean>).detail) {
          window.dispatchEvent(new CustomEvent('lt:pair', {detail: parsed}))
        } else setStatus('Could not verify this address. Check the address or scan a fresh QR code.')
      }
      window.addEventListener('lt:manual-host', finish, {once: true})
      native.tryHostAddress(parsed.origin)
      setStatus('Checking the laptop address…')
      return
    }
    window.dispatchEvent(new CustomEvent('lt:pair', {detail: parsed}))
  }

  async function load() {
    const [details, list, remoteState] = await Promise.all([
      api<Host>('/host'),
      api<Device[]>('/devices'),
      api<RemoteStatus>('/host/remote').catch(() => undefined),
    ])
    setDevices(list)
    setHost(details)
    if (remoteState) setRemote(remoteState)
    if (list.some(device => !device.revoked_at)) {
      const result = await api<{default_phone: string | null}>('/transfers/preferences')
      setDefaultPhone(result.default_phone)
    }
  }
  async function toggleRemote(enable: boolean) {
    setRemoteBusy(true)
    setStatus('')
    try {
      const next = await api<RemoteStatus>(enable ? '/host/remote/enable' : '/host/remote/disable', 'POST')
      setRemote(next)
      setHost(prev => prev && {...prev, remote_origin: next.active_remote_origin, tailscale_hostname: next.serve_active ? next.dns_name : null})
      if (next.error) setStatus(next.error)
      else if (host?.pairing_available && connected) void newCode()
    } catch (error) {
      setStatus((error as Error).message)
    } finally {
      setRemoteBusy(false)
    }
  }
  async function copyRemote() {
    const target = remote?.active_remote_origin ?? host?.remote_origin
    if (!target) return
    try {
      await navigator.clipboard.writeText(target)
      setRemoteCopied(true)
    } catch {
      setStatus('Select the remote address to copy it.')
    }
  }
  async function newCode() {
    setBusy(true)
    setStatus('')
    setQr(undefined)
    try {
      const code = await api<Pair>('/pairings', 'POST')
      setQr({src: await QRCode.toDataURL(code.url, {margin: 4, scale: 8, errorCorrectionLevel: 'M', color: {dark: '#19281f', light: '#ffffff'}}),
        expires: Date.parse(code.expires_at),
        hasRemote: Boolean(code.has_remote)})
      setNow(Date.now())
    } catch (error) { setStatus((error as Error).message) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    if (owner && connected) {
      void load().catch(error => setStatus(error.message))
      const interval = window.setInterval(() => {
        void api<Device[]>('/devices').then(setDevices).catch(() => {})
      }, 3000)
      return () => window.clearInterval(interval)
    }
  }, [owner, connected])
  useEffect(() => {
    if (host?.pairing_available && connected && (!qr || qr.expires <= Date.now())) void newCode()
  }, [host?.pairing_available, connected])
  useEffect(() => {
    if (!qr) return
    const interval = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(interval)
  }, [qr])
  useEffect(() => {
    if (!copied) return
    const timeout = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timeout)
  }, [copied])
  useEffect(() => {
    if (!remoteCopied) return
    const timeout = window.setTimeout(() => setRemoteCopied(false), 2000)
    return () => window.clearTimeout(timeout)
  }, [remoteCopied])

  const seconds = connected && qr ? Math.max(0, Math.ceil((qr.expires - now) / 1000)) : 0
  const countdown = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(host?.origin ?? (androidApp ? apiOrigin() : location.origin))
      setCopied(true)
    } catch {
      setStatus('Select the server address to copy it.')
    }
  }

  async function trustWindows() {
    setTrustBusy(true)
    setTrustNotice('')
    try {
      const result = await api<{windows_trust: WindowsTrust}>('/host/windows-trust', 'POST')
      setHost(previous => previous && {...previous, ...result})
      setTrustNotice('Windows trusts this certificate. Reopen this address in Chrome or Edge to use it.')
    } catch (error) { setTrustNotice((error as Error).message) }
    finally { setTrustBusy(false) }
  }

  const windowsTrust = host?.windows_trust
  const canTrustWindows = owner && connected && (windowsTrust === 'required' || windowsTrust === 'trusted')
  const activeRouteLabel = connected
    ? (route === 'remote' ? 'Global' : 'Local')
    : 'Offline'
  const routeDetail = connected && rttMs !== null && rttMs !== undefined ? `${activeRouteLabel} · ${rttMs} ms` : activeRouteLabel

  return <div className="connection-page">
    <div className="page-content conn-shell">
      <header className="conn-header">
        <div>
          <h1>Connection</h1>
          {owner && (
            <p className="conn-subtitle">
              {qr?.hasRemote || host?.remote_origin ? 'Local Wi-Fi and Global (Tailscale) active' : 'Pair Android devices over Wi-Fi, USB tethering, or Global'}
            </p>
          )}
        </div>
        {!owner && session && (
          <div className="conn-status-bar">
            <span className={'route-pill ' + (connected ? (route === 'remote' ? 'remote' : 'lan') : 'offline')}>
              <span className="host-status-dot" aria-hidden="true"/>
              <span>{routeDetail}</span>
            </span>
            {androidApp && (
              <button
                type="button"
                className="icon-button conn-refresh-btn"
                title="Recheck route"
                aria-label="Recheck route"
                onClick={() => nativeBridge()?.raceRoute?.()}
              >
                <RefreshCw size={15}/>
              </button>
            )}
          </div>
        )}
      </header>

      {owner ? (
        <div className="conn-owner-layout">
          <div className="connection-grid owner-grid">
            <section className="panel conn-card qr-panel">
              <div className="panel-heading">
                <span className="section-icon"><QrCode size={18}/></span>
                <div>
                  <h2>Pair Android device</h2>
                  <p>{qr?.hasRemote || host?.remote_origin ? 'Includes Wi-Fi & Global route' : 'Scan with phone camera or Local Connect'}</p>
                </div>
              </div>
              <div className="qr-stage">
                <div className="qr-frame">
                  {qr && seconds > 0 ? <img src={qr.src} alt="Scan this QR code to pair your Android phone"/> :
                    busy || (connected && !host && !status) ? <LoaderCircle className="spin" size={28} aria-label="Loading QR code"/> : <QrCode size={48}/>}
                </div>
              </div>
              <div className="qr-footer">
                <span className="qr-time"><Clock3 size={14}/>{seconds ? `Expires ${countdown}` : busy ? 'Generating…' : host?.pairing_available === false ? 'Network required' : connected ? 'No active code' : 'Host offline'}</span>
                <button className="button secondary conn-btn" onClick={() => void newCode()} disabled={busy || !connected || !host?.pairing_available}><RefreshCw size={14}/> New QR</button>
              </div>
            </section>

            <div className="connection-details">
              <section className="panel conn-card">
                <div className="panel-heading">
                  <span className="section-icon"><Laptop size={18}/></span>
                  <div><h2>Local / LAN</h2><p>Wi-Fi, Ethernet, or USB tether</p></div>
                </div>
                <div className="conn-addr-row">
                  <code>{host?.origin ?? location.origin}</code>
                  <button className="icon-button" title={copied ? 'Copied' : 'Copy address'} aria-label="Copy local address" onClick={() => void copyAddress()}>{copied ? <Check size={15}/> : <Copy size={15}/>}</button>
                </div>
                <div className="host-row"><span>Storage free</span><strong>{host ? sizeLabel(host.free_bytes) : '—'}</strong></div>
              </section>

              <section className="panel conn-card">
                <div className="panel-heading">
                  <span className="section-icon"><Globe size={18}/></span>
                  <div><h2>Global (Tailscale)</h2><p>4G / 5G private encrypted route</p></div>
                  <span className={'remote-status-pill ' + (remote?.serve_active ? 'online' : (remote?.needs_https_certs || remote?.needs_login) ? 'pending' : 'offline')} style={{marginLeft: 'auto'}}>
                    {!remote ? '…' : remote.serve_active ? 'Active' : remote.needs_https_certs ? 'Setup' : !remote.installed ? 'Missing' : !remote.running || remote.needs_login ? 'Sign in' : 'Ready'}
                  </span>
                </div>
                {(() => {
                  const activeUrl = remote?.active_remote_origin ?? host?.remote_origin
                  return <>
                    {activeUrl && (
                      <div className="conn-addr-row">
                        <code>{activeUrl}</code>
                        <button className="icon-button" title={remoteCopied ? 'Copied' : 'Copy global address'} aria-label="Copy global address" onClick={() => void copyRemote()}>
                          {remoteCopied ? <Check size={15}/> : <Copy size={15}/>}
                        </button>
                      </div>
                    )}
                    {remote?.needs_https_certs && (
                      <p className="remote-hint">Enable HTTPS in <a href={remote.admin_url || 'https://login.tailscale.com/admin/dns'} target="_blank" rel="noreferrer">Tailscale Admin DNS</a>, then click Enable.</p>
                    )}
                    {remote && !remote.installed && (
                      <p className="remote-hint">Install Tailscale on Windows and Android using the same account.</p>
                    )}
                    {remote && remote.installed && (!remote.running || remote.needs_login) && (
                      <p className="remote-hint">Open Tailscale on Windows and sign in once.</p>
                    )}
                    {remote && remote.installed && remote.running && (
                      <div className="remote-actions">
                        <button
                          className={remote.serve_active ? 'button secondary conn-btn' : 'button primary conn-btn'}
                          disabled={remoteBusy || !connected}
                          onClick={() => void toggleRemote(!remote.serve_active)}
                        >
                          {remoteBusy ? <LoaderCircle className="spin" size={14}/> : <Globe size={14}/>}
                          {remote.serve_active ? 'Disable' : 'Enable Global'}
                        </button>
                        <button className="button quiet conn-btn" disabled={remoteBusy || !connected} onClick={() => void load().catch(e => setStatus(e.message))}>
                          <RefreshCw size={14}/> Refresh
                        </button>
                      </div>
                    )}
                  </>
                })()}
              </section>

              <section className="panel conn-card devices-panel">
                <div className="panel-heading">
                  <span className="section-icon"><Smartphone size={18}/></span>
                  <h2>Paired devices</h2>
                  <span className="device-count">{pairedDevices.length}</span>
                </div>
                {pairedDevices.length === 0 && <div className="devices-empty"><p>No phones paired yet.</p></div>}
                {pairedDevices.length > 0 && (
                  <label className="transfer-destination default-phone-row">
                    <span>Default phone</span>
                    <select value={defaultPhone ?? ''} onChange={event => {
                      void api<{default_phone: string}>('/transfers/preferences', 'PUT', {default_phone: event.target.value})
                        .then(result => setDefaultPhone(result.default_phone))
                        .catch(error => setStatus(error.message))
                    }}>
                      <option value="" disabled>Choose a phone</option>
                      {pairedDevices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}
                    </select>
                  </label>
                )}
                {pairedDevices.map(device => (
                  <div className="device-row" key={device.id}>
                    <div><strong>{device.name}</strong><small>{new Date(device.paired_at).toLocaleDateString()}</small></div>
                    <button className="button quiet conn-btn" onClick={() => setRevokeTarget(device)}>Revoke</button>
                  </div>
                ))}
              </section>
            </div>
          </div>

          {host?.pairing_available === false && (
            <p className="notice" role="status">Connect this laptop to Wi-Fi, Ethernet, or USB tethering to pair a phone.</p>
          )}

          <div className="conn-lower-grid">
            <WindowsSettings/>
            <SpeedTest connected={connected} owner={owner}/>
          </div>

          <section className="panel conn-card pairing-help">
            <div className="panel-heading">
              <span className="section-icon"><ShieldCheck size={18}/></span>
              <div><h2>Certificate trust</h2><p>One-time HTTPS trust for browsers and devices</p></div>
            </div>
            <div className="trust-options">
              <div className="trust-option">
                <h3><Laptop size={15}/> Windows</h3>
                {windowsTrust === 'trusted' ? <p>Trusted by Windows.</p> :
                  canTrustWindows ? <p>Confirm the prompt once to remove browser warnings.</p> :
                    <p>Run <strong>Trust Local Transfer.cmd</strong> once on this laptop.</p>}
                {canTrustWindows && (
                  <button className="button secondary conn-btn" onClick={() => void trustWindows()} disabled={trustBusy}>
                    {trustBusy ? <LoaderCircle className="spin" size={14}/> : <ShieldCheck size={14}/>}
                    {trustBusy ? 'Waiting…' : windowsTrust === 'trusted' ? 'Verify trust' : 'Trust on Windows'}
                  </button>
                )}
                {trustNotice && <p role="status">{trustNotice}</p>}
              </div>
              <div className="trust-option">
                <h3><Smartphone size={15}/> Android</h3>
                <p>Install once under Settings → Security → CA certificate.</p>
                <a className="button secondary conn-btn" href="/api/certificate" download><Download size={14}/> Download certificate</a>
              </div>
            </div>
          </section>
        </div>
      ) : (
        <div className="conn-mobile-layout">
          {androidApp && session && (
            <section className="panel conn-card conn-mode-card" aria-label="Connection mode">
              <div className="conn-card-title">
                <span>Connection mode</span>
                <small>{connMode === 'auto' ? 'Switches automatically' : `Locked to ${connMode.toUpperCase()}`}</small>
              </div>
              <div className="conn-mode-grid" role="radiogroup" aria-label="Choose connection mode">
                {MODE_OPTIONS.map(option => {
                  const Icon = option.icon
                  const active = connMode === option.id
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={'conn-mode-tile' + (active ? ' active' : '')}
                      onClick={() => selectConnectionMode(option.id)}
                    >
                      <span className="conn-mode-icon"><Icon size={16}/></span>
                      <span className="conn-mode-text">
                        <strong>{option.label}</strong>
                        <small>{option.hint}</small>
                      </span>
                      {active && <span className="conn-mode-check" aria-hidden="true"><Check size={13}/></span>}
                    </button>
                  )
                })}
              </div>

              {connMode === 'lan' && (
                <form className="conn-lan-box" onSubmit={saveDirectLan}>
                  <input
                    value={directLanInput}
                    placeholder="https://192.168.42.129:8443"
                    aria-label="USB tethering or hotspot host address"
                    onChange={event => setDirectLanInput(event.target.value)}
                  />
                  <div className="conn-lan-actions">
                    <button
                      type="button"
                      className="button secondary conn-btn"
                      disabled={detectingLan}
                      onClick={() => {
                        setDetectingLan(true)
                        setStatus('Scanning USB / Hotspot / LAN…')
                        nativeBridge()?.detectLanHost?.()
                      }}
                    >
                      {detectingLan ? <LoaderCircle className="spin" size={14}/> : <RefreshCw size={14}/>} Detect
                    </button>
                    <button type="submit" className="button primary conn-btn">Connect</button>
                  </div>
                </form>
              )}
            </section>
          )}

          <section className="panel conn-card conn-mobile-host">
            <div className="conn-host-top">
              <span className="conn-host-icon">{connected ? <ShieldCheck size={19}/> : <QrCode size={19}/>}</span>
              <div className="conn-host-info">
                <strong>{connected ? session?.name : session ? 'Laptop offline' : windowsGuest ? 'Start on Windows' : 'Not paired'}</strong>
                <small>{connected ? `Paired until ${new Date(session!.expires_at).toLocaleDateString()}` :
                  windowsGuest ? 'Run Start Local Transfer.cmd on Windows' :
                    'Scan the pairing QR code on your laptop'}</small>
              </div>
            </div>

            <div className="conn-addr-row">
              <code>{(androidApp ? apiOrigin() : location.origin) || 'No host configured'}</code>
              {(!androidApp || apiOrigin()) && (
                <button className="icon-button" title={copied ? 'Copied' : 'Copy address'} aria-label="Copy address" onClick={() => void copyAddress()}>{copied ? <Check size={15}/> : <Copy size={15}/>}</button>
              )}
            </div>

            <div className="conn-mobile-actions">
              {androidApp && (
                <button className="button primary conn-btn" type="button" onClick={() => setScannerOpen(true)}>
                  <QrCode size={15}/> Scan QR
                </button>
              )}
              {canInstall && !windowsGuest && !androidApp && (
                <button className="button primary conn-btn" onClick={() => void promptInstall()}>
                  <Download size={15}/> Install app
                </button>
              )}
              {connected ? (
                <button className="button secondary conn-btn" onClick={onChat}>Open chat <ArrowUpRight size={15}/></button>
              ) : (
                <button className="button secondary conn-btn" onClick={retry}><RefreshCw size={15}/> Retry</button>
              )}
            </div>

            {androidApp && (
              <details className="manual-host-details">
                <summary>Enter address manually <ChevronDown size={14}/></summary>
                <form className="manual-host-form" onSubmit={event => {
                  event.preventDefault()
                  handlePairInput(manualHost)
                }}>
                  <input value={manualHost} placeholder="https://192.168.1.10:8443" onChange={event => setManualHost(event.target.value)}/>
                  <button className="button secondary conn-btn" type="submit">Connect</button>
                </form>
              </details>
            )}
          </section>

          {session && <SpeedTest connected={connected} owner={owner}/>}

          {!androidApp && (
            <section className="panel conn-card pairing-help">
              <div className="panel-heading">
                <span className="section-icon"><ShieldCheck size={18}/></span>
                <div><h2>Certificate trust</h2><p>Trust the laptop HTTPS certificate once</p></div>
              </div>
              <div className="trust-options">
                <div className="trust-option">
                  <h3><Smartphone size={15}/> Android</h3>
                  <p>Install under Settings → Security → CA certificate.</p>
                  <a className="button secondary conn-btn" href="/api/certificate" download><Download size={14}/> Download certificate</a>
                </div>
              </div>
            </section>
          )}
        </div>
      )}

      {(notice || status) && <p className="notice" role="status">{notice || status}</p>}
    </div>

    {scannerOpen && <QrScanner onScan={handlePairInput} onClose={() => setScannerOpen(false)}/>}
    <ConfirmDialog
      open={!!revokeTarget}
      title="Disconnect device"
      message="Disconnect this phone? It will need to scan a new QR code."
      confirmLabel="Disconnect"
      danger
      onCancel={() => setRevokeTarget(undefined)}
      onConfirm={() => {
        const target = revokeTarget
        setRevokeTarget(undefined)
        if (!target) return
        void api('/devices/' + target.id, 'DELETE')
          .then(() => load())
          .catch(error => setStatus((error as Error).message))
      }}
    />
  </div>
}
