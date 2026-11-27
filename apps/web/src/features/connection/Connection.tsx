import {useEffect, useState} from 'react'
import {ArrowUpRight, Laptop, LoaderCircle, QrCode, RefreshCw, ShieldCheck, Smartphone, Wifi} from 'lucide-react'
import QRCode from 'qrcode'
import {api, sizeLabel, type Session} from '../../shared/api'

type Pair = {url: string; expires_at: string}
type Device = {id: string; name: string; paired_at: string; revoked_at: string | null}
type Host = {origin: string; free_bytes: number}
type Props = {session: Session | null; connected: boolean; notice: string; retry: () => void; onChat?: () => void}

export function Connection({session, connected, notice, retry, onChat}: Props) {
  const [devices, setDevices] = useState<Device[]>([])
  const [host, setHost] = useState<Host>()
  const [qr, setQr] = useState<{src: string; expires: number}>()
  const [now, setNow] = useState(Date.now())
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const owner = !!session?.is_owner
  async function load() {
    const [details, list] = await Promise.all([api<Host>('/host'), api<Device[]>('/devices')])
    setDevices(list)
    setHost(details)
  }
  async function newCode() {
    setBusy(true)
    setStatus('')
    try {
      const code = await api<Pair>('/pairings', 'POST')
      setQr({src: await QRCode.toDataURL(code.url, {margin: 2, width: 276, color: {dark: '#162523', light: '#ffffff'}}), expires: Date.parse(code.expires_at)})
      setNow(Date.now())
    } catch (error) { setStatus((error as Error).message) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    if (owner && connected) {
      void load().catch(error => setStatus(error.message))
      void newCode()
      const interval = window.setInterval(() => {
        setNow(Date.now())
        void api<Device[]>('/devices').then(setDevices).catch(() => {})
      }, 3000)
      return () => window.clearInterval(interval)
    }
  }, [owner, connected])
  const seconds = qr ? Math.max(0, Math.ceil((qr.expires - now) / 1000)) : 0
  return <div className="connection-page">
    <div className="section-kicker"><Wifi size={15}/> Local network</div>
    <h1>{owner ? 'Connect your devices' : connected ? 'You’re connected' : 'Connect to your laptop'}</h1>
    <p className="section-description">{owner ? 'Pair your Android phone to send files and messages over your Wi-Fi.' :
      session ? 'Your phone reconnects automatically when your laptop is hosting on the same network.' : 'Open Local Transfer on your laptop and scan its QR code with your phone’s Camera app.'}</p>
    <div className="connection-grid">
      {owner ? <>
        <section className="panel qr-panel">
          <div className="panel-heading"><QrCode size={20}/><h2>Pair an Android phone</h2></div>
          <div className="qr-frame">{qr && seconds > 0 ? <img src={qr.src} alt="Scan this QR code to pair your Android phone"/> : busy ? <LoaderCircle className="spin" size={30}/> : <QrCode size={62}/>}</div>
          <p>{seconds ? 'Code expires in ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') : 'Generate a new code to pair a device.'}</p>
          <button className="button secondary" onClick={() => void newCode()} disabled={busy}><RefreshCw size={15}/> New QR code</button>
          <a className="text-link" href="/api/host/certificate" download>Download Android trust certificate <ArrowUpRight size={14}/></a>
        </section>
        <section className="panel host-panel">
          <div className="panel-heading"><Laptop size={21}/><h2>Host laptop</h2></div>
          <div className="host-row"><span>Server address</span><strong>{host?.origin ?? location.origin}</strong></div>
          <div className="host-row"><span>Library space available</span><strong>{host ? sizeLabel(host.free_bytes) : '—'}</strong></div>
          <div className="host-row"><span>Access</span><strong>Private Wi-Fi · HTTPS</strong></div>
          <div className="panel-heading devices-heading"><Smartphone size={19}/><h2>Paired devices</h2></div>
          {devices.filter(device => !device.revoked_at).length === 0 && <p className="helper">No phones paired yet.</p>}
          {devices.filter(device => !device.revoked_at).map(device => <div className="device-row" key={device.id}>
            <div><strong>{device.name}</strong><small>{new Date(device.paired_at).toLocaleDateString()}</small></div>
            <button className="button quiet" onClick={async () => {
              if (!confirm('Disconnect this phone? It will need to scan a new QR code.')) return
              try { await api('/devices/' + device.id, 'DELETE'); await load() } catch (error) { setStatus((error as Error).message) }
            }}>Revoke</button>
          </div>)}
        </section>
      </> : <section className="panel guest-panel">
        <div className="guest-symbol">{connected ? <ShieldCheck size={31}/> : <QrCode size={31}/>}</div>
        <h2>{connected ? session?.name : session ? 'Laptop is offline' : 'Scan the code on your laptop'}</h2>
        <p>{connected ? 'Paired until ' + new Date(session!.expires_at).toLocaleDateString() : 'Keep both devices on the same Wi-Fi. Make sure the laptop is awake and Local Transfer is running.'}</p>
        {connected ? <button className="button primary" onClick={onChat}>Open chat <ArrowUpRight size={15}/></button> :
          <button className="button secondary" onClick={retry}><RefreshCw size={15}/> Try again</button>}
      </section>}
    </div>
    {(notice || status) && <p className="notice" role="status">{notice || status}</p>}
  </div>
}
