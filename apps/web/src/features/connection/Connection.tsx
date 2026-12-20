import {useEffect, useState} from 'react'
import {ArrowUpRight, Check, ChevronDown, Clock3, Copy, Download, Laptop, LoaderCircle, QrCode, RefreshCw, ShieldCheck, Smartphone, Wifi} from 'lucide-react'
import QRCode from 'qrcode'
import {api, sizeLabel, type Session} from '../../shared/api'
import {useInstallPrompt} from '../../shared/useInstallPrompt'
import {apiOrigin, isBundledAndroidApp, parsePairingInput, savedHostOrigin} from '../../../../android'
import {ConfirmDialog} from '../../shared/ConfirmDialog'
import {WindowsSettings} from './WindowsSettings'
import {SpeedTest} from './SpeedTest'
import {QrScanner} from './QrScanner'

type Pair = {url: string; expires_at: string}
type Device = {id: string; name: string; paired_at: string; revoked_at: string | null}
type WindowsTrust = 'trusted' | 'required' | 'unavailable'
type Host = {origin: string; free_bytes: number; pairing_available: boolean; windows_trust: WindowsTrust}
type Props = {session: Session | null; connected: boolean; notice: string; retry: () => void; onChat?: () => void}

export function Connection({session, connected, notice, retry, onChat}: Props) {
  const [defaultPhone, setDefaultPhone] = useState<string | null>(null)
  const [devices, setDevices] = useState<Device[]>([])
  const [host, setHost] = useState<Host>()
  const [qr, setQr] = useState<{src: string; expires: number}>()
  const [now, setNow] = useState(Date.now())
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [trustBusy, setTrustBusy] = useState(false)
  const [trustNotice, setTrustNotice] = useState('')
  const [scannerOpen, setScannerOpen] = useState(false)
  const [manualHost, setManualHost] = useState(() => savedHostOrigin() ?? '')
  const [revokeTarget, setRevokeTarget] = useState<Device>()
  const androidApp = isBundledAndroidApp()
  const owner = !!session?.is_owner
  const windowsGuest = !session && !androidApp && /Windows/i.test(navigator.userAgent)
  const pairedDevices = devices.filter(device => !device.revoked_at)
  const {canInstall, promptInstall} = useInstallPrompt()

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
    const [details, list] = await Promise.all([api<Host>('/host'), api<Device[]>('/devices')])
    setDevices(list)
    setHost(details)
    if (list.some(device => !device.revoked_at)) {
      const result = await api<{default_phone: string | null}>('/transfers/preferences')
      setDefaultPhone(result.default_phone)
    }
  }
  async function newCode() {
    setBusy(true)
    setStatus('')
    setQr(undefined)
    try {
      const code = await api<Pair>('/pairings', 'POST')
      setQr({src: await QRCode.toDataURL(code.url, {margin: 4, scale: 8, errorCorrectionLevel: 'M', color: {dark: '#19281f', light: '#ffffff'}}),
        expires: Date.parse(code.expires_at)})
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

  return <div className="connection-page">
    <div className="page-content">
      <header className="page-intro">
        <div className="section-kicker"><Wifi size={15}/> Local network</div>
        <h1>{owner ? 'Connect your devices' : connected ? 'You’re connected' : windowsGuest ? 'Open Local Transfer' : 'Connect to your laptop'}</h1>
        <p className="section-description">{owner ? 'Pair your Android phone to send files and messages over the same Wi-Fi.' :
          session ? 'Your phone reconnects automatically when your laptop is hosting on the same network.' :
            windowsGuest ? 'Use the Windows launcher to sign in as the host.' : 'Open Local Transfer on your laptop, then scan its pairing code with your phone’s camera.'}</p>
      </header>
      <div className={'connection-grid' + (owner ? ' owner-grid' : ' guest-grid')}>
        {owner ? <>
          <section className="panel qr-panel">
            <div className="panel-heading">
              <span className="section-icon"><QrCode size={20}/></span>
              <div><h2>Pair an Android phone</h2><p>Scan with your camera and open in Chrome.</p></div>
            </div>
            <div className="qr-stage">
              <div className="qr-frame">
                {qr && seconds > 0 ? <img src={qr.src} alt="Scan this QR code to pair your Android phone"/> :
                  busy || (connected && !host && !status) ? <LoaderCircle className="spin" size={28} aria-label="Loading QR code"/> : <QrCode size={48}/>}
              </div>
            </div>
            <div className="qr-footer">
              <span className="qr-time"><Clock3 size={15}/>{seconds ? `Expires in ${countdown}` : busy ? 'Generating code…' : host?.pairing_available === false ? 'Wi-Fi or Ethernet required' : connected ? 'No active code' : 'Host offline'}</span>
              <button className="button secondary" onClick={() => void newCode()} disabled={busy || !connected || !host?.pairing_available}><RefreshCw size={15}/> New QR code</button>
            </div>
          </section>
          <div className="connection-details">
            <section className="panel host-panel">
              <div className="panel-heading"><span className="section-icon"><Laptop size={20}/></span><div><h2>Host laptop</h2><p>Windows · HTTPS</p></div></div>
              <div className="host-address">
                <span>Server address</span>
                <div className="address-box"><code>{host?.origin ?? location.origin}</code>
                  <button className="icon-button" title={copied ? 'Address copied' : 'Copy server address'} onClick={() => void copyAddress()}>{copied ? <Check size={16}/> : <Copy size={16}/>}</button>
                </div>
              </div>
              <div className="host-row"><span>Library space available</span><strong>{host ? sizeLabel(host.free_bytes) : '—'}</strong></div>
            </section>
            <section className="panel devices-panel">
              <div className="panel-heading"><span className="section-icon"><Smartphone size={19}/></span><h2>Paired devices</h2><span className="device-count">{pairedDevices.length}</span></div>
              {pairedDevices.length === 0 && <div className="devices-empty"><p>No phones paired yet.</p></div>}
              {pairedDevices.length > 0 && <label className="transfer-destination default-phone-row"><span>Default phone</span><select value={defaultPhone ?? ''} onChange={event => {
                void api<{default_phone: string}>('/transfers/preferences', 'PUT', {default_phone: event.target.value}).then(result => setDefaultPhone(result.default_phone)).catch(error => setStatus(error.message))
              }}><option value="" disabled>Choose a phone</option>{pairedDevices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}</select></label>}
              {pairedDevices.map(device => <div className="device-row" key={device.id}>
                <div><strong>{device.name}</strong><small>{new Date(device.paired_at).toLocaleDateString()}</small></div>
                <button className="button quiet" onClick={() => setRevokeTarget(device)}>Revoke</button>
              </div>)}
            </section>
          </div>
          {host?.pairing_available === false && <p className="notice" role="status">The host is running on this laptop only. Connect it to Wi-Fi or Ethernet and restart Local Connect to pair a phone.</p>}
        </> : <section className="panel guest-panel">
          <div className="guest-symbol">{connected ? <ShieldCheck size={31}/> : <QrCode size={31}/>}</div>
          <h2>{connected ? session?.name : session ? 'Laptop is offline' : windowsGuest ? 'Start on Windows' : 'Scan the code on your laptop'}</h2>
          <p>{connected ? 'Paired until ' + new Date(session!.expires_at).toLocaleDateString() :
            windowsGuest ? <>Run <strong>Start Local Transfer.cmd</strong> on this laptop to open the host session.</> :
              'Keep both devices on the same Wi-Fi. Make sure the laptop is awake and Local Connect is running.'}</p>
          <div className="host-address">
            <span>Server address</span>
            <div className="address-box"><code>{(androidApp ? apiOrigin() : location.origin) || 'Not paired yet'}</code>
              {(!androidApp || apiOrigin()) && (
                <button className="icon-button" title={copied ? 'Address copied' : 'Copy server address'} onClick={() => void copyAddress()}>{copied ? <Check size={16}/> : <Copy size={16}/>}</button>
              )}
            </div>
          </div>
          <div className="guest-actions">
            {androidApp && (
              <button className="button primary" type="button" onClick={() => setScannerOpen(true)}>
                <QrCode size={15}/> Scan QR code
              </button>
            )}
            {canInstall && !windowsGuest && !androidApp && (
              <button className="button primary" onClick={() => void promptInstall()}>
                <Download size={15}/> Install Local Connect app
              </button>
            )}
            {connected ? <button className="button primary" onClick={onChat}>Open chat <ArrowUpRight size={15}/></button> :
              <button className="button secondary" onClick={retry}><RefreshCw size={15}/> Try again</button>}
          </div>
          {androidApp && (
            <details className="manual-host-details">
              <summary>Enter server address manually <ChevronDown size={15}/></summary>
              <form className="manual-host-form" onSubmit={event => {
                event.preventDefault()
                handlePairInput(manualHost)
              }}>
                <input value={manualHost} placeholder="https://192.168.1.10:8443" onChange={event => setManualHost(event.target.value)}/>
                <button className="button secondary" type="submit">Connect</button>
              </form>
            </details>
          )}
        </section>}
        {owner && <WindowsSettings/>}
        {session && <SpeedTest connected={connected} owner={owner}/>}
        {!androidApp && <section className="panel pairing-help">
          <div className="panel-heading">
            <span className="section-icon"><ShieldCheck size={20}/></span>
            <div><h2>Trust this connection</h2><p>Windows and Android use the same HTTPS address. Each device trusts the laptop certificate once.</p></div>
          </div>
          <div className="trust-options">
            <div className="trust-option">
              <h3><Laptop size={16}/> Windows laptop</h3>
              {windowsTrust === 'trusted' ? <p>Trusted by Windows. If another browser still shows a warning, open the address in Chrome or Edge.</p> :
                canTrustWindows ? <p>Choose Trust on Windows and confirm the Windows prompt. Then reopen this address in Chrome or Edge.</p> :
                  <p>Run <strong>Trust Local Transfer.cmd</strong> in the project folder on your laptop. Then reopen the address in Chrome or Edge.</p>}
              {canTrustWindows && <button className="button secondary" onClick={() => void trustWindows()} disabled={trustBusy}>
                {trustBusy ? <LoaderCircle className="spin" size={15}/> : <ShieldCheck size={15}/>}
                {trustBusy ? 'Waiting for Windows…' : windowsTrust === 'trusted' ? 'Check Windows trust' : 'Trust on Windows'}
              </button>}
              {trustNotice && <p role="status">{trustNotice}</p>}
            </div>
            <div className="trust-option">
              <h3><Smartphone size={16}/> Android phone</h3>
              <p>Download to your phone, then choose <strong>Install a certificate → CA certificate</strong> in Android Settings. If Chrome blocks this page on your first visit, download from your laptop and transfer the file to your phone.</p>
              <a className="button secondary" href="/api/certificate" download><Download size={15}/> Download Android certificate</a>
            </div>
          </div>
          <details>
            <summary>Troubleshoot the connection <ChevronDown size={15}/></summary>
            <p>Use the server address shown on this page. Keep both devices on the same Wi-Fi and leave Local Connect running. For first-time Android setup, install the certificate before scanning a fresh QR code.</p>
          </details>
        </section>}
      </div>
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
