import {useEffect, useState} from 'react'
import {Laptop} from 'lucide-react'

type Settings = {packaged: boolean; explorer: boolean; startup: boolean; hotkey: string}
type Bridge = {desktop_settings: () => Promise<Settings>; configure_desktop: (name: string, value: boolean | string) => Promise<Settings>}
const getBridge = () => {
  const api = (window as Window & {pywebview?: {api?: Partial<Bridge>}}).pywebview?.api
  return typeof api?.desktop_settings === 'function' && typeof api.configure_desktop === 'function'
    ? api as Bridge : undefined
}

export function WindowsSettings() {
  const [settings, setSettings] = useState<Settings>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    function load() { void getBridge()?.desktop_settings().then(setSettings).catch(() => {}) }
    load()
    window.addEventListener('pywebviewready', load)
    return () => window.removeEventListener('pywebviewready', load)
  }, [])
  if (!settings) return null

  async function toggle(name: string, value: boolean | string) {
    const bridge = getBridge()
    if (!bridge || busy) return
    setBusy(true)
    setError('')
    try { setSettings(await bridge.configure_desktop(name, value)) }
    catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }

  return <section className="panel desktop-settings">
    <div className="panel-heading"><span className="section-icon"><Laptop size={19}/></span>
      <div><h2>Windows shortcuts</h2><p>Send to your default phone from Explorer or the clipboard.</p></div></div>
    <div className="desktop-settings-list">
      <label className="desktop-setting-item"><span>Explorer Send to → My phone</span><input type="checkbox" disabled={busy || !settings.packaged}
        checked={settings.explorer} onChange={event => void toggle('explorer', event.target.checked)}/></label>
      <label className="desktop-setting-item"><span>Start with Windows</span><input type="checkbox" disabled={busy || !settings.packaged}
        checked={settings.startup} onChange={event => void toggle('startup', event.target.checked)}/></label>
      <label className="desktop-setting-item"><span>Send clipboard hotkey</span><select value={settings.hotkey} disabled={busy}
        onChange={event => void toggle('hotkey', event.target.value)}>
        <option value="">Off</option>
        <option value="L">Alt + L</option>
        <option value="T">Alt + T</option>
        <option value="CS_L">Ctrl + Shift + L</option>
        <option value="CS_T">Ctrl + Shift + T</option>
      </select></label>
    </div>
    {error && <p className="desktop-settings-error" role="status">{error}</p>}
  </section>
}
