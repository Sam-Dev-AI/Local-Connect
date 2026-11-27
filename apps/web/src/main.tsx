import {useCallback, useEffect, useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Archive, ArrowDownUp, CircleDot, Laptop, LoaderCircle, MessageSquare, Search, Wifi, WifiOff, X} from 'lucide-react'
import {Connection} from './features/connection/Connection'
import {Chat} from './features/chat/Chat'
import {Library} from './features/library/Library'
import {useTimeline} from './features/chat/useTimeline'
import {api, ApiError, type Session} from './shared/api'
import {clearPrivateStorage, readMeta, savedSession, writeMeta} from './shared/storage'
import './styles.css'

type Page = 'chat' | 'connection' | 'library' | 'trash'
const nav = [{id: 'chat', label: 'Chat', icon: MessageSquare}, {id: 'connection', label: 'Connection', icon: Wifi},
  {id: 'library', label: 'Library', icon: Search}, {id: 'trash', label: 'Trash', icon: Archive}] as const

function Frame({page, setPage, session, connected, children}: {
  page: Page; setPage: (page: Page) => void; session: Session | null; connected: boolean; children: React.ReactNode
}) {
  const current = nav.find(item => item.id === page)!
  return <div className="layout">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><ArrowDownUp size={24}/></div><div><strong>Local Transfer</strong><small>Personal workspace</small></div></div>
      <nav aria-label="Main navigation">{nav.map(({id, label, icon: Icon}) => <button key={id} className={id === page ? 'active' : ''}
        aria-current={id === page ? 'page' : undefined} disabled={!session && id !== 'connection'} onClick={() => setPage(id)}><Icon size={20}/><span>{label}</span></button>)}</nav>
      <div className="sidebar-end"><span className="side-icon"><Laptop size={19}/></span><div><strong>{session?.is_owner ? 'Windows host' : session ? 'Android device' : 'Unpaired device'}</strong><small>{connected ? 'Connected locally' : 'Connection required'}</small></div></div>
    </aside>
    <main className="main">
      <header className="topbar">
        <div className="top-title"><span className="top-icon"><current.icon size={21}/></span><div><strong>{page === 'chat' ? 'Personal chat' : current.label}</strong><small>{page === 'chat' ? 'Messages and files across your devices' : 'Local Transfer'}</small></div></div>
        <span className={'connection-pill' + (connected ? ' online' : '')}>{connected ? <CircleDot size={13}/> : <WifiOff size={14}/>} {connected ? 'Connected' : 'Offline'}</span>
      </header>
      {children}
    </main>
  </div>
}

function SignedIn({session, onUnauthorized, initialPage}: {session: Session; onUnauthorized: () => void; initialPage: Page}) {
  const [page, setPage] = useState<Page>(initialPage)
  const [focus, setFocus] = useState<string | null>(null)
  const [toast, setToast] = useState('')
  const [timezone, setTimezone] = useState('Asia/Kolkata')
  const [mobile, setMobile] = useState(() => /Android/i.test(navigator.userAgent))
  const timeline = useTimeline(session, mobile && !session.is_owner, onUnauthorized)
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

  function choose(next: Page) { setPage(next); setFocus(null) }
  return <Frame page={page} setPage={choose} session={session} connected={timeline.connected}>
    {page === 'chat' && <Chat timeline={timeline} session={session} mobile={mobile} timezone={timezone}
      notify={setToast} focus={focus} onFocused={onFocused}/>}
    {page === 'connection' && <Connection session={session} connected={timeline.connected} notice="" retry={timeline.retry} onChat={() => choose('chat')}/>}
    {(page === 'library' || page === 'trash') && <Library mode={page} connected={timeline.connected} timezone={timezone} revision={timeline.revision}
      notify={setToast} onRestore={timeline.retry} jump={async id => {
        if (timeline.connected) await timeline.jump(id)
        else if (!timeline.messages.some(message => message.id === id)) throw new Error('Reconnect to open this message in chat.')
        setFocus(id)
        setPage('chat')
      }}/>}
    {toast && <div className="toast" role="status"><span>{toast}</span><button className="icon-button" title="Dismiss" onClick={() => setToast('')}><X size={16}/></button></div>}
  </Frame>
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState('')
  const [initialPage, setInitialPage] = useState<Page>('chat')
  const [tokens] = useState(() => {
    const hash = new URLSearchParams(location.hash.slice(1))
    const data = {owner: hash.get('owner'), pair: hash.get('pair')}
    if (data.owner || data.pair) history.replaceState(null, '', location.pathname + location.search)
    return data
  })
  const [retry, setRetry] = useState(0)
  const unauthorized = useCallback(() => {
    setSession(null)
    setNotice('This session ended. Open the launcher on your laptop or scan a new QR code on your phone.')
    void clearPrivateStorage().catch(() => {})
  }, [])
  useEffect(() => {
    let live = true
    async function connect() {
      setLoading(true)
      try {
        const token = retry === 0 ? tokens.owner ?? tokens.pair : null
        const url = tokens.owner ? '/owner' : '/pairings/redeem'
        const signed = token ? await api<Session>(url, 'POST', {token}) : await api<Session>('/session')
        const previous = await savedSession().catch(() => null)
        if (previous && previous.id !== signed.id) await clearPrivateStorage().catch(() => {})
        await writeMeta('session', signed).catch(() => {})
        if (!live) return
        setInitialPage(tokens.owner && retry === 0 ? 'connection' : 'chat')
        setSession(signed)
        setNotice('')
      } catch (error) {
        if (!live) return
        if (error instanceof ApiError) {
          if (error.status === 401 && (retry > 0 || await readMeta<Session>('session').catch(() => undefined))) unauthorized()
          else if (error.status !== 401) setNotice(error.message)
        } else {
          const offline = await savedSession().catch(() => null)
          if (live) {
            setSession(offline)
            if (!offline) setNotice('The laptop is currently unavailable.')
          }
        }
      } finally { if (live) setLoading(false) }
    }
    void connect()
    return () => {live = false}
  }, [retry, tokens, unauthorized])

  if (loading) return <div className="boot"><ArrowDownUp size={29}/><strong>Local Transfer</strong><LoaderCircle className="spin" size={17}/></div>
  if (session) return <SignedIn key={session.id} session={session} initialPage={initialPage} onUnauthorized={unauthorized}/>
  return <Frame page="connection" setPage={() => {}} session={null} connected={false}>
    <Connection session={null} connected={false} notice={notice} retry={() => setRetry(value => value + 1)}/>
  </Frame>
}

createRoot(document.getElementById('root')!).render(<App/>)
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {void navigator.serviceWorker.register('/sw.js').catch(() => {})})
}
