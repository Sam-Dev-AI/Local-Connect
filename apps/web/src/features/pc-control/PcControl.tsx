import {useCallback, useEffect, useState} from 'react'
import {AnimatePresence} from 'framer-motion'
import {
  Check,
  FolderOpen,
  LoaderCircle,
  Lock,
  Monitor,
  MonitorSmartphone,
  RefreshCw,
} from 'lucide-react'
import {type Session} from '../../shared/api'
import {nativeBridge, type RouteKind} from '../../../../android'
import {isPcPinLockedError, pcApi, type PcMode, type PcSession, type PcStatus} from './pcApi'
import {clearPcSessionCache} from './pcSessionCache'
import {PcControlHostSettings} from './PcControlHostSettings'
import {PinUnlockModal} from './PinUnlockModal'
import {QuickExplore} from './QuickExplore'
import './pcControl.css'

export function PcControl({
  session,
  connected,
  route,
  rttMs,
  active,
  notify,
}: {
  session: Session
  connected: boolean
  route?: RouteKind
  rttMs?: number | null
  active: boolean
  notify: (message: string) => void
}) {
  const [status, setStatus] = useState<PcStatus | null>(null)
  const [selectedMode, setSelectedMode] = useState<PcMode>('quick_explore')
  const [loading, setLoading] = useState(true)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState('')
  const [activeSession, setActiveSession] = useState<PcSession | null>(null)
  const [pinModalOpen, setPinModalOpen] = useState(false)
  const [pendingConnect, setPendingConnect] = useState(false)
  const [ownerTab, setOwnerTab] = useState<'hub' | 'settings'>(session.is_owner ? 'settings' : 'hub')

  const loadStatus = useCallback(async () => {
    if (!connected) {
      setLoading(false)
      return
    }
    try {
      const next = await pcApi.status()
      setStatus(next)
      setError('')
    } catch (err) {
      setError((err as Error).message || 'Could not reach PC Control status')
    } finally {
      setLoading(false)
    }
  }, [connected])

  useEffect(() => {
    if (active) void loadStatus()
  }, [active, loadStatus])

  const startConnection = useCallback(async (mode: PcMode) => {
    if (!connected) {
      notify('Connect to your laptop first')
      return
    }
    if (mode === 'live_screen') {
      notify('Live Screen is planned for Phase 4.')
      return
    }
    if (status?.require_mobile_pin && !status.pin_unlocked && !session.is_owner) {
      setPendingConnect(true)
      setPinModalOpen(true)
      return
    }
    setConnecting(true)
    setError('')
    try {
      clearPcSessionCache()
      const created = await pcApi.connect(mode)
      setActiveSession(created)
    } catch (err) {
      if (isPcPinLockedError(err)) {
        setPendingConnect(true)
        setPinModalOpen(true)
        return
      }
      const message = (err as Error).message || 'Could not connect to laptop'
      setError(message)
      notify(message)
    } finally {
      setConnecting(false)
    }
  }, [connected, status, session.is_owner, notify])

  const handleDisconnect = useCallback((reason?: string) => {
    const current = activeSession
    // Immediately tear down Mode 1 state, abort in-flight requests, and free session RAM cache
    clearPcSessionCache()
    setActiveSession(null)
    if (current) {
      // Immediately terminate the headless Mode 1 session on the host (leaves main app session untouched)
      void pcApi.disconnect(current.id).catch(() => {})
    }
    if (reason) notify(reason)
  }, [activeSession, notify])

  const handlePinLocked = useCallback(() => {
    clearPcSessionCache()
    setActiveSession(null)
    setStatus(prev => (prev ? {...prev, pin_unlocked: false} : prev))
    setPinModalOpen(true)
  }, [])

  const handlePinUnlocked = useCallback(() => {
    setPinModalOpen(false)
    setStatus(prev => (prev ? {...prev, pin_unlocked: true} : prev))
    notify('PC Control unlocked')
    if (pendingConnect) {
      setPendingConnect(false)
      clearPcSessionCache()
      void pcApi.connect(selectedMode)
        .then(created => setActiveSession(created))
        .catch(err => notify((err as Error).message || 'Could not connect'))
    } else {
      void loadStatus()
    }
  }, [pendingConnect, selectedMode, notify, loadStatus])

  function recheckRoute() {
    const bridge = nativeBridge()
    if (bridge?.raceRoute) {
      bridge.raceRoute()
      notify('Checking route…')
    }
    void loadStatus()
  }

  const effectiveRoute = connected ? (route === 'remote' || status?.route === 'remote' ? 'remote' : 'lan') : 'offline'
  const routeText = effectiveRoute === 'lan' ? 'LAN' : effectiveRoute === 'remote' ? 'Remote' : 'Offline'
  const rttText = connected && rttMs !== null && rttMs !== undefined ? ` · ${rttMs} ms` : ''
  const quickReady = status?.modes.quick_explore.ready ?? false
  const pinLocked = Boolean(status?.require_mobile_pin && !status.pin_unlocked && !session.is_owner)

  return (
    <div className="pc-page">
      <div className="pc-hub-content">
        <header className="pc-hub-header">
          <div className="pc-hub-heading-text">
            <div className="section-kicker"><MonitorSmartphone size={14}/> PC Control</div>
            <h1>{session.is_owner ? 'Host Settings' : 'Select mode'}</h1>
          </div>
          <div className="pc-route-bar">
            {pinLocked && connected && (
              <button type="button" className="button secondary pc-square-btn" onClick={() => { setPendingConnect(false); setPinModalOpen(true) }}>
                <Lock size={14}/> Unlock PIN
              </button>
            )}
            <span className={'pc-route-tag ' + effectiveRoute}>
              <span className="host-status-dot" aria-hidden="true"/>
              {routeText}{rttText}
            </span>
            <button type="button" className="button secondary pc-square-btn" onClick={recheckRoute} aria-label="Recheck route">
              <RefreshCw size={14}/>
            </button>
          </div>
        </header>

        {session.is_owner && (
          <div className="pc-owner-tabs" role="tablist" aria-label="PC Control view">
            <button
              type="button"
              role="tab"
              aria-selected={ownerTab === 'settings'}
              className={'pc-tab-square' + (ownerTab === 'settings' ? ' active' : '')}
              onClick={() => setOwnerTab('settings')}
            >
              Host Settings
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={ownerTab === 'hub'}
              className={'pc-tab-square' + (ownerTab === 'hub' ? ' active' : '')}
              onClick={() => setOwnerTab('hub')}
            >
              Quick Explore
            </button>
          </div>
        )}

        {session.is_owner && ownerTab === 'settings' ? (
          <PcControlHostSettings notify={notify} onSettingsChanged={() => void loadStatus()}/>
        ) : (
          <div className="pc-hub-body">
            {!connected && (
              <div className="pc-inline-alert" role="status">
                Host laptop is offline. Connect over Wi-Fi or Remote Tailscale.
              </div>
            )}

            {error && <div className="pc-inline-alert danger" role="alert">{error}</div>}

            <div className="pc-mode-grid" role="radiogroup" aria-label="Connection mode">
              <button
                type="button"
                role="radio"
                aria-checked={selectedMode === 'quick_explore'}
                className={'pc-mode-card' + (selectedMode === 'quick_explore' ? ' selected' : '')}
                onClick={() => setSelectedMode('quick_explore')}
              >
                <span className="pc-mode-icon"><FolderOpen size={20}/></span>
                <div className="pc-mode-copy">
                  <div className="pc-mode-title-row">
                    <h2>Quick Explore</h2>
                    <span className="pc-mode-state">{quickReady ? 'Ready' : 'Off'}</span>
                  </div>
                  <p>Files, apps, system controls, and media.</p>
                </div>
                <span className="pc-mode-check" aria-hidden="true"><Check size={13}/></span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={selectedMode === 'live_screen'}
                className={'pc-mode-card' + (selectedMode === 'live_screen' ? ' selected' : '')}
                onClick={() => setSelectedMode('live_screen')}
              >
                <span className="pc-mode-icon"><Monitor size={20}/></span>
                <div className="pc-mode-copy">
                  <div className="pc-mode-title-row">
                    <h2>Live Screen</h2>
                    <span className="pc-mode-state muted">Phase 4</span>
                  </div>
                  <p>Remote desktop stream.</p>
                </div>
                <span className="pc-mode-check" aria-hidden="true"><Check size={13}/></span>
              </button>
            </div>

            <div className="pc-hub-cta-row">
              <button
                type="button"
                className="button primary pc-connect-btn"
                disabled={connecting || !connected || (selectedMode === 'quick_explore' && !quickReady && !loading)}
                onClick={() => void startConnection(selectedMode)}
              >
                {connecting
                  ? <LoaderCircle className="spin" size={17}/>
                  : selectedMode === 'quick_explore'
                    ? <FolderOpen size={17}/>
                    : <Monitor size={17}/>}
                {selectedMode === 'quick_explore' ? 'Connect' : 'Coming in Phase 4'}
              </button>
            </div>
          </div>
        )}
      </div>

      <AnimatePresence>
        {activeSession && status && (
          <QuickExplore
            session={activeSession}
            hostname={status.hostname}
            features={status.features}
            route={route}
            rttMs={rttMs}
            onDisconnect={reason => handleDisconnect(reason)}
            onPinLocked={handlePinLocked}
            notify={notify}
          />
        )}
      </AnimatePresence>

      <PinUnlockModal
        open={pinModalOpen}
        onUnlocked={handlePinUnlocked}
        onClose={() => { setPinModalOpen(false); setPendingConnect(false) }}
      />
    </div>
  )
}
