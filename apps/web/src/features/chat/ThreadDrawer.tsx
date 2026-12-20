import {useEffect, useRef, useState, type FormEvent, type PointerEvent} from 'react'
import {AnimatePresence, motion} from 'framer-motion'
import {Check, FolderLock, LoaderCircle, MessageSquare, MoreVertical, Pencil, Plus, Search, Trash2, X} from 'lucide-react'
import type {Thread} from '../../shared/api'
import {openActionMenu} from '../transfers/files'

export function ChatRowMenu({
  thread,
  active,
  connected,
  compact = false,
  onSelect,
  onRename,
  onDelete,
  onSearch,
  notify,
}: {
  thread: Thread
  active: boolean
  connected: boolean
  compact?: boolean
  onSelect: () => void
  onRename: (threadId: string, name: string) => Promise<void>
  onDelete: (thread: Thread) => void
  onSearch: (threadId: string) => void
  notify: (message: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [editingName, setEditingName] = useState(thread.name)
  const [menuOpen, setMenuOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const hold = useRef<{timer: number; x: number; y: number; pointer: number} | null>(null)
  const longPressed = useRef(false)
  const isPrivate = /private|secret|vault|personal|docs|doc/i.test(thread.name)

  useEffect(() => () => cancelHold(), [])
  useEffect(() => {
    if (!menuOpen) return
    const close = () => menu.current?.hidePopover()
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [menuOpen])

  function cancelHold() {
    if (hold.current) window.clearTimeout(hold.current.timer)
    hold.current = null
  }

  function showMenu(focus = false, point?: {x: number; y: number}) {
    const popup = menu.current
    const button = trigger.current
    if (!popup || !button) return
    if (popup.matches(':popover-open')) {
      if (!point) return
      popup.hidePopover()
    }
    openActionMenu(popup, button, true, focus, point)
  }

  function press(event: PointerEvent<HTMLElement>) {
    if (editing || menu.current?.contains(event.target as Node) || trigger.current?.contains(event.target as Node)) return
    longPressed.current = false
    cancelHold()
    if (event.pointerType !== 'touch' || !event.isPrimary) return
    const timer = window.setTimeout(() => {
      longPressed.current = true
      showMenu(false, {x: event.clientX, y: event.clientY})
    }, 500)
    hold.current = {timer, x: event.clientX, y: event.clientY, pointer: event.pointerId}
  }

  function move(event: PointerEvent<HTMLElement>) {
    const current = hold.current
    if (current?.pointer === event.pointerId && Math.hypot(event.clientX - current.x, event.clientY - current.y) > 10) {
      cancelHold()
    }
  }

  function choose(action: () => void, restoreFocus = true) {
    menu.current?.hidePopover()
    if (restoreFocus) trigger.current?.focus({preventScroll: true})
    action()
  }

  async function submitRename(event: FormEvent) {
    event.preventDefault()
    const trimmed = editingName.trim()
    if (!trimmed) return
    if (trimmed === thread.name) { setEditing(false); return }
    try {
      await onRename(thread.id, trimmed)
      setEditing(false)
    } catch (error) {
      notify((error as Error).message)
    }
  }

  if (editing) {
    return (
      <form className={'thread-rename-form' + (compact ? ' compact' : '')} onSubmit={submitRename}>
        <input
          type="text"
          value={editingName}
          maxLength={60}
          autoFocus
          autoComplete="off"
          enterKeyHint="done"
          placeholder="Chat name"
          aria-label={'Rename ' + thread.name}
          onChange={event => setEditingName(event.target.value)}
          onKeyDown={event => { if (event.key === 'Escape') { setEditing(false); setEditingName(thread.name) } }}
        />
        <button type="submit" className="icon-button" aria-label="Save chat name"><Check size={15}/></button>
        <button type="button" className="icon-button" aria-label="Cancel rename" onClick={() => { setEditing(false); setEditingName(thread.name) }}><X size={15}/></button>
      </form>
    )
  }

  return (
    <div
      className={(compact ? 'sidebar-thread-row' : 'thread-item') + (active ? ' active' : '')}
      onPointerDown={press}
      onPointerMove={move}
      onPointerUp={cancelHold}
      onPointerCancel={cancelHold}
      onContextMenu={event => {
        if (menu.current?.contains(event.target as Node)) return
        event.preventDefault()
        if (longPressed.current || (event.nativeEvent instanceof globalThis.PointerEvent && event.nativeEvent.pointerType === 'touch')) return
        const byPointer = event.button === 2
        showMenu(!byPointer, byPointer ? {x: event.clientX, y: event.clientY} : undefined)
      }}
      onClickCapture={event => {
        if (!longPressed.current || menu.current?.contains(event.target as Node)) return
        longPressed.current = false
        event.preventDefault()
        event.stopPropagation()
        showMenu()
      }}>
      {compact ? (
        <button type="button" className="sidebar-thread-btn" onClick={onSelect}>
          <span className="sidebar-thread-name">{thread.name}</span>
          {thread.is_default && <small>Default</small>}
        </button>
      ) : (
        <button type="button" className="thread-select" onClick={onSelect}>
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
      )}
      <button
        type="button"
        ref={trigger}
        className={'icon-button thread-dots' + (menuOpen ? ' open' : '')}
        title={'Options for ' + thread.name}
        aria-label={'Options for ' + thread.name}
        aria-expanded={menuOpen}
        aria-controls={'thread-menu-' + (compact ? 'sb-' : 'dr-') + thread.id}
        onClick={event => {
          event.stopPropagation()
          if (menu.current?.matches(':popover-open')) menu.current.hidePopover()
          else showMenu(event.detail === 0)
        }}>
        <MoreVertical size={compact ? 15 : 16}/>
      </button>
      <div
        ref={menu}
        id={'thread-menu-' + (compact ? 'sb-' : 'dr-') + thread.id}
        className="message-menu thread-menu"
        popover="auto"
        role="group"
        aria-label={'Actions for ' + thread.name}
        onToggle={event => setMenuOpen(event.currentTarget.matches(':popover-open'))}
        onKeyDown={event => { if (event.key === 'Escape') trigger.current?.focus({preventScroll: true}) }}>
        <button type="button" onClick={() => choose(() => onSearch(thread.id), false)}>
          <Search size={15}/> Search in chat
        </button>
        {!thread.is_default && connected && (
          <>
            <button type="button" onClick={() => choose(() => { setEditingName(thread.name); setEditing(true) }, false)}>
              <Pencil size={15}/> Rename chat
            </button>
            <button type="button" className="danger" onClick={() => choose(() => onDelete(thread), false)}>
              <Trash2 size={15}/> Delete chat
            </button>
          </>
        )}
        {!thread.is_default && !connected && (
          <div className="thread-menu-note">Reconnect to rename or delete</div>
        )}
        {thread.is_default && (
          <div className="thread-menu-note">Default chat (pinned)</div>
        )}
      </div>
    </div>
  )
}

type Props = {
  open: boolean
  threads: Thread[]
  activeThreadId: string
  connected: boolean
  onSelect: (threadId: string) => void
  onCreate: (name: string) => Promise<void>
  onRename: (threadId: string, name: string) => Promise<void>
  onDelete: (thread: Thread) => void
  onSearchInThread: (threadId: string) => void
  onClose: () => void
  notify: (message: string) => void
}

export function ThreadDrawer({
  open, threads, activeThreadId, connected, onSelect, onCreate, onRename, onDelete, onSearchInThread, onClose, notify,
}: Props) {
  const [newName, setNewName] = useState('')
  const [filter, setFilter] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) {
      setFilter('')
      setCreateError('')
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onBack = (event: Event) => {
      if (event.defaultPrevented || document.querySelector('dialog:modal, :popover-open')) return
      event.preventDefault()
      onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('dialog:modal, :popover-open')) onClose()
    }
    document.addEventListener('lt:back', onBack)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('lt:back', onBack)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, onClose])

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    const trimmed = newName.trim()
    if (!trimmed) {
      setCreateError('Enter a chat name')
      inputRef.current?.focus()
      return
    }
    if (creating) return
    setCreating(true)
    setCreateError('')
    try {
      await onCreate(trimmed)
      setNewName('')
      onClose()
    } catch (error) {
      const msg = (error as Error).message || 'Could not create chat'
      setCreateError(msg)
      notify(msg)
    } finally {
      setCreating(false)
    }
  }

  const trimmedFilter = filter.trim().toLowerCase()
  const visibleThreads = trimmedFilter
    ? threads.filter(t => t.name.toLowerCase().includes(trimmedFilter) || (t.last_preview || '').toLowerCase().includes(trimmedFilter))
    : threads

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
                ref={inputRef}
                type="text"
                placeholder="New chat name…"
                value={newName}
                maxLength={60}
                autoComplete="off"
                enterKeyHint="done"
                disabled={creating}
                onChange={event => { setNewName(event.target.value); if (createError) setCreateError('') }}
                aria-label="Chat name"
              />
              <button type="submit" className="button primary" disabled={creating}>
                {creating ? <LoaderCircle className="spin" size={15}/> : <Plus size={15}/>}
                {creating ? 'Creating' : 'Create'}
              </button>
            </form>
            {createError && <p className="thread-error" role="alert">{createError}</p>}
            {threads.length > 4 && (
              <label className="search-field thread-filter-field">
                <Search size={15} aria-hidden="true"/>
                <input
                  type="search"
                  placeholder="Find a chat…"
                  value={filter}
                  onChange={event => setFilter(event.target.value)}
                  aria-label="Find a chat"
                />
              </label>
            )}
            {!connected && <p className="thread-offline-hint">Reconnect to create or edit chats.</p>}
            <ul className="thread-list" aria-label="Chat list">
              {visibleThreads.map(thread => (
                <li key={thread.id}>
                  <ChatRowMenu
                    thread={thread}
                    active={thread.id === activeThreadId}
                    connected={connected}
                    onSelect={() => { onSelect(thread.id); onClose() }}
                    onRename={onRename}
                    onDelete={onDelete}
                    onSearch={id => { onSearchInThread(id); onClose() }}
                    notify={notify}
                  />
                </li>
              ))}
              {visibleThreads.length === 0 && (
                <li className="thread-empty-filter">No chats match "{filter.trim()}"</li>
              )}
            </ul>
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
