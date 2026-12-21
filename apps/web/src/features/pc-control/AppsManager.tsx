import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {
  AppWindow,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  Search,
  SquareX,
  Trash2,
  X,
} from 'lucide-react'
import {ConfirmDialog} from '../../shared/ConfirmDialog'
import {
  isPcPinLockedError,
  pcApi,
  type CatalogApp,
  type PinnedApp,
  type RunningWindow,
  type WindowAction,
} from './pcApi'
import {
  getCachedCatalog,
  getCachedIcon,
  getCachedPinned,
  getCachedWindows,
  isIconMiss,
  mergeCachedIcons,
  setCachedCatalog,
  setCachedPinned,
  setCachedWindows,
} from './pcSessionCache'

function AppIcon({iconKey, name, version}: {iconKey: string; name: string; version: number}) {
  void version
  const src = getCachedIcon(iconKey)
  if (!src) return <AppWindow size={20} aria-hidden="true"/>
  return <img src={src} alt={name} decoding="async" draggable={false}/>
}

export function AppsManager({
  enabled,
  notify,
  onPinLocked,
}: {
  enabled: boolean
  notify: (message: string) => void
  onPinLocked: () => void
}) {
  const [pinned, setPinned] = useState<PinnedApp[]>(() => getCachedPinned() ?? [])
  const [catalog, setCatalog] = useState<CatalogApp[]>(() => getCachedCatalog() ?? [])
  const [windows, setWindows] = useState<RunningWindow[]>(() => getCachedWindows() ?? [])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(() => !getCachedPinned() && !getCachedCatalog())
  const [refreshing, setRefreshing] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [killTarget, setKillTarget] = useState<RunningWindow | null>(null)
  const [error, setError] = useState('')
  const [iconVersion, setIconVersion] = useState(0)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  const hydrateIcons = useCallback(async (
    pinnedList: PinnedApp[],
    windowList: RunningWindow[],
    catalogList: CatalogApp[],
  ) => {
    const needPinned = pinnedList.map(a => a.id).filter(id => !getCachedIcon(`p:${id}`) && !isIconMiss(`p:${id}`))
    const needPids = [...new Set(windowList.map(w => w.pid))]
      .filter(pid => pid > 4 && !getCachedIcon(`w:${pid}`) && !isIconMiss(`w:${pid}`))
    const needCatalog = catalogList.map(a => a.id).filter(id => !getCachedIcon(`c:${id}`) && !isIconMiss(`c:${id}`))

    // Fast path: fetch pinned + running window icons first in one tiny batch
    if (needPinned.length || needPids.length) {
      const reqKeys = [
        ...needPinned.map(id => `p:${id}`),
        ...needPids.map(pid => `w:${pid}`),
      ]
      try {
        const res = await pcApi.batchIcons({pinned_ids: needPinned, pids: needPids})
        mergeCachedIcons(res.icons, reqKeys)
        if (aliveRef.current) setIconVersion(v => v + 1)
      } catch {}
    }

    // Fetch catalog icons in one compact chunked WebP batch (40 per batch for smooth low-bandwidth streaming)
    const CHUNK = 40
    for (let i = 0; i < needCatalog.length; i += CHUNK) {
      if (!aliveRef.current) return
      const slice = needCatalog.slice(i, i + CHUNK)
      try {
        const res = await pcApi.batchIcons({catalog_ids: slice})
        mergeCachedIcons(res.icons, slice.map(id => `c:${id}`))
        if (aliveRef.current) setIconVersion(v => v + 1)
      } catch {
        break
      }
    }
  }, [])

  const loadAll = useCallback(async (refreshCatalog = false) => {
    if (!enabled) {
      setLoading(false)
      return
    }
    setError('')
    try {
      // Load pinned + running windows immediately (fast!), and catalog in parallel
      const pinnedPromise = pcApi.pinnedApps().then(list => {
        setCachedPinned(list)
        if (aliveRef.current) setPinned(list)
        return list
      })
      const windowsPromise = pcApi.runningWindows().then(res => {
        setCachedWindows(res.windows)
        if (aliveRef.current) setWindows(res.windows)
        return res.windows
      })
      const catalogPromise = pcApi.catalog('', refreshCatalog).then(res => {
        setCachedCatalog(res.items)
        if (aliveRef.current) setCatalog(res.items)
        return res.items
      })

      const [pinnedList, windowList] = await Promise.all([pinnedPromise, windowsPromise])
      if (aliveRef.current) setLoading(false)
      void hydrateIcons(pinnedList, windowList, [])
      const catalogList = await catalogPromise
      void hydrateIcons(pinnedList, windowList, catalogList)
    } catch (err) {
      if (isPcPinLockedError(err)) {
        onPinLocked()
        return
      }
      if (!getCachedPinned() && !getCachedCatalog()) {
        setError((err as Error).message || 'Could not load applications')
      } else {
        setError('Offline — showing cached apps')
      }
    } finally {
      if (aliveRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [enabled, onPinLocked, hydrateIcons])

  useEffect(() => {
    void loadAll(false)
    const onOnline = () => { void loadAll(false) }
    window.addEventListener('online', onOnline)
    window.addEventListener('lt:route-change', onOnline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('lt:route-change', onOnline)
    }
  }, [loadAll])

  const filteredCatalog = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return catalog
    return catalog.filter(item =>
      item.name.toLowerCase().includes(needle) || item.category.toLowerCase().includes(needle),
    )
  }, [catalog, query])

  const pinnedPathSet = useMemo(() => {
    return new Set(pinned.map(item => item.exe_path.toLowerCase()))
  }, [pinned])

  async function launch(ref: {catalog_id?: string; pinned_id?: string}, label: string, key: string) {
    setBusyId(key)
    try {
      await pcApi.launchApp(ref)
      notify(`Launched ${label}`)
      window.setTimeout(() => {
        void pcApi.runningWindows().then(res => {
          setCachedWindows(res.windows)
          if (aliveRef.current) setWindows(res.windows)
          void hydrateIcons(pinned, res.windows, [])
        }).catch(() => {})
      }, 1100)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || `Could not launch ${label}`)
    } finally {
      setBusyId(null)
    }
  }

  async function pinFromCatalog(app: CatalogApp) {
    setBusyId('pin-' + app.id)
    try {
      const created = await pcApi.pinCatalogApp(app.id)
      const next = [...pinned, created]
      setPinned(next)
      setCachedPinned(next)
      void hydrateIcons([created], [], [])
      notify(`Pinned ${app.name}`)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not pin app')
    } finally {
      setBusyId(null)
    }
  }

  async function unpin(app: PinnedApp) {
    setBusyId('unpin-' + app.id)
    try {
      await pcApi.unpinApp(app.id)
      const next = pinned.filter(item => item.id !== app.id)
      setPinned(next)
      setCachedPinned(next)
      notify(`Unpinned ${app.name}`)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not unpin app')
    } finally {
      setBusyId(null)
    }
  }

  async function runWindowAction(win: RunningWindow, action: WindowAction, confirm = false) {
    setBusyId(`win-${win.hwnd}-${action}`)
    try {
      await pcApi.windowAction({
        hwnd: action === 'kill' ? undefined : win.hwnd,
        pid: action === 'kill' ? win.pid : undefined,
        action,
        confirm,
      })
      if (action === 'close' || action === 'kill') {
        notify(action === 'kill' ? `Force-closed ${win.process_name || win.title}` : `Closed ${win.title}`)
      }
      window.setTimeout(() => {
        void pcApi.runningWindows().then(res => {
          setCachedWindows(res.windows)
          if (aliveRef.current) setWindows(res.windows)
          void hydrateIcons(pinned, res.windows, [])
        }).catch(() => {})
      }, 350)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Window action failed')
    } finally {
      setBusyId(null)
    }
  }

  if (!enabled) {
    return (
      <div className="qe-section-scroll">
        <div className="fe-empty">
          <AppWindow size={26}/>
          <strong>App Launcher is disabled</strong>
          <span>Enable it from the host laptop PC Control settings.</span>
        </div>
      </div>
    )
  }

  if (loading && !pinned.length && !catalog.length) {
    return (
      <div className="qe-section-scroll">
        <div className="fe-empty"><LoaderCircle className="spin" size={22}/> Loading applications…</div>
      </div>
    )
  }

  return (
    <div className="qe-section-scroll">
      {error && <div className="pc-inline-alert" role="status">{error}</div>}

      <section>
        <div className="qe-section-head">
          <h2>Pinned Apps</h2>
          <button
            type="button"
            className="button secondary pc-square-btn"
            disabled={refreshing}
            onClick={() => { setRefreshing(true); void loadAll(true) }}
          >
            <RefreshCw size={14} className={refreshing ? 'spin' : undefined}/> Refresh
          </button>
        </div>

        {pinned.length === 0 ? (
          <div className="fe-empty" style={{padding: '18px 14px'}}>
            <span>Pin apps from the list below for quick launch.</span>
          </div>
        ) : (
          <div className="apps-pinned-grid">
            {pinned.map(app => (
              <div key={app.id} className="app-tile">
                <button
                  type="button"
                  className="icon-button app-tile-unpin"
                  aria-label={'Unpin ' + app.name}
                  title="Unpin"
                  disabled={busyId === 'unpin-' + app.id}
                  onClick={() => void unpin(app)}
                >
                  <X size={14}/>
                </button>
                <button
                  type="button"
                  className="app-tile-launch"
                  disabled={busyId === 'launch-p-' + app.id}
                  onClick={() => void launch({pinned_id: app.id}, app.name, 'launch-p-' + app.id)}
                >
                  <span className="app-tile-icon">
                    {busyId === 'launch-p-' + app.id
                      ? <LoaderCircle className="spin" size={18}/>
                      : <AppIcon iconKey={`p:${app.id}`} name={app.name} version={iconVersion}/>}
                  </span>
                  <span className="app-tile-name">{app.name}</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="qe-section-head">
          <h2>Running Windows</h2>
          <small>{windows.length} open</small>
        </div>

        {windows.length === 0 ? (
          <div className="fe-empty" style={{padding: '18px 14px'}}>No visible desktop windows.</div>
        ) : (
          <div className="windows-list">
            {windows.map(win => (
              <div key={`${win.hwnd}-${win.pid}`} className="window-row">
                <div className="window-main">
                  <span className="fe-item-icon">
                    <AppIcon iconKey={`w:${win.pid}`} name={win.process_name || win.title} version={iconVersion}/>
                  </span>
                  <div className="window-text">
                    <strong>
                      {win.title}
                      {win.focused && <span className="window-state-pill">Focused</span>}
                      {win.minimized && <span className="window-state-pill">Min</span>}
                    </strong>
                    <small>{win.process_name || 'Process'} · {win.memory_mb.toFixed(0)} MB</small>
                  </div>
                </div>
                <div className="window-actions">
                  <button type="button" className="icon-button" title="Focus" aria-label={'Focus ' + win.title}
                    onClick={() => void runWindowAction(win, 'focus')}>
                    <Play size={16}/>
                  </button>
                  <button type="button" className="icon-button" title={win.minimized ? 'Restore' : 'Minimize'}
                    aria-label={(win.minimized ? 'Restore ' : 'Minimize ') + win.title}
                    onClick={() => void runWindowAction(win, win.minimized ? 'restore' : 'minimize')}>
                    <Minimize2 size={16}/>
                  </button>
                  <button type="button" className="icon-button" title="Maximize" aria-label={'Maximize ' + win.title}
                    onClick={() => void runWindowAction(win, 'maximize')}>
                    <Maximize2 size={16}/>
                  </button>
                  <button type="button" className="icon-button" title="Close window" aria-label={'Close ' + win.title}
                    onClick={() => void runWindowAction(win, 'close')}>
                    <SquareX size={16}/>
                  </button>
                  <button type="button" className="icon-button" title="Force close process" aria-label={'Force close ' + win.title}
                    style={{color: 'var(--danger)'}}
                    onClick={() => setKillTarget(win)}>
                    <Trash2 size={16}/>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="qe-section-head">
          <h2>All Applications</h2>
          <small>{filteredCatalog.length} found</small>
        </div>

        <div className="search-field" style={{maxWidth: 'none', marginBottom: 8, borderRadius: 4}}>
          <Search size={16}/>
          <input
            type="search"
            placeholder="Search installed apps…"
            aria-label="Search installed applications"
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </div>

        {filteredCatalog.length === 0 ? (
          <div className="fe-empty" style={{padding: '18px 14px'}}>No matching applications found.</div>
        ) : (
          <div className="apps-catalog-list">
            {filteredCatalog.map(app => {
              const isPinned = pinnedPathSet.has(app.shortcut_path.toLowerCase())
              return (
                <div key={app.id} className="app-list-row">
                  <div className="app-list-main">
                    <span className="fe-item-icon">
                      <AppIcon iconKey={`c:${app.id}`} name={app.name} version={iconVersion}/>
                    </span>
                    <div className="app-list-text">
                      <strong>{app.name}</strong>
                      <small>{app.category || 'Application'}</small>
                    </div>
                  </div>
                  <div style={{display: 'flex', alignItems: 'center', gap: 5}}>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={isPinned ? `${app.name} is pinned` : `Pin ${app.name}`}
                      title={isPinned ? 'Pinned' : 'Pin app'}
                      disabled={isPinned || busyId === 'pin-' + app.id}
                      onClick={() => void pinFromCatalog(app)}
                    >
                      {isPinned ? <PinOff size={16}/> : <Pin size={16}/>}
                    </button>
                    <button
                      type="button"
                      className="button secondary pc-square-btn"
                      disabled={busyId === 'launch-c-' + app.id}
                      onClick={() => void launch({catalog_id: app.id}, app.name, 'launch-c-' + app.id)}
                    >
                      {busyId === 'launch-c-' + app.id ? <LoaderCircle className="spin" size={14}/> : <Play size={14}/>}
                      Open
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <ConfirmDialog
        open={!!killTarget}
        title="Force close process"
        message={killTarget ? `Force-terminate "${killTarget.process_name || killTarget.title}" (PID ${killTarget.pid})? Unsaved work may be lost.` : ''}
        confirmLabel="Force close"
        danger
        onCancel={() => setKillTarget(null)}
        onConfirm={() => {
          const target = killTarget
          setKillTarget(null)
          if (target) void runWindowAction(target, 'kill', true)
        }}
      />
    </div>
  )
}
