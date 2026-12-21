import {Suspense, lazy, useCallback, useEffect, useState} from 'react'
import {createRoot} from 'react-dom/client'
import {AnimatePresence, MotionConfig, motion} from 'framer-motion'
import {ArrowDownUp, Check, ChevronDown, FolderOpen, Laptop, LoaderCircle, MessageSquare, MonitorSmartphone, PanelLeftClose, PanelLeftOpen, Plus, Search, Smartphone, Trash2, Wifi, X} from 'lucide-react'
import {useDelivery} from './features/transfers/Delivery'
import {AndroidUpdate} from './features/connection/AndroidUpdate'
import {Chat} from './features/chat/Chat'
import {ChatRowMenu, ThreadDrawer} from './features/chat/ThreadDrawer'
import {ConfirmDialog} from './shared/ConfirmDialog'
import {useDeviceArchive} from './features/library/useDeviceArchive'

const Connection = lazy(() => import('./features/connection/Connection').then(m => ({default: m.Connection})))
const Library = lazy(() => import('./features/library/Library').then(m => ({default: m.Library})))
const PcControl = lazy(() => import('./features/pc-control/PcControl').then(m => ({default: m.PcControl})))
import {useTimeline} from './features/chat/useTimeline'
import {api, ApiError, type Session, type Thread} from './shared/api'
import {clearPrivateStorage, readMessages, readMeta, savedSession, writeMeta} from './shared/storage'
import {isBundledAndroidApp, nativeBridge, probeWithTimeout, saveHostOrigin, savedHostOrigin, type ParsedPairing, type RouteKind} from '../../android'
import {useInstallPrompt} from './shared/useInstallPrompt'
import './styles.css'

type Page = 'chat' | 'pc' | 'connection' | 'library' | 'trash'
const nav = [
  {id: 'chat', label: 'Chat', icon: MessageSquare},
  {id: 'pc', label: 'PC Control', icon: MonitorSmartphone},
  {id: 'connection', label: 'Connection', icon: Wifi},
  {id: 'library', label: 'Library', icon: FolderOpen},
  {id: 'trash', label: 'Trash', icon: Trash2},
] as const

function Frame({page, setPage, session, connected, route, rttMs, searchOpen, onSearch, threads, activeThread, onSelectThread, onOpenThreads, onCreateThread, onRenameThread, onDeleteThread, onSearchInThread, notify, children}: {
  page: Page; setPage: (page: Page) => void; session: Session | null; connected: boolean; children: React.ReactNode
  route?: RouteKind; rttMs?: number | null
  searchOpen?: boolean; onSearch?: () => void
  threads?: Thread[]; activeThread?: Thread; onSelectThread?: (id: string) => void; onOpenThreads?: () => void
  onCreateThread?: (name: string) => Promise<void>
  onRenameThread?: (id: string, name: string) => Promise<void>; onDeleteThread?: (thread: Thread) => void
  onSearchInThread?: (id: string) => void; notify?: (message: string) => void
}) {
  const current = nav.find(item => item.id === page)!
  const [collapsed, setCollapsed] = useState(() => {
    try {
      const preference = localStorage.getItem('lt.sidebarCollapsed')
      if (preference !== null) return preference === 'true'
    } catch {}
    return matchMedia('(max-width: 960px)').matches
  })
  const [addingChat, setAddingChat] = useState(false)
  const [newChatName, setNewChatName] = useState('')
  const [creatingChat, setCreatingChat] = useState(false)
  const [newChatError, setNewChatError] = useState('')
  const androidApp = isBundledAndroidApp()
  const DeviceIcon = session?.is_owner ? Laptop : Smartphone
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose
  const toggleLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar'

  function toggleSidebar() {
    const next = !collapsed
    setCollapsed(next)
    try { localStorage.setItem('lt.sidebarCollapsed', String(next)) } catch {}
  }

  async function submitSidebarNewChat(event: React.FormEvent) {
    event.preventDefault()
    const trimmed = newChatName.trim()
    if (!trimmed) {
      setNewChatError('Enter a chat name')
      return
    }
    if (!onCreateThread || creatingChat) return
    setCreatingChat(true)
    setNewChatError('')
    try {
      await onCreateThread(trimmed)
      setNewChatName('')
      setAddingChat(false)
      setPage('chat')
    } catch (error) {
      setNewChatError((error as Error).message || 'Could not create chat')
    } finally {
      setCreatingChat(false)
    }
  }

  return <div className={'layout' + (collapsed ? ' sidebar-collapsed' : '')}>
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><ArrowDownUp size={21}/></span><strong className="sidebar-label">Local Connect</strong></div>
      <nav id="main-navigation" aria-label="Main navigation">{nav.map(({id, label, icon: Icon}) => <motion.button key={id} className={id === page ? 'active' : ''}
        title={collapsed ? label : undefined} aria-label={label} aria-current={id === page ? 'page' : undefined}
        disabled={!session && id !== 'connection'} onClick={() => setPage(id)}
        whileTap={!session && id !== 'connection' ? undefined : {scale: 0.96}}
        transition={{type: 'spring', stiffness: 480, damping: 32}}>
        {id === page && <motion.span layoutId="nav-active-pill" className="nav-active-pill" transition={{type: 'spring', stiffness: 460, damping: 36}}/>}
        <Icon size={19}/><span className="sidebar-label">{label}</span></motion.button>)}</nav>
      {session && threads && threads.length > 0 && !collapsed && (
        <div className="sidebar-threads">
          <div className="sidebar-threads-head">
            <span>Chats</span>
            {(onCreateThread || onOpenThreads) && (
              <button
                type="button"
                className="icon-button"
                aria-label={addingChat ? 'Cancel new chat' : 'New chat'}
                title={addingChat ? 'Cancel new chat' : 'New chat'}
                onClick={() => {
                  if (onCreateThread) {
                    setAddingChat(open => {
                      const next = !open
                      if (!next) { setNewChatName(''); setNewChatError('') }
                      return next
                    })
                  } else {
                    onOpenThreads?.()
                  }
                }}>
                {addingChat ? <X size={15}/> : <Plus size={15}/>}
              </button>
            )}
          </div>
          {addingChat && onCreateThread && (
            <div className="sidebar-new-chat">
              <form className="thread-rename-form compact" onSubmit={submitSidebarNewChat}>
                <input
                  type="text"
                  value={newChatName}
                  maxLength={60}
                  autoFocus
                  autoComplete="off"
                  enterKeyHint="done"
                  disabled={creatingChat}
                  placeholder="New chat name…"
                  aria-label="New chat name"
                  onChange={event => { setNewChatName(event.target.value); if (newChatError) setNewChatError('') }}
                  onKeyDown={event => {
                    if (event.key === 'Escape') {
                      setAddingChat(false)
                      setNewChatName('')
                      setNewChatError('')
                    }
                  }}
                />
                <button type="submit" className="icon-button" disabled={creatingChat} aria-label="Create chat">
                  {creatingChat ? <LoaderCircle className="spin" size={14}/> : <Check size={15}/>}
                </button>
                <button type="button" className="icon-button" aria-label="Cancel" onClick={() => {
                  setAddingChat(false)
                  setNewChatName('')
                  setNewChatError('')
                }}>
                  <X size={15}/>
                </button>
              </form>
              {newChatError && <p className="thread-error sidebar-thread-error" role="alert">{newChatError}</p>}
            </div>
          )}
          <div className="sidebar-threads-list">
            {threads.map(thread => (
              <ChatRowMenu
                key={thread.id}
                compact
                thread={thread}
                active={activeThread?.id === thread.id && page === 'chat'}
                connected={connected}
                onSelect={() => { onSelectThread?.(thread.id); setPage('chat') }}
                onRename={onRenameThread ?? (async () => {})}
                onDelete={t => onDeleteThread?.(t)}
                onSearch={id => onSearchInThread?.(id)}
                notify={notify ?? (() => {})}
              />
            ))}
          </div>
        </div>
      )}
      <div className="sidebar-end" title={session?.name ?? 'Unpaired device'}>
        <span className="side-icon"><DeviceIcon size={19}/></span>
        <span className="sidebar-label">{session ? 'This device' : 'Unpaired device'}</span>
      </div>
    </aside>
    <main className="main">
      <header className="topbar">
        <button className="icon-button sidebar-toggle" type="button" title={toggleLabel} aria-label={toggleLabel}
          aria-controls="main-navigation" aria-expanded={!collapsed} onClick={toggleSidebar}><ToggleIcon size={19}/></button>
        <div className="top-title">
          {page === 'chat' && activeThread && onOpenThreads ? (
            <button type="button" className="chat-switcher-btn" onClick={onOpenThreads}
              aria-label={'Switch chat, current: ' + activeThread.name}>
              <current.icon size={18} aria-hidden="true"/>
              <h1>{activeThread.name}</h1>
              <ChevronDown size={15} aria-hidden="true"/>
            </button>
          ) : (
            <>
              <current.icon size={19} aria-hidden="true"/>
              {page === 'chat' ? <h1>{current.label}</h1> : <strong>{current.label}</strong>}
            </>
          )}
        </div>
        <div className="topbar-actions">
          {page === 'chat' && onSearch && <button className="icon-button" type="button" title="Search chat"
            aria-label="Search chat" aria-expanded={searchOpen} aria-controls={searchOpen ? 'chat-search' : undefined}
            onClick={onSearch}><Search size={20}/></button>}
          {androidApp && <AndroidUpdate sessionId={session?.id}/>}
          {session && !session.is_owner && (() => {
            const activeRouteKind = connected ? (route === 'remote' ? 'remote' : 'lan') : 'offline'
            const routeText = activeRouteKind === 'lan' ? 'LAN' : activeRouteKind === 'remote' ? 'Remote' : 'Offline'
            const rttText = connected && rttMs !== null && rttMs !== undefined ? ` · ${rttMs} ms` : ''
            const label = connected ? `Connected to host (${routeText}${rttText})` : 'Not connected to host'
            return (
              <button type="button" className={'host-status ' + (connected ? 'online ' + activeRouteKind : 'offline')}
                title={label}
                aria-label={label}
                onClick={() => setPage('connection')}>
                <span className="host-status-dot" aria-hidden="true"/>
              </button>
            )
          })()}
        </div>
      </header>
      {children}
    </main>
  </div>
}

function SignedIn({session, onUnauthorized, initialPage}: {session: Session; onUnauthorized: () => void; initialPage: Page}) {
  const [page, setPage] = useState<Page>(initialPage)
  const [notificationFile, setNotificationFile] = useState<string | null>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [threadsOpen, setThreadsOpen] = useState(false)
  const [deleteThreadTarget, setDeleteThreadTarget] = useState<Thread>()
  const [toast, setToast] = useState('')
  const [timezone, setTimezone] = useState('Asia/Kolkata')
  const [mobile, setMobile] = useState(() => /Android/i.test(navigator.userAgent))
  const [installDismissed, setInstallDismissed] = useState(false)
  const {canInstall, promptInstall} = useInstallPrompt()
  const timeline = useTimeline(session, mobile && !session.is_owner, onUnauthorized)
  useDelivery(timeline.messages, session, timeline.connected)
  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      if (!id) return
      setPage('chat')
      setNotificationFile(id)
      if (!timeline.connected || timeline.messages.some(message => message.id === id)) setFocus(id)
      else void timeline.jump(id).then(() => setFocus(id)).catch(error => setToast(error.message))
    }
    window.addEventListener('lt:open-message', open)
    const pending = (window as Window & {LocalTransferHost?: {consumeOpenMessage?: () => string}}).LocalTransferHost?.consumeOpenMessage?.()
    if (pending) open(new CustomEvent('lt:open-message', {detail: pending}))
    return () => window.removeEventListener('lt:open-message', open)
  }, [timeline.connected, timeline.messages, timeline.jump])
  const deviceArchive = useDeviceArchive(!session.is_owner, timeline.connected)
  const onFocused = useCallback(() => setFocus(null), [])
  useEffect(() => {
    const ua = (navigator as Navigator & {userAgentData?: {mobile?: boolean}}).userAgentData
    if (ua?.mobile) setMobile(true)
    void readMeta<string>('timezone').then(value => {if (value) setTimezone(value)}).catch(() => {})
    void api<{timezone: string}>('/config').then(value => {
      setTimezone(value.timezone)
      void writeMeta('timezone', value.timezone).catch(() => {})
    }).catch(() => {})
    if (!session.is_owner) void navigator.storage?.persist?.().catch(() => {})
  }, [session.is_owner])
  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(''), 4200)
    return () => window.clearTimeout(timer)
  }, [toast])
  useEffect(() => {
    const expiry = Date.parse(session.expires_at)
    const timer = window.setInterval(() => {if (Date.now() >= expiry) onUnauthorized()}, 30000)
    return () => window.clearInterval(timer)
  }, [session.expires_at, onUnauthorized])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && page === 'chat') {
        event.preventDefault()
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [page])

  function choose(next: Page) { setPage(next); setFocus(null); setSearchOpen(false) }
  function searchInThread(id: string) {
    timeline.setActiveThread(id)
    setPage('chat')
    setFocus(null)
    setSearchOpen(true)
  }
  return <Frame page={page} setPage={choose} session={session} connected={timeline.connected}
    route={timeline.route} rttMs={timeline.rttMs} searchOpen={searchOpen}
    onSearch={() => setSearchOpen(open => !open)}
    threads={timeline.threads}
    activeThread={timeline.activeThread}
    onSelectThread={timeline.setActiveThread}
    onOpenThreads={() => setThreadsOpen(true)}
    onCreateThread={async name => { await timeline.createThread(name); setPage('chat'); setToast('Created chat "' + name.trim() + '"') }}
    onRenameThread={async (id, name) => { await timeline.renameThread(id, name); setToast('Renamed chat') }}
    onDeleteThread={thread => setDeleteThreadTarget(thread)}
    onSearchInThread={searchInThread}
    notify={setToast}>
    {canInstall && mobile && !session.is_owner && !isBundledAndroidApp() && !installDismissed && (
      <div className="install-banner" role="region" aria-label="Install app">
        <span>Install Local Connect on your phone for instant access.</span>
        <div className="install-banner-actions">
          <button className="button primary" type="button" onClick={() => void promptInstall()}>Install app</button>
          <button className="icon-button" type="button" aria-label="Dismiss install prompt" onClick={() => setInstallDismissed(true)}><X size={16}/></button>
        </div>
      </div>
    )}
    <div className={'tab-panel' + (page === 'chat' ? ' active' : '')} aria-hidden={page !== 'chat'}>
      <Chat timeline={timeline} session={session} mobile={mobile} timezone={timezone} active={page === 'chat'}
        notify={setToast} focus={focus} onFocused={onFocused} searchOpen={searchOpen && page === 'chat'}
        onSearchClose={() => setSearchOpen(false)} notificationFile={notificationFile} onOpenedNotification={() => setNotificationFile(null)}/>
    </div>
    <div className={'tab-panel' + (page === 'pc' ? ' active' : '')} aria-hidden={page !== 'pc'}>
      <Suspense fallback={null}>
        <PcControl session={session} connected={timeline.connected} route={timeline.route} rttMs={timeline.rttMs} active={page === 'pc'} notify={setToast}/>
      </Suspense>
    </div>
    <div className={'tab-panel' + (page === 'connection' ? ' active' : '')} aria-hidden={page !== 'connection'}>
      <Suspense fallback={null}>
        <Connection session={session} connected={timeline.connected} route={timeline.route} rttMs={timeline.rttMs} notice="" retry={timeline.retry} onChat={() => choose('chat')}/>
      </Suspense>
    </div>
    <div className={'tab-panel' + (page === 'library' ? ' active' : '')} aria-hidden={page !== 'library'}>
      <Suspense fallback={null}>
        <Library mode="library" owner={session.is_owner} deviceArchive={deviceArchive} connected={timeline.connected} timezone={timezone}
          revision={timeline.fileRevision}
          notify={setToast} onRestore={timeline.retry} jump={async id => {
            if (timeline.connected) await timeline.jump(id)
            else if (!timeline.messages.some(message => message.id === id)) throw new Error('Reconnect to open this message in chat.')
            setFocus(id)
            setPage('chat')
          }}/>
      </Suspense>
    </div>
    <div className={'tab-panel' + (page === 'trash' ? ' active' : '')} aria-hidden={page !== 'trash'}>
      <Suspense fallback={null}>
        <Library mode="trash" owner={session.is_owner} deviceArchive={deviceArchive} connected={timeline.connected} timezone={timezone}
          revision={timeline.revision}
          notify={setToast} onRestore={timeline.retry} jump={async id => {
            if (timeline.connected) await timeline.jump(id)
            else if (!timeline.messages.some(message => message.id === id)) throw new Error('Reconnect to open this message in chat.')
            setFocus(id)
            setPage('chat')
          }}/>
      </Suspense>
    </div>
    <ThreadDrawer
      open={threadsOpen}
      threads={timeline.threads}
      activeThreadId={timeline.activeThreadId}
      connected={timeline.connected}
      onSelect={id => { timeline.setActiveThread(id); setPage('chat') }}
      onCreate={async name => { await timeline.createThread(name); setPage('chat'); setToast('Created chat "' + name.trim() + '"') }}
      onRename={async (id, name) => { await timeline.renameThread(id, name); setToast('Renamed chat') }}
      onDelete={thread => setDeleteThreadTarget(thread)}
      onSearchInThread={searchInThread}
      onClose={() => setThreadsOpen(false)}
      notify={setToast}
    />
    <ConfirmDialog
      open={!!deleteThreadTarget}
      title="Delete chat"
      message={deleteThreadTarget ? `Delete "${deleteThreadTarget.name}"? Its messages will be moved to Trash for 30 days.` : ''}
      confirmLabel="Delete chat"
      danger
      onCancel={() => setDeleteThreadTarget(undefined)}
      onConfirm={() => {
        const target = deleteThreadTarget
        setDeleteThreadTarget(undefined)
        if (!target) return
        void timeline.deleteThread(target.id)
          .then(() => setToast('Deleted "' + target.name + '"'))
          .catch(error => setToast((error as Error).message))
      }}
    />
    <AnimatePresence>
      {toast && <motion.div key="toast" className="toast" role="status"
        initial={{opacity: 0, y: -8, scale: 0.96}}
        animate={{opacity: 1, y: 0, scale: 1}}
        exit={{opacity: 0, y: -6, scale: 0.96}}
        transition={{duration: 0.16}}>
        <span>{toast}</span><button className="icon-button" title="Dismiss" onClick={() => setToast('')}><X size={16}/></button>
      </motion.div>}
    </AnimatePresence>
  </Frame>
}

function readLaunchTokens() {
  const hash = new URLSearchParams(location.hash.slice(1))
  const search = new URLSearchParams(location.search)
  const originParam = search.get('origin')
  const remoteParam = hash.get('remote') || search.get('remote')
  const pinParam = hash.get('pin') || search.get('pin')
  const dkParam = hash.get('dk') || search.get('dk')
  const sidParam = hash.get('sid') || search.get('sid')
  const pairParam = hash.get('pair') || search.get('pair')
  if (originParam) {
    saveHostOrigin(originParam)
    if (pairParam && (pinParam || dkParam || remoteParam)) {
      nativeBridge()?.setPairingExtended?.(
        originParam,
        remoteParam ?? '',
        pinParam ?? '',
        dkParam ?? '',
        sidParam ?? '',
        pairParam,
      )
    }
  }
  const tokens = {owner: hash.get('owner'), pair: pairParam}
  if (tokens.owner || tokens.pair || originParam || remoteParam || pinParam || dkParam || sidParam) {
    history.replaceState(null, '', location.pathname)
  }
  return tokens
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState('')
  const [initialPage, setInitialPage] = useState<Page>('chat')
  const [tokens, setTokens] = useState(readLaunchTokens)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    function openPairing() {
      const next = readLaunchTokens()
      if (!next.owner && !next.pair) return
      setRetry(0)
      setTokens(next)
    }
    function onPairEvent(event: Event) {
      const detail = (event as CustomEvent<ParsedPairing>).detail
      if (!detail?.origin) return
      const native = nativeBridge()
      if (detail.pairToken && (detail.pin || detail.dk || detail.remote)) {
        if (native?.setPairingExtended) {
          native.setPairingExtended(
            detail.origin,
            detail.remote ?? '',
            detail.pin ?? '',
            detail.dk ?? '',
            detail.sid ?? '',
            detail.pairToken,
          )
        } else if (detail.pin) {
          native?.setPairing?.(detail.origin, detail.pin)
        }
      } else if (detail.pin && detail.pairToken) {
        native?.setPairing?.(detail.origin, detail.pin)
      }
      saveHostOrigin(detail.origin)
      setRetry(value => detail.pairToken ? 0 : value + 1)
      setTokens({owner: null, pair: detail.pairToken})
    }
    window.addEventListener('hashchange', openPairing)
    window.addEventListener('lt:pair', onPairEvent)
    return () => {
      window.removeEventListener('hashchange', openPairing)
      window.removeEventListener('lt:pair', onPairEvent)
    }
  }, [])
  const unauthorized = useCallback(() => {
    nativeBridge()?.clearAuth?.()
    setSession(null)
    setNotice('This session ended. Open the launcher on your laptop or scan a new QR code on your phone.')
    void clearPrivateStorage().catch(() => {})
  }, [])
  useEffect(() => {
    let live = true
    async function connect() {
      const token = retry === 0 ? tokens.owner ?? tokens.pair : null
      const cached = token ? null : await savedSession().catch(() => null)
      if (cached) await readMessages().catch(() => [])
      if (!live) return
      if (cached) {
        setSession(cached)
        setLoading(false)
      } else {
        setLoading(true)
      }
      try {
        const url = tokens.owner ? '/owner' : '/pairings/redeem'
        const useBearer = !tokens.owner && isBundledAndroidApp()
        const redeemBody = useBearer ? {token, permanent: true, auth_kind: 'bearer'} : {token}
        let signed: Session
        if (token) {
          try {
            signed = await probeWithTimeout(signal => api<Session>(url, 'POST', redeemBody, signal, 4000), 4000)
          } catch (firstError) {
            const remoteFallback = !tokens.owner ? (nativeBridge()?.remoteOrigin?.() ?? '') : ''
            if (!(firstError instanceof ApiError) && remoteFallback && remoteFallback !== savedHostOrigin()) {
              saveHostOrigin(remoteFallback)
              nativeBridge()?.tryHostAddress?.(remoteFallback)
              signed = await probeWithTimeout(signal => api<Session>(url, 'POST', redeemBody, signal, 5000), 5000)
            } else {
              throw firstError
            }
          }
        } else {
          signed = await probeWithTimeout(signal => api<Session>('/session', 'GET', undefined, signal, 1500), 1500)
        }
        if (signed.token) {
          nativeBridge()?.setBearerToken?.(signed.token)
        }
        const {token: _omit, ...cleanSession} = signed
        if (!isBundledAndroidApp()) saveHostOrigin(location.origin)
        const previous = await savedSession().catch(() => null)
        if (previous && previous.id !== cleanSession.id) await clearPrivateStorage().catch(() => {})
        await writeMeta('session', cleanSession).catch(() => {})
        if (!live) return
        setInitialPage(tokens.owner && retry === 0 ? 'connection' : 'chat')
        setSession(cleanSession)
        setNotice('')
        if (token && !tokens.owner && isBundledAndroidApp()) {
          nativeBridge()?.raceRoute?.()
        }
      } catch (error) {
        if (!live) return
        if (error instanceof ApiError) {
          if (error.status === 401 && (retry > 0 || cached || await readMeta<Session>('session').catch(() => undefined))) unauthorized()
          else if (error.status !== 401) setNotice(error.message)
        } else {
          const offline = cached ?? await savedSession().catch(() => null)
          if (live) {
            setSession(offline)
            if (!offline) {
              setNotice(isBundledAndroidApp() && !savedHostOrigin()
                ? 'Scan the QR code on your laptop to connect.'
                : 'Host laptop is offline. Start Local Connect on your laptop to connect.')
            }
          }
        }
      } finally { if (live) setLoading(false) }
    }
    void connect()
    return () => {live = false}
  }, [retry, tokens, unauthorized])

  if (loading) return <div className="boot"><ArrowDownUp size={29}/><strong>Local Connect</strong><LoaderCircle className="spin" size={17}/></div>
  if (session) return <SignedIn key={session.id} session={session} initialPage={initialPage} onUnauthorized={unauthorized}/>
  return <Frame page="connection" setPage={() => {}} session={null} connected={false}>
    <Suspense fallback={null}>
      <Connection session={null} connected={false} notice={notice} retry={() => setRetry(value => value + 1)}/>
    </Suspense>
  </Frame>
}

createRoot(document.getElementById('root')!).render(<MotionConfig reducedMotion="user"><App/></MotionConfig>)
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {void navigator.serviceWorker.register('/sw.js').catch(() => {})})
}
