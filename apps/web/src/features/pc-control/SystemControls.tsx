import {useCallback, useEffect, useRef, useState} from 'react'
import {
  BatteryCharging,
  Clock,
  Cpu,
  HardDrive,
  LoaderCircle,
  Lock,
  MemoryStick,
  Moon,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  SkipBack,
  SkipForward,
  Square,
  Sun,
  Volume2,
  VolumeX,
} from 'lucide-react'
import {ConfirmDialog} from '../../shared/ConfirmDialog'
import {
  formatBytes,
  formatUptime,
  isPcPinLockedError,
  pcApi,
  type MediaKey,
  type PowerAction,
  type SystemStatus,
} from './pcApi'

export function SystemControls({
  powerEnabled,
  notify,
  onPinLocked,
}: {
  powerEnabled: boolean
  notify: (message: string) => void
  onPinLocked: () => void
}) {
  const [status, setStatus] = useState<SystemStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null)
  const [brightnessDraft, setBrightnessDraft] = useState<number | null>(null)
  const [confirmPower, setConfirmPower] = useState<PowerAction | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const draggingVol = useRef(false)
  const draggingBright = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const next = await pcApi.systemStatus()
      setStatus(next)
      setError('')
      if (!draggingVol.current && next.volume.supported && next.volume.level !== null) {
        setVolumeDraft(next.volume.level)
      }
      if (!draggingBright.current && next.brightness.supported && next.brightness.level !== null) {
        setBrightnessDraft(next.brightness.level)
      }
    } catch (err) {
      if (isPcPinLockedError(err)) {
        onPinLocked()
        return
      }
      setError((err as Error).message || 'Could not read system status')
    } finally {
      setLoading(false)
    }
  }, [onPinLocked])

  useEffect(() => {
    void refresh()
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, 5000)
    return () => window.clearInterval(interval)
  }, [refresh])

  async function applyVolume(body: {level?: number; muted?: boolean; toggle_mute?: boolean}) {
    try {
      const res = await pcApi.setVolume(body)
      setStatus(prev => prev ? {...prev, volume: res} : prev)
      if (res.level !== null) setVolumeDraft(res.level)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not change volume')
    }
  }

  async function applyBrightness(level: number) {
    try {
      const res = await pcApi.setBrightness(level)
      setStatus(prev => prev ? {...prev, brightness: res} : prev)
      if (res.level !== null) setBrightnessDraft(res.level)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not change brightness')
    }
  }

  async function triggerMediaKey(key: MediaKey) {
    setBusyAction('media-' + key)
    try {
      await pcApi.mediaKey(key)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not send media key')
    } finally {
      setBusyAction(null)
    }
  }

  async function runPower(action: PowerAction) {
    setBusyAction('power-' + action)
    try {
      const isDanger = action === 'restart' || action === 'shutdown'
      await pcApi.power(action, isDanger)
      const labelMap: Record<PowerAction, string> = {
        lock: 'Laptop locked',
        sleep: 'Laptop going to sleep',
        restart: 'Laptop will restart in 5 seconds',
        shutdown: 'Laptop will shut down in 5 seconds',
      }
      notify(labelMap[action])
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Power command failed')
    } finally {
      setBusyAction(null)
    }
  }

  if (loading && !status) {
    return (
      <div className="qe-section-scroll">
        <div className="fe-empty"><LoaderCircle className="spin" size={22}/> Loading system metrics…</div>
      </div>
    )
  }

  const powerPrompt: Record<PowerAction, {title: string; message: string; label: string; danger: boolean}> = {
    lock: {
      title: 'Lock laptop',
      message: 'Lock the Windows desktop immediately?',
      label: 'Lock',
      danger: false,
    },
    sleep: {
      title: 'Sleep laptop',
      message: 'Put the host laptop to sleep? Remote connections will pause until it wakes.',
      label: 'Sleep',
      danger: false,
    },
    restart: {
      title: 'Restart laptop',
      message: 'Restart the host laptop in 5 seconds? Save any open work first.',
      label: 'Restart',
      danger: true,
    },
    shutdown: {
      title: 'Shut down laptop',
      message: 'Shut down the host laptop in 5 seconds? You will need physical access to turn it back on.',
      label: 'Shut down',
      danger: true,
    },
  }

  return (
    <div className="qe-section-scroll">
      {error && <div className="pc-inline-alert danger" role="alert">{error}</div>}

      <section>
        <div className="qe-section-head">
          <h2>{status?.hostname ?? 'Host Laptop'}</h2>
          <button type="button" className="button secondary" onClick={() => void refresh()}>
            <RefreshCw size={15}/> Refresh
          </button>
        </div>

        {status && (
          <div className="sys-stats-grid">
            <div className="sys-stat-card">
              <div className="sys-stat-head"><span>CPU</span><Cpu size={16}/></div>
              <div className="sys-stat-value">{status.cpu_percent.toFixed(0)}%</div>
              <div className="sys-meter"><span style={{width: `${Math.min(100, status.cpu_percent)}%`}}/></div>
              <div className="sys-stat-sub">{status.cpu_count} logical cores</div>
            </div>

            <div className="sys-stat-card">
              <div className="sys-stat-head"><span>Memory</span><MemoryStick size={16}/></div>
              <div className="sys-stat-value">{status.ram_percent.toFixed(0)}%</div>
              <div className="sys-meter"><span style={{width: `${Math.min(100, status.ram_percent)}%`}}/></div>
              <div className="sys-stat-sub">{formatBytes(status.ram_used_bytes)} / {formatBytes(status.ram_total_bytes)}</div>
            </div>

            {status.battery && (
              <div className="sys-stat-card">
                <div className="sys-stat-head"><span>Battery</span><BatteryCharging size={16}/></div>
                <div className="sys-stat-value">{status.battery.percent.toFixed(0)}%</div>
                <div className="sys-meter"><span style={{width: `${Math.min(100, status.battery.percent)}%`}}/></div>
                <div className="sys-stat-sub">{status.battery.plugged ? 'Plugged in' : 'On battery'}</div>
              </div>
            )}

            <div className="sys-stat-card">
              <div className="sys-stat-head"><span>Uptime</span><Clock size={16}/></div>
              <div className="sys-stat-value">{formatUptime(status.uptime_seconds)}</div>
              <div className="sys-stat-sub">Route: {status.route === 'remote' ? 'Remote' : 'LAN'}</div>
            </div>
          </div>
        )}
      </section>

      {status && status.disks.length > 0 && (
        <section>
          <div className="qe-section-head"><h2>Storage</h2></div>
          <div className="sys-stats-grid">
            {status.disks.map(disk => (
              <div key={disk.path} className="sys-stat-card">
                <div className="sys-stat-head"><span>{disk.name}</span><HardDrive size={16}/></div>
                <div className="sys-stat-value">{disk.percent.toFixed(0)}%</div>
                <div className="sys-meter"><span style={{width: `${Math.min(100, disk.percent)}%`}}/></div>
                <div className="sys-stat-sub">{formatBytes(disk.free_bytes)} free of {formatBytes(disk.total_bytes)}</div>
              </div>
            ))}
          </div>
        </section>
      )}

      {!powerEnabled ? (
        <div className="pc-inline-alert">System volume, media, brightness, and power controls are disabled on the host laptop.</div>
      ) : (
        <>
          <section className="sys-control-card">
            <div className="qe-section-head" style={{marginBottom: 0}}>
              <h2>Audio & Media</h2>
            </div>

            {status?.volume.supported ? (
              <div className="sys-slider-row">
                <button
                  type="button"
                  className="icon-button"
                  aria-label={status.volume.muted ? 'Unmute laptop' : 'Mute laptop'}
                  onClick={() => void applyVolume({toggle_mute: true})}
                  style={{minWidth: 44, minHeight: 44}}
                >
                  {status.volume.muted ? <VolumeX size={20}/> : <Volume2 size={20}/>}
                </button>
                <input
                  type="range"
                  min={0}
                  max={100}
                  aria-label="Master volume"
                  value={volumeDraft ?? status.volume.level ?? 0}
                  onPointerDown={() => { draggingVol.current = true }}
                  onChange={event => setVolumeDraft(Number(event.target.value))}
                  onPointerUp={event => {
                    draggingVol.current = false
                    void applyVolume({level: Number((event.target as HTMLInputElement).value)})
                  }}
                  onKeyUp={event => {
                    void applyVolume({level: Number((event.target as HTMLInputElement).value)})
                  }}
                />
                <span className="sys-slider-value">{status.volume.muted ? 'Muted' : `${volumeDraft ?? status.volume.level ?? 0}%`}</span>
              </div>
            ) : (
              <small style={{color: 'var(--muted)'}}>Volume control is unavailable on this audio output.</small>
            )}

            <div className="sys-media-row">
              <button type="button" className="button secondary" disabled={busyAction !== null} onClick={() => void triggerMediaKey('prev')}>
                <SkipBack size={18}/><span>Prev</span>
              </button>
              <button type="button" className="button secondary" disabled={busyAction !== null} onClick={() => void triggerMediaKey('play_pause')}>
                <Play size={18}/><span>Play / Pause</span>
              </button>
              <button type="button" className="button secondary" disabled={busyAction !== null} onClick={() => void triggerMediaKey('next')}>
                <SkipForward size={18}/><span>Next</span>
              </button>
              <button type="button" className="button secondary" disabled={busyAction !== null} onClick={() => void triggerMediaKey('stop')}>
                <Square size={17}/><span>Stop</span>
              </button>
            </div>
          </section>

          {status?.brightness.supported && (
            <section className="sys-control-card">
              <div className="qe-section-head" style={{marginBottom: 0}}>
                <h2>Display Brightness</h2>
              </div>
              <div className="sys-slider-row">
                <Sun size={20} style={{color: 'var(--accent)', flex: 'none'}} aria-hidden="true"/>
                <input
                  type="range"
                  min={0}
                  max={100}
                  aria-label="Monitor brightness"
                  value={brightnessDraft ?? status.brightness.level ?? 50}
                  onPointerDown={() => { draggingBright.current = true }}
                  onChange={event => setBrightnessDraft(Number(event.target.value))}
                  onPointerUp={event => {
                    draggingBright.current = false
                    void applyBrightness(Number((event.target as HTMLInputElement).value))
                  }}
                  onKeyUp={event => {
                    void applyBrightness(Number((event.target as HTMLInputElement).value))
                  }}
                />
                <span className="sys-slider-value">{brightnessDraft ?? status.brightness.level ?? 0}%</span>
              </div>
            </section>
          )}

          <section className="sys-control-card">
            <div className="qe-section-head" style={{marginBottom: 0}}>
              <h2>Power Controls</h2>
            </div>
            <div className="sys-power-grid">
              <button type="button" className="sys-power-btn" disabled={busyAction !== null} onClick={() => setConfirmPower('lock')}>
                <Lock size={17}/> Lock
              </button>
              <button type="button" className="sys-power-btn" disabled={busyAction !== null} onClick={() => setConfirmPower('sleep')}>
                <Moon size={17}/> Sleep
              </button>
              <button type="button" className="sys-power-btn danger" disabled={busyAction !== null} onClick={() => setConfirmPower('restart')}>
                <RotateCcw size={17}/> Restart
              </button>
              <button type="button" className="sys-power-btn danger" disabled={busyAction !== null} onClick={() => setConfirmPower('shutdown')}>
                <Power size={17}/> Shut Down
              </button>
            </div>
          </section>
        </>
      )}

      <ConfirmDialog
        open={!!confirmPower}
        title={confirmPower ? powerPrompt[confirmPower].title : ''}
        message={confirmPower ? powerPrompt[confirmPower].message : ''}
        confirmLabel={confirmPower ? powerPrompt[confirmPower].label : 'Confirm'}
        danger={confirmPower ? powerPrompt[confirmPower].danger : false}
        onCancel={() => setConfirmPower(null)}
        onConfirm={() => {
          const action = confirmPower
          setConfirmPower(null)
          if (action) void runPower(action)
        }}
      />
    </div>
  )
}
