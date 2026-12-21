import {useCallback, useEffect, useState} from 'react'
import {
  CheckCircle2,
  KeyRound,
  LoaderCircle,
  LogOut,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  XCircle,
} from 'lucide-react'
import {ConfirmDialog} from '../../shared/ConfirmDialog'
import {
  formatDateTime,
  pcApi,
  type PcAuditEntry,
  type PcSession,
  type PcSettings,
  type PinnedApp,
} from './pcApi'

const FEATURE_TOGGLES: {key: keyof Pick<
  PcSettings,
  'enabled_files' | 'enabled_apps' | 'enabled_power' | 'enabled_media_stream' | 'enabled_live_screen' | 'enabled_screen_audio' | 'require_mobile_pin'
>; label: string; hint: string}[] = [
  {key: 'enabled_files', label: 'File Explorer', hint: 'Browse, upload, download, rename, move, copy, and recycle files.'},
  {key: 'enabled_apps', label: 'App Launcher & Windows', hint: 'Launch pinned or Start Menu apps and manage open windows.'},
  {key: 'enabled_power', label: 'System & Power Controls', hint: 'Volume, media keys, brightness, lock, sleep, restart, shutdown.'},
  {key: 'enabled_media_stream', label: 'Media Streaming', hint: 'Stream audio/video to phones with HTTP Range tickets.'},
  {key: 'enabled_live_screen', label: 'Live Screen (Phase 4)', hint: 'Reserve toggle for upcoming WebRTC desktop streaming.'},
  {key: 'enabled_screen_audio', label: 'Screen Audio (Phase 4)', hint: 'Include laptop audio once Live Screen ships.'},
  {key: 'require_mobile_pin', label: 'Require Mobile PIN', hint: 'Require non-owner phones to unlock with your PIN before control.'},
]

export function PcControlHostSettings({
  notify,
  onSettingsChanged,
}: {
  notify: (message: string) => void
  onSettingsChanged?: () => void
}) {
  const [settings, setSettings] = useState<PcSettings | null>(null)
  const [drivesText, setDrivesText] = useState('')
  const [pinInput, setPinInput] = useState('')
  const [sessions, setSessions] = useState<PcSession[]>([])
  const [audit, setAudit] = useState<PcAuditEntry[]>([])
  const [pinned, setPinned] = useState<PinnedApp[]>([])
  const [appName, setAppName] = useState('')
  const [appExe, setAppExe] = useState('')
  const [appArgs, setAppArgs] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [confirmKillSwitch, setConfirmKillSwitch] = useState(false)
  const [error, setError] = useState('')

  const loadAll = useCallback(async () => {
    setError('')
    try {
      const [s, activeSessions, auditRows, pinnedRows] = await Promise.all([
        pcApi.settings(),
        pcApi.sessions(),
        pcApi.audit(30),
        pcApi.pinnedApps().catch(() => [] as PinnedApp[]),
      ])
      setSettings(s)
      setDrivesText((s.allowed_drives ?? []).join('\n'))
      setSessions(activeSessions)
      setAudit(auditRows)
      setPinned(pinnedRows)
    } catch (err) {
      setError((err as Error).message || 'Could not load PC Control host settings')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  async function toggleSetting(key: typeof FEATURE_TOGGLES[number]['key'], value: boolean) {
    if (!settings || busy) return
    setBusy(true)
    try {
      const next = await pcApi.updateSettings({[key]: value})
      setSettings(next)
      onSettingsChanged?.()
    } catch (err) {
      notify((err as Error).message || 'Could not update setting')
    } finally {
      setBusy(false)
    }
  }

  async function saveAllowedDrives(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    const list = drivesText.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    setBusy(true)
    try {
      const next = await pcApi.updateSettings({allowed_drives: list})
      setSettings(next)
      setDrivesText(next.allowed_drives.join('\n'))
      notify('Updated allowed drives and folders')
      onSettingsChanged?.()
    } catch (err) {
      notify((err as Error).message || 'Invalid drive or folder path')
    } finally {
      setBusy(false)
    }
  }

  async function submitPin(pin: string | null) {
    setBusy(true)
    try {
      const res = await pcApi.setPin(pin)
      setSettings(prev => prev ? {...prev, has_pin: res.has_pin} : prev)
      setPinInput('')
      notify(res.has_pin ? 'PC Control PIN saved. Mobile devices must re-unlock.' : 'PC Control PIN cleared.')
      onSettingsChanged?.()
    } catch (err) {
      notify((err as Error).message || 'Could not update PIN')
    } finally {
      setBusy(false)
    }
  }

  async function disconnectAll() {
    setBusy(true)
    try {
      const res = await pcApi.disconnectAll()
      notify(`Disconnected ${res.disconnected} active session(s)`)
      void loadAll()
    } catch (err) {
      notify((err as Error).message || 'Could not disconnect sessions')
    } finally {
      setBusy(false)
    }
  }

  async function addCustomApp(event: React.FormEvent) {
    event.preventDefault()
    if (!appExe.trim() || busy) return
    setBusy(true)
    try {
      const created = await pcApi.pinCustomApp(appName.trim(), appExe.trim(), appArgs.trim())
      setPinned(prev => [...prev, created])
      setAppName('')
      setAppExe('')
      setAppArgs('')
      notify(`Pinned ${created.name}`)
    } catch (err) {
      notify((err as Error).message || 'Could not pin executable')
    } finally {
      setBusy(false)
    }
  }

  async function removePinned(id: string) {
    setBusy(true)
    try {
      await pcApi.unpinApp(id)
      setPinned(prev => prev.filter(item => item.id !== id))
      notify('Removed pinned app')
    } catch (err) {
      notify((err as Error).message || 'Could not remove pinned app')
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <div className="panel" style={{display: 'flex', alignItems: 'center', gap: 10}}>
        <LoaderCircle className="spin" size={18}/> Loading host settings…
      </div>
    )
  }

  return (
    <section className="pc-owner-grid" aria-label="Host PC Control console">
      {error && <div className="pc-inline-alert danger pc-owner-full" role="alert">{error}</div>}

      <div className="panel">
        <div className="panel-heading">
          <span className="section-icon"><Shield size={19}/></span>
          <div>
            <h2>Host Access Controls</h2>
            <p>Choose which capabilities paired phones can use on this laptop.</p>
          </div>
        </div>
        {settings && (
          <div className="pc-toggle-list">
            {FEATURE_TOGGLES.map(item => (
              <label key={item.key} className="pc-toggle-row">
                <span style={{display: 'flex', flexDirection: 'column', gap: 2}}>
                  <strong style={{fontSize: 13.5}}>{item.label}</strong>
                  <small style={{color: 'var(--muted)', fontSize: 12}}>{item.hint}</small>
                </span>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={Boolean(settings[item.key])}
                  onChange={event => void toggleSetting(item.key, event.target.checked)}
                />
              </label>
            ))}
          </div>
        )}
      </div>

      <div style={{display: 'flex', flexDirection: 'column', gap: 14}}>
        <form className="panel" onSubmit={event => { event.preventDefault(); if (pinInput.trim()) void submitPin(pinInput.trim()) }}>
          <div className="panel-heading">
            <span className="section-icon"><KeyRound size={19}/></span>
            <div>
              <h2>Mobile Control PIN</h2>
              <p>{settings?.has_pin ? 'A PIN is configured (scrypt hashed).' : 'No PIN configured yet.'}</p>
            </div>
          </div>
          <div className="pc-field" style={{marginTop: 12}}>
            <label htmlFor="pc-owner-pin">New PIN (4 to 12 digits or characters)</label>
            <input
              id="pc-owner-pin"
              type="password"
              autoComplete="new-password"
              maxLength={12}
              value={pinInput}
              onChange={event => setPinInput(event.target.value)}
              placeholder="Enter new PIN"
            />
          </div>
          <div style={{display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap'}}>
            <button type="submit" className="button primary" disabled={busy || !pinInput.trim()}>
              {settings?.has_pin ? 'Update PIN' : 'Set PIN'}
            </button>
            {settings?.has_pin && (
              <button type="button" className="button quiet" disabled={busy} onClick={() => void submitPin(null)}>
                Clear PIN
              </button>
            )}
          </div>
        </form>

        <form className="panel" onSubmit={saveAllowedDrives}>
          <div className="panel-heading">
            <div>
              <h2>Allowed Drives & Folders</h2>
              <p>Leave blank to allow all local drives. Enter one absolute path per line.</p>
            </div>
          </div>
          <div className="pc-field" style={{marginTop: 10}}>
            <textarea
              rows={3}
              value={drivesText}
              onChange={event => setDrivesText(event.target.value)}
              placeholder={'C:\\\nD:\\Media'}
              style={{fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 13}}
            />
          </div>
          <div style={{marginTop: 10}}>
            <button type="submit" className="button secondary" disabled={busy}>Save allowed paths</button>
          </div>
        </form>
      </div>

      <div className="panel">
        <div className="panel-heading" style={{justifyContent: 'space-between', width: '100%'}}>
          <div>
            <h2>Active Remote Sessions</h2>
            <p>{sessions.length} connected</p>
          </div>
          <div style={{display: 'flex', gap: 6}}>
            <button type="button" className="icon-button" aria-label="Refresh sessions" onClick={() => void loadAll()}>
              <RefreshCw size={16}/>
            </button>
            <button type="button" className="button quiet" disabled={busy} onClick={() => setConfirmKillSwitch(true)}>
              <LogOut size={15}/> Disconnect All
            </button>
          </div>
        </div>
        <div style={{marginTop: 10}}>
          {sessions.length === 0 ? (
            <p className="helper" style={{margin: '8px 0 0'}}>No active remote sessions right now.</p>
          ) : (
            sessions.map(sess => (
              <div key={sess.id} className="pc-session-row">
                <div>
                  <strong>{sess.device_name || 'Paired device'}</strong>
                  <small>{sess.mode === 'quick_explore' ? 'Quick Explore' : 'Live Screen'} · {sess.route === 'remote' ? 'Remote' : 'LAN'}</small>
                </div>
                <small style={{color: 'var(--muted)'}}>{formatDateTime(sess.last_seen_at)}</small>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-heading">
          <div>
            <h2>Pinned Apps Manager</h2>
            <p>Allow-list safe .exe or .lnk shortcuts for one-tap mobile launch.</p>
          </div>
        </div>
        <form onSubmit={addCustomApp} style={{display: 'grid', gap: 8, marginTop: 12}}>
          <div style={{display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8}}>
            <input
              type="text"
              placeholder="Display name"
              value={appName}
              onChange={e => setAppName(e.target.value)}
              style={{minHeight: 40, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--line-strong)', background: 'var(--paper)'}}
            />
            <input
              type="text"
              placeholder="Optional arguments"
              value={appArgs}
              onChange={e => setAppArgs(e.target.value)}
              style={{minHeight: 40, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--line-strong)', background: 'var(--paper)'}}
            />
          </div>
          <div style={{display: 'flex', gap: 8}}>
            <input
              type="text"
              placeholder="C:\Program Files\App\app.exe"
              value={appExe}
              onChange={e => setAppExe(e.target.value)}
              style={{flex: 1, minHeight: 40, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--line-strong)', background: 'var(--paper)'}}
            />
            <button type="submit" className="button secondary" disabled={busy || !appExe.trim()}>
              <Plus size={15}/> Pin
            </button>
          </div>
        </form>
        <div style={{marginTop: 10}}>
          {pinned.length === 0 ? (
            <p className="helper" style={{margin: '8px 0 0'}}>No pinned apps yet.</p>
          ) : (
            pinned.map(app => (
              <div key={app.id} className="pc-session-row">
                <div style={{minWidth: 0}}>
                  <strong>{app.name}</strong>
                  <small style={{overflowWrap: 'anywhere'}}>{app.exe_path}</small>
                </div>
                <button type="button" className="icon-button" aria-label={'Remove ' + app.name} onClick={() => void removePinned(app.id)}>
                  <Trash2 size={16}/>
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="panel pc-owner-full">
        <div className="panel-heading" style={{justifyContent: 'space-between', width: '100%'}}>
          <div>
            <h2>Recent Audit Log</h2>
            <p>Append-only history of remote control actions.</p>
          </div>
          <button type="button" className="icon-button" aria-label="Refresh audit log" onClick={() => void loadAll()}>
            <RefreshCw size={16}/>
          </button>
        </div>
        {audit.length === 0 ? (
          <p className="helper" style={{margin: '12px 0 0'}}>No remote actions recorded yet.</p>
        ) : (
          <div className="pc-audit-table-wrap">
            <table className="pc-audit-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Device</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {audit.map(entry => (
                  <tr key={entry.id}>
                    <td style={{whiteSpace: 'nowrap'}}>{formatDateTime(entry.created_at)}</td>
                    <td>{entry.device_name || 'Unknown'}</td>
                    <td style={{fontFamily: 'ui-monospace, Consolas, monospace'}}>{entry.action}</td>
                    <td style={{maxWidth: 260, overflowWrap: 'anywhere'}}>{entry.target || entry.detail || '--'}</td>
                    <td>
                      <span className={'pc-audit-pill ' + (entry.ok ? 'ok' : 'fail')}>
                        {entry.ok ? <CheckCircle2 size={12} style={{marginRight: 4}}/> : <XCircle size={12} style={{marginRight: 4}}/>}
                        {entry.ok ? 'OK' : 'Denied'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmKillSwitch}
        title="Disconnect all sessions"
        message="End all active PC Control sessions, revoke active media stream tickets, and require mobile devices to re-enter the PIN?"
        confirmLabel="Disconnect All"
        danger
        onCancel={() => setConfirmKillSwitch(false)}
        onConfirm={() => {
          setConfirmKillSwitch(false)
          void disconnectAll()
        }}
      />
    </section>
  )
}
