import {useEffect, useState, type FormEvent} from 'react'
import {ChevronDown, FolderCog, FolderOpen, HardDrive, Smartphone} from 'lucide-react'
import {api} from '../../shared/api'
import {archiveFolderName} from '../../shared/storage'
import {isBundledAndroidApp} from '../../../../android'
import type {useDeviceArchive} from './useDeviceArchive'

type HostStorage = {path: string; default_path: string; state: 'syncing' | 'ready' | 'error'; error: string}

export function LibraryStorage({owner, connected, device}: {
  owner: boolean; connected: boolean; device: ReturnType<typeof useDeviceArchive>
}) {
  const [host, setHost] = useState<HostStorage>()
  const [parent, setParent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const androidApp = isBundledAndroidApp()
  const status = owner ? (connected ? host?.state : 'waiting') : (androidApp ? 'ready' : device.state.status)
  const folder = owner ? host?.path : androidApp ? 'Dedicated app storage / ' + archiveFolderName : device.folder ?
    device.folder === archiveFolderName ? device.folder : device.folder + ' / ' + archiveFolderName :
    'Chrome storage / ' + archiveFolderName

  useEffect(() => {
    if (!owner || !connected) return
    const controller = new AbortController()
    const load = async () => {
      try {
        const value = await api<HostStorage>('/library/storage', 'GET', undefined, controller.signal)
        if (!controller.signal.aborted) setHost(value)
      } catch {
        if (!controller.signal.aborted) setError('Open Library on the host laptop to manage its folder.')
      }
    }
    void load()
    const timer = window.setInterval(load, 5000)
    return () => {controller.abort(); window.clearInterval(timer)}
  }, [owner, connected])

  async function saveWindowsFolder(next: string | null) {
    setBusy(true)
    setError('')
    try {
      setHost(await api<HostStorage>('/library/storage', 'PUT', {parent: next}))
      setParent('')
    } catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }

  function save(event: FormEvent) {
    event.preventDefault()
    if (parent.trim()) void saveWindowsFolder(parent.trim())
  }

  return <details className="library-storage">
    <summary>
      <span className="section-icon"><FolderCog size={20}/></span>
      <span className="library-storage-title"><strong>Library storage</strong><small>{folder ?? 'Windows laptop'}</small></span>
      <span className={'library-storage-status ' + (status ?? 'waiting')}>{status === 'ready' ? 'Up to date' : status === 'syncing' ? 'Saving…' :
        status === 'permission' ? 'Allow access' : status === 'error' ? 'Needs attention' : 'Waiting'}</span>
      <ChevronDown className="library-storage-chevron" size={16}/>
    </summary>
    <div className="library-storage-body">
      <div className="library-storage-location">
        <h2>{owner ? <HardDrive size={17}/> : <Smartphone size={17}/>} {owner ? 'Windows archive' : 'This device’s archive'}</h2>
        <p>{owner ? 'Local Transfer saves organized copies of chat and attachments here automatically.' :
          'Local Transfer saves organized copies here while this browser tab is open and connected.'}</p>
        {folder && <code>{folder}</code>}
        {owner ? <form onSubmit={save}>
          <label htmlFor="library-parent">Change folder</label>
          <div className="library-storage-actions">
            <input id="library-parent" value={parent} maxLength={1024} placeholder="D:\Transfers" disabled={!host || !connected || busy}
              onChange={event => setParent(event.target.value)}/>
            <button className="button primary" disabled={!parent.trim() || !connected || busy}>Save folder</button>
            <button type="button" className="button secondary" disabled={!connected || !host || host.path === host.default_path || busy}
              onClick={() => void saveWindowsFolder(null)}>Use default</button>
          </div>
          <p>Enter an existing folder. Local Transfer creates a <strong>{archiveFolderName}</strong> folder inside it.</p>
          {host && <p>Default <span>{host.default_path}</span></p>}
        </form> : androidApp ? (
          <p>Messages and media are saved permanently inside Local Transfer’s private app storage until you remove them. Use <strong>Save to gallery</strong> in the arrow menu to export photos or videos to your phone’s Gallery.</p>
        ) : <>
          <div className="library-storage-actions">
            {device.canChoose && <button className="button primary" onClick={() => void device.choose()}><FolderOpen size={16}/> Choose folder</button>}
            {device.folder && <button className="button secondary" onClick={() => void device.useDefault()}>Use default</button>}
            {status === 'permission' && device.canAllow && <button className="button secondary" onClick={() => void device.allow()}>Allow folder access</button>}
          </div>
          <p>{device.canChoose ? 'Choose a folder to see your saved copies in Android Files. Chrome may ask for access again.' :
            'This browser saves to private storage. Open Local Transfer in a current Chrome version to choose a visible folder.'}</p>
        </>}
        {(error || host?.error || device.state.message) && <p className="storage-error" role="status">{error || host?.error || device.state.message}</p>}
      </div>
      <div className="library-storage-structure">
        <h2>Folder layout</h2>
        <div><strong>Messages</strong><small>Year / Month / Daily chat JSON</small></div>
        <div><strong>Media</strong><small>Type / Year / Month / Day</small></div>
      </div>
    </div>
  </details>
}
