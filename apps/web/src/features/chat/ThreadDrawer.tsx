import {useState, type FormEvent} from 'react'
import {AnimatePresence, motion} from 'framer-motion'
import {Check, FolderLock, MessageSquare, Pencil, Plus, Trash2, X} from 'lucide-react'
import type {Thread} from '../../shared/api'

type Props = {
  open: boolean
  threads: Thread[]
  activeThreadId: string
  connected: boolean
  onSelect: (threadId: string) => void
  onCreate: (name: string) => Promise<void>
  onRename: (threadId: string, name: string) => Promise<void>
  onDelete: (thread: Thread) => void
  onClose: () => void
  notify: (message: string) => void
}

export function ThreadDrawer({
  open, threads, activeThreadId, connected, onSelect, onCreate, onRename, onDelete, onClose, notify,
}: Props) {
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    const trimmed = newName.trim()
    if (!trimmed || creating || !connected) return
    setCreating(true)
    try {
      await onCreate(trimmed)
      setNewName('')
      onClose()
    } catch (error) {
      notify((error as Error).message)
    } finally {
      setCreating(false)
    }
  }

  async function handleRename(threadId: string) {
    const trimmed = editingName.trim()
    if (!trimmed || !connected) return
    try {
      await onRename(threadId, trimmed)
      setEditingId(null)
    } catch (error) {
      notify((error as Error).message)
    }
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div className="thread-drawer-backdrop"
          initial={{opacity: 0}} animate={{opacity: 1}} exit={{opacity: 0}} transition={{duration: 0.16}}
          onClick={onClose}>
          <motion.aside className="thread-drawer" role="dialog" aria-label="Chats"
            initial={{x: -280, opacity: 0.8}} animate={{x: 0, opacity: 1}} exit={{x: -280, opacity: 0.8}}
            transition={{type: 'spring', stiffness: 420, damping: 36}}
            onClick={event => event.stopPropagation()}>
            <div className="thread-drawer-header">
              <strong>Chats</strong>
              <button type="button" className="icon-button" aria-label="Close chats" onClick={onClose}>
                <X size={18}/>
              </button>
            </div>
            <form className="thread-new-form" onSubmit={handleCreate}>
              <input
                type="text"
                placeholder="New chat name (e.g. Private)"
                value={newName}
                maxLength={60}
                disabled={!connected || creating}
                onChange={event => setNewName(event.target.value)}
                aria-label="New chat name"
              />
              <button type="submit" className="button primary" disabled={!connected || creating || !newName.trim()}>
                <Plus size={15}/> New
              </button>
            </form>
            {!connected && <p className="thread-offline-hint">Reconnect to create or edit chats.</p>}
            <ul className="thread-list" aria-label="Chat list">
              {threads.map(thread => {
                const active = thread.id === activeThreadId
                const editing = editingId === thread.id
                const isPrivate = /private|secret|vault|personal|docs|doc/i.test(thread.name)
                return (
                  <li key={thread.id} className={'thread-item' + (active ? ' active' : '')}>
                    {editing ? (
                      <form className="thread-rename-form" onSubmit={event => { event.preventDefault(); void handleRename(thread.id) }}>
                        <input
                          type="text"
                          value={editingName}
                          maxLength={60}
                          autoFocus
                          onChange={event => setEditingName(event.target.value)}
                          onKeyDown={event => { if (event.key === 'Escape') setEditingId(null) }}
                        />
                        <button type="submit" className="icon-button" aria-label="Save chat name"><Check size={16}/></button>
                        <button type="button" className="icon-button" aria-label="Cancel rename" onClick={() => setEditingId(null)}><X size={16}/></button>
                      </form>
                    ) : (
                      <>
                        <button type="button" className="thread-select" onClick={() => { onSelect(thread.id); onClose() }}>
                          <span className="thread-icon">
                            {thread.is_default ? <MessageSquare size={16}/> : isPrivate ? <FolderLock size={16}/> : <MessageSquare size={16}/>}
                          </span>
                          <span className="thread-meta">
                            <strong>
                              {thread.name}
                              {thread.is_default && <em className="thread-badge">Default</em>}
                            </strong>
                            <small>{thread.last_preview || (thread.is_default ? 'Daily messages & files' : 'Empty chat')}</small>
                          </span>
                        </button>
                        {!thread.is_default && connected && (
                          <div className="thread-actions">
                            <button type="button" className="icon-button" aria-label={'Rename ' + thread.name}
                              onClick={() => { setEditingId(thread.id); setEditingName(thread.name) }}>
                              <Pencil size={14}/>
                            </button>
                            <button type="button" className="icon-button danger" aria-label={'Delete ' + thread.name}
                              onClick={() => onDelete(thread)}>
                              <Trash2 size={14}/>
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
            <p className="thread-footer-note">Temp stays pinned by default — nothing is automatically deleted.</p>
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
