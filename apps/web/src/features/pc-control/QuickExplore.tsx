import {useCallback, useEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {AnimatePresence, motion} from 'framer-motion'
import {FolderOpen, LayoutGrid, LogOut, SlidersHorizontal} from 'lucide-react'
import {type RouteKind} from '../../../../android'
import {AppsManager} from './AppsManager'
import {FilesExplorer} from './FilesExplorer'
import {MobileMediaPlayer} from './MobileMediaPlayer'
import {isPcPinLockedError, isPcSessionEndedError, pcApi, type FsEntry, type PcFeatures, type PcSession} from './pcApi'
import {SystemControls} from './SystemControls'

type TabId = 'files' | 'apps' | 'system'

const TABS: {id: TabId; label: string; icon: typeof FolderOpen}[] = [
  {id: 'files', label: 'Files', icon: FolderOpen},
  {id: 'apps', label: 'Apps', icon: LayoutGrid},
  {id: 'system', label: 'System', icon: SlidersHorizontal},
]

export function QuickExplore({
  session,
  features,
  onDisconnect,
  onPinLocked,
  notify,
}: {
  session: PcSession
  hostname: string
  features: PcFeatures
  route?: RouteKind
  rttMs?: number | null
  onDisconnect: (reason?: string) => void
  onPinLocked: () => void
  notify: (message: string) => void
}) {
  const initialTab: TabId = features.files ? 'files' : features.apps ? 'apps' : 'system'
  const [tab, setTab] = useState<TabId>(initialTab)
  const [playerItem, setPlayerItem] = useState<FsEntry | null>(null)
  const filesBackRef = useRef<(() => boolean) | null>(null)

  const registerFilesBack = useCallback((handler: () => boolean) => {
    filesBackRef.current = handler
  }, [])

  // Keep PC Control session alive while open
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void pcApi.heartbeat(session.id).catch(err => {
        if (isPcSessionEndedError(err)) {
          onDisconnect('This PC Control session was ended from the host laptop.')
        } else if (isPcPinLockedError(err)) {
          onPinLocked()
        }
      })
    }, 30000)
    return () => window.clearInterval(interval)
  }, [session.id, onDisconnect, onPinLocked])

  // Hardware / gesture back handling inside full-screen Quick Explore
  useEffect(() => {
    const onBack = (event: Event) => {
      if (playerItem) return
      if (tab === 'files' && filesBackRef.current?.()) {
        event.preventDefault()
        return
      }
      event.preventDefault()
      onDisconnect()
    }
    document.addEventListener('lt:back', onBack)
    return () => document.removeEventListener('lt:back', onBack)
  }, [playerItem, tab, onDisconnect])

  const content = (
    <motion.div
      className="qe-shell"
      role="region"
      aria-label="Quick Explore"
      initial={{opacity: 0}}
      animate={{opacity: 1}}
      exit={{opacity: 0}}
      transition={{duration: 0.16}}
    >
      {/* Left Navigation Rail (shown in landscape / wide viewports) */}
      <aside className="qe-rail" aria-label="Quick Explore sections">
        {TABS.map(({id, label, icon: Icon}) => (
          <button
            key={id}
            type="button"
            className={'qe-tab-btn' + (tab === id ? ' active' : '')}
            aria-current={tab === id ? 'page' : undefined}
            onClick={() => setTab(id)}
          >
            {tab === id && <motion.span layoutId="qe-rail-pill" className="qe-tab-pill" transition={{type: 'spring', stiffness: 460, damping: 36}}/>}
            <Icon size={19}/>
            <span>{label}</span>
          </button>
        ))}
        <div className="qe-rail-spacer"/>
        <button
          type="button"
          className="qe-tab-btn qe-exit-btn"
          aria-label="Exit Quick Explore"
          title="Exit"
          onClick={() => onDisconnect()}
        >
          <LogOut size={19}/>
          <span>Exit</span>
        </button>
      </aside>

      {/* Active Workspace Pane — full height, no wasted sub-header */}
      <div className="qe-body">
        {tab === 'files' && (
          <FilesExplorer
            enabled={features.files}
            mediaStreamEnabled={features.media_stream}
            notify={notify}
            onStream={item => setPlayerItem(item)}
            onPinLocked={onPinLocked}
            onRegisterBack={registerFilesBack}
          />
        )}
        {tab === 'apps' && (
          <AppsManager
            enabled={features.apps}
            notify={notify}
            onPinLocked={onPinLocked}
          />
        )}
        {tab === 'system' && (
          <SystemControls
            powerEnabled={features.power}
            notify={notify}
            onPinLocked={onPinLocked}
          />
        )}
      </div>

      {/* Bottom Tab Bar (shown in portrait viewports) */}
      <nav className="qe-bottom-nav" aria-label="Quick Explore navigation">
        {TABS.map(({id, label, icon: Icon}) => (
          <button
            key={id}
            type="button"
            className={'qe-tab-btn' + (tab === id ? ' active' : '')}
            aria-current={tab === id ? 'page' : undefined}
            onClick={() => setTab(id)}
          >
            {tab === id && <motion.span layoutId="qe-bottom-pill" className="qe-tab-pill" transition={{type: 'spring', stiffness: 460, damping: 36}}/>}
            <Icon size={19}/>
            <span>{label}</span>
          </button>
        ))}
        <button
          type="button"
          className="qe-tab-btn qe-exit-btn"
          aria-label="Exit Quick Explore"
          onClick={() => onDisconnect()}
        >
          <LogOut size={19}/>
          <span>Exit</span>
        </button>
      </nav>

      {/* Embedded Audio/Video Player */}
      <AnimatePresence>
        {playerItem && (
          <MobileMediaPlayer
            entry={playerItem}
            onClose={() => setPlayerItem(null)}
            notify={notify}
            onPinLocked={onPinLocked}
          />
        )}
      </AnimatePresence>
    </motion.div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
