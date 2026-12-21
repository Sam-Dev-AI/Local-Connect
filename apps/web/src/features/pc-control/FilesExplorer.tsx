import {useCallback, useEffect, useMemo, useRef, useState, type PointerEvent} from 'react'
import {useVirtualizer} from '@tanstack/react-virtual'
import {AnimatePresence, motion} from 'framer-motion'
import {
  Check,
  CheckSquare,
  ClipboardPaste,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUpDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode,
  FileText,
  Folder,
  FolderInput,
  FolderPlus,
  HardDrive,
  Image as ImageIcon,
  LayoutGrid,
  List,
  LoaderCircle,
  MessageSquare,
  MoreVertical,
  Music,
  Pencil,
  Play,
  RefreshCw,
  Scissors,
  Search,
  Share2,
  Trash2,
  Upload,
  Video,
  X,
} from 'lucide-react'
import {ConfirmDialog} from '../../shared/ConfirmDialog'
import {
  canUseNativePcUpload,
  formatBytes,
  formatShortDate,
  isBlockedOpenExt,
  isPcPinLockedError,
  openPcItemOnPhone,
  pcApi,
  pcDownloadUrl,
  pcPreviewUrl,
  pickAndUploadToPcNative,
  readSystemClipboardText,
  saveMultiPcItemsToPhone,
  savePcItemToPhone,
  shareMultiPcItemsToApp,
  sharePcItemToApp,
  uploadFileToPc,
  type BreadcrumbItem,
  type DriveInfo,
  type FsEntry,
  type FsMetaPreview,
  type FsSort,
  type FsSortDir,
  type FsTextPreview,
  type QuickAccessItem,
} from './pcApi'
import {
  getCachedDrives,
  getCachedFolder,
  setCachedDrives,
  setCachedFolder,
} from './pcSessionCache'

function EntryGlyph({entry, size = 20}: {entry: FsEntry; size?: number}) {
  if (entry.is_dir) return <Folder size={size} aria-hidden="true"/>
  switch (entry.kind) {
    case 'photo': return <ImageIcon size={size} aria-hidden="true"/>
    case 'video': return <Video size={size} aria-hidden="true"/>
    case 'audio': return <Music size={size} aria-hidden="true"/>
    case 'pdf': return <FileText size={size} aria-hidden="true"/>
    case 'text': return <FileCode size={size} aria-hidden="true"/>
    case 'archive': return <FileArchive size={size} aria-hidden="true"/>
    default: return <File size={size} aria-hidden="true"/>
  }
}

function PreviewPane({
  entry,
  onStream,
  onOpenOnPhone,
  onClose,
  notify,
  onPinLocked,
  hideActionButtons = false,
}: {
  entry: FsEntry
  onStream: (item: FsEntry) => void
  onOpenOnPhone: (item: FsEntry) => void
  onClose?: () => void
  notify: (msg: string) => void
  onPinLocked: () => void
  hideActionButtons?: boolean
}) {
  const [textData, setTextData] = useState<FsTextPreview | null>(null)
  const [metaData, setMetaData] = useState<FsMetaPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setTextData(null)
    setMetaData(null)
    setError('')
    if (entry.is_dir || entry.kind === 'photo' || entry.kind === 'archive' || entry.kind === 'other') return
    const controller = new AbortController()
    setLoading(true)
    void pcApi.previewMeta(entry.path, controller.signal)
      .then(data => {
        if (controller.signal.aborted) return
        if (data.kind === 'text') setTextData(data)
        else setMetaData(data)
      })
      .catch(err => {
        if (controller.signal.aborted) return
        if (isPcPinLockedError(err)) {
          onPinLocked()
          return
        }
        setError((err as Error).message || 'Preview unavailable')
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [entry.path, entry.is_dir, entry.kind, onPinLocked])

  if (entry.is_dir) {
    return (
      <div className="fe-preview-box" style={{padding: 20, gap: 6, color: 'var(--muted)'}}>
        <Folder size={34}/>
        <strong style={{color: 'var(--ink)', fontSize: 14}}>{entry.name}</strong>
        <small>Folder · Modified {formatShortDate(entry.mtime)}</small>
      </div>
    )
  }

  if (entry.kind === 'photo') {
    return (
      <div className="fe-preview-box">
        <img
          src={pcPreviewUrl(entry.path, 960)}
          alt={entry.name}
          onError={() => setError('Could not load image preview')}
        />
        {error && <small style={{padding: 12, color: 'var(--danger)'}}>{error}</small>}
      </div>
    )
  }

  if (entry.kind === 'audio' || entry.kind === 'video') {
    return (
      <div className="fe-preview-box" style={{padding: 20, gap: 10}}>
        {entry.kind === 'video' ? <Video size={34} style={{color: 'var(--accent)'}}/> : <Music size={34} style={{color: 'var(--accent)'}}/>}
        <strong style={{fontSize: 13.5, textAlign: 'center', overflowWrap: 'anywhere'}}>{entry.name}</strong>
        <small style={{color: 'var(--muted)'}}>{formatBytes(entry.size)} · {entry.ext.toUpperCase().replace('.', '')}</small>
        <button type="button" className="button primary" style={{minHeight: 42}} onClick={() => onStream(entry)}>
          <Play size={16}/> {entry.native_playable ? 'Stream now' : 'Open player'}
        </button>
      </div>
    )
  }

  if (entry.kind === 'pdf') {
    if (hideActionButtons) {
      return (
        <p className="pc-preview-note">
          Opens temporarily in your phone's PDF viewer. Tap Save to keep a copy in Downloads.
        </p>
      )
    }
    return (
      <div className="fe-preview-box" style={{padding: 20, gap: 10}}>
        <FileText size={34} style={{color: 'var(--accent)'}}/>
        <strong style={{fontSize: 13.5, textAlign: 'center'}}>{entry.name}</strong>
        <small style={{color: 'var(--muted)'}}>PDF document · {formatBytes(entry.size)}</small>
        <div style={{display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center'}}>
          <button type="button" className="button primary" style={{minHeight: 40}} onClick={() => onOpenOnPhone(entry)}>
            <ExternalLink size={15}/> Open PDF
          </button>
        </div>
      </div>
    )
  }

  if (entry.kind === 'text') {
    if (loading) {
      return (
        <div className="fe-preview-box" style={{padding: 20}}>
          <LoaderCircle className="spin" size={20}/>
        </div>
      )
    }
    if (error) {
      return <div className="fe-preview-box" style={{padding: 16, color: 'var(--danger)', fontSize: 13}}>{error}</div>
    }
    if (textData) {
      return (
        <div className="fe-preview-box" style={{display: 'flex', flexDirection: 'column', alignItems: 'stretch'}}>
          <pre className="fe-preview-text">{textData.content}</pre>
          {textData.truncated && (
            <small style={{padding: '6px 10px', borderTop: '1px solid var(--line)', color: 'var(--muted)'}}>
              Showing first 256 KB. Download to view the full file.
            </small>
          )}
        </div>
      )
    }
  }

  return (
    <div className="fe-preview-box" style={{padding: 20, gap: 8, color: 'var(--muted)'}}>
      <EntryGlyph entry={entry} size={32}/>
      <small>{metaData?.mime || entry.mime || 'File'} · {formatBytes(entry.size)}</small>
      <div style={{display: 'flex', gap: 8}}>
        <button type="button" className="button primary" style={{minHeight: 40}} onClick={() => onOpenOnPhone(entry)}>
          <ExternalLink size={15}/> Open with app
        </button>
        {onClose && (
          <button type="button" className="button secondary" style={{minHeight: 40}} onClick={() => notify('Select Open on PC from actions to launch')}>
            Close
          </button>
        )}
      </div>
    </div>
  )
}

function FolderPickerModal({
  mode,
  source,
  drives,
  initialDir,
  onCancel,
  onConfirm,
}: {
  mode: 'move' | 'copy'
  source: FsEntry
  drives: DriveInfo[]
  initialDir: string
  onCancel: () => void
  onConfirm: (destinationDir: string, conflict: 'rename' | 'skip' | 'overwrite') => void
}) {
  const [dir, setDir] = useState(initialDir)
  const [parent, setParent] = useState<string | null>(null)
  const [folders, setFolders] = useState<FsEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [conflict, setConflict] = useState<'rename' | 'skip' | 'overwrite'>('rename')
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    setLoading(true)
    setError('')
    void pcApi.list(dir, 'name', 'asc', false)
      .then(res => {
        if (!live) return
        setParent(res.parent)
        setFolders(res.items.filter(i => i.is_dir && i.path !== source.path))
      })
      .catch(err => { if (live) setError((err as Error).message || 'Could not browse folder') })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [dir, source.path])

  return (
    <div className="pc-modal-backdrop" onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
      <div className="pc-modal" role="dialog" aria-modal="true" aria-label={mode === 'move' ? 'Move item' : 'Copy item'}>
        <div className="pc-modal-head">
          <h2>{mode === 'move' ? 'Move' : 'Copy'} "{source.name}"</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={onCancel}><X size={18}/></button>
        </div>

        <div className="fe-chip-row">
          {drives.map(drive => (
            <button
              key={drive.path}
              type="button"
              className={'fe-chip' + (dir.toLowerCase().startsWith(drive.path.toLowerCase()) ? ' active' : '')}
              onClick={() => setDir(drive.path)}
            >
              <HardDrive size={14}/> {drive.letter}
            </button>
          ))}
        </div>

        <div style={{fontSize: 12, color: 'var(--muted)', overflowWrap: 'anywhere', padding: '4px 8px', background: 'var(--canvas)', borderRadius: 7, border: '1px solid var(--line)'}}>
          Destination: <strong style={{color: 'var(--ink)'}}>{dir}</strong>
        </div>

        <div className="fe-picker-list">
          {parent && (
            <button type="button" className="fe-picker-row" onClick={() => setDir(parent)}>
              <ArrowLeft size={16}/> Up to parent folder
            </button>
          )}
          {loading ? (
            <div style={{padding: 16, display: 'flex', justifyContent: 'center'}}><LoaderCircle className="spin" size={18}/></div>
          ) : error ? (
            <div style={{padding: 14, color: 'var(--danger)', fontSize: 13}}>{error}</div>
          ) : folders.length === 0 ? (
            <div style={{padding: 14, color: 'var(--muted)', fontSize: 13}}>No subfolders here.</div>
          ) : (
            folders.map(folder => (
              <button key={folder.path} type="button" className="fe-picker-row" onClick={() => setDir(folder.path)}>
                <Folder size={16} style={{color: '#6b562a'}}/>
                <span style={{flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>{folder.name}</span>
                <ChevronRight size={15} style={{color: 'var(--muted)'}}/>
              </button>
            ))
          )}
        </div>

        <div className="pc-field">
          <label htmlFor="pc-conflict-mode">If an item already exists</label>
          <select id="pc-conflict-mode" value={conflict} onChange={event => setConflict(event.target.value as 'rename' | 'skip' | 'overwrite')}>
            <option value="rename">Keep both (rename)</option>
            <option value="skip">Skip existing</option>
            <option value="overwrite">Replace existing</option>
          </select>
        </div>

        <div className="pc-modal-actions">
          <button type="button" className="button secondary" onClick={onCancel}>Cancel</button>
          <button type="button" className="button primary" onClick={() => onConfirm(dir, conflict)}>
            {mode === 'move' ? 'Move here' : 'Copy here'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function FilesExplorer({
  enabled,
  mediaStreamEnabled,
  notify,
  onStream,
  onPinLocked,
  onRegisterBack,
}: {
  enabled: boolean
  mediaStreamEnabled: boolean
  notify: (message: string) => void
  onStream: (entry: FsEntry) => void
  onPinLocked: () => void
  onRegisterBack?: (handler: () => boolean) => void
}) {
  const [drives, setDrives] = useState<DriveInfo[]>(() => getCachedDrives()?.drives ?? [])
  const [quickAccess, setQuickAccess] = useState<QuickAccessItem[]>(() => getCachedDrives()?.quick_access ?? [])
  const [currentPath, setCurrentPath] = useState('')
  const [parentPath, setParentPath] = useState<string | null>(null)
  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbItem[]>([])
  const [items, setItems] = useState<FsEntry[]>([])
  const [sort, setSort] = useState<FsSort>('name')
  const [dir, setDir] = useState<FsSortDir>('asc')
  const [showHidden, setShowHidden] = useState(false)
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list')
  const [searchInput, setSearchInput] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchTruncated, setSearchTruncated] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [offlineBanner, setOfflineBanner] = useState(false)
  const [clipboard, setClipboard] = useState<{mode: 'copy' | 'move'; items: FsEntry[]} | null>(null)
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set())
  const [recycleBulkTarget, setRecycleBulkTarget] = useState<FsEntry[] | null>(null)
  const multiSelectMode = selectedPaths.size > 0
  const scrollRef = useRef<HTMLDivElement>(null)
  const holdRef = useRef<{timer: number; x: number; y: number; path: string} | null>(null)
  const longPressedRef = useRef(false)
  const lastTapRef = useRef<{path: string; time: number} | null>(null)
  const singleTapTimerRef = useRef<number | undefined>(undefined)
  const searchDebounceRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current)
    }
  }, [])

  const [selected, setSelected] = useState<FsEntry | null>(null)
  const [sheetItem, setSheetItem] = useState<FsEntry | null>(null)
  const [previewModalItem, setPreviewModalItem] = useState<FsEntry | null>(null)
  const [mkdirOpen, setMkdirOpen] = useState(false)
  const [mkdirName, setMkdirName] = useState('')
  const [renameItem, setRenameItem] = useState<FsEntry | null>(null)
  const [renameName, setRenameName] = useState('')
  const [transferModal, setTransferModal] = useState<{mode: 'move' | 'copy'; item: FsEntry} | null>(null)
  const [recycleTarget, setRecycleTarget] = useState<FsEntry | null>(null)
  const [busy, setBusy] = useState(false)
  const [uploadState, setUploadState] = useState<{name: string; loaded: number; total: number} | null>(null)
  const uploadAbortRef = useRef<(() => void) | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const listAbortRef = useRef<AbortController | null>(null)

  const loadDrives = useCallback(async () => {
    if (!enabled) {
      setLoading(false)
      return
    }
    const cached = getCachedDrives()
    if (cached && !currentPath) {
      setDrives(cached.drives)
      setQuickAccess(cached.quick_access)
      const preferred = cached.quick_access.find(q => q.name === 'Downloads')
        ?? cached.quick_access[0]
        ?? cached.drives[0]
      if (preferred) setCurrentPath(preferred.path)
    }
    try {
      const data = await pcApi.drives()
      setCachedDrives(data)
      setDrives(data.drives)
      setQuickAccess(data.quick_access)
      setOfflineBanner(false)
      if (!currentPath) {
        const preferred = data.quick_access.find(q => q.name === 'Downloads')
          ?? data.quick_access[0]
          ?? data.drives[0]
        if (preferred) setCurrentPath(preferred.path)
        else setLoading(false)
      }
    } catch (err) {
      if (isPcPinLockedError(err)) {
        onPinLocked()
        return
      }
      if (cached) setOfflineBanner(true)
      else setError((err as Error).message || 'Could not load host drives')
      setLoading(false)
    }
  }, [enabled, currentPath, onPinLocked])

  useEffect(() => {
    void loadDrives()
  }, [loadDrives])

  const loadFolder = useCallback(async (targetPath: string) => {
    if (!enabled || !targetPath) return
    listAbortRef.current?.abort()
    const controller = new AbortController()
    listAbortRef.current = controller

    // Serve cached folder immediately for instant smooth navigation (and offline safety)
    const cached = getCachedFolder(targetPath, sort, dir, showHidden)
    if (cached) {
      setParentPath(cached.parent)
      setBreadcrumbs(cached.breadcrumbs)
      setItems(cached.items)
      setLoading(false)
    } else {
      setLoading(true)
    }
    setError('')
    try {
      const res = await pcApi.list(targetPath, sort, dir, showHidden, controller.signal)
      if (controller.signal.aborted) return
      setCachedFolder(targetPath, sort, dir, showHidden, res)
      setParentPath(res.parent)
      setBreadcrumbs(res.breadcrumbs)
      setItems(res.items)
      setOfflineBanner(false)
      setSelected(prev => (prev ? res.items.find(i => i.path === prev.path) ?? null : null))
    } catch (err) {
      if (controller.signal.aborted) return
      if (isPcPinLockedError(err)) {
        onPinLocked()
        return
      }
      if (cached) {
        setOfflineBanner(true)
      } else {
        setError((err as Error).message || 'Could not open folder')
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [enabled, sort, dir, showHidden, onPinLocked])

  // Auto-resync cached folder cleanly when network reconnects while still in Mode 1
  useEffect(() => {
    const onReconnect = () => {
      if (currentPath && !searchQuery) void loadFolder(currentPath)
      void loadDrives()
    }
    window.addEventListener('online', onReconnect)
    window.addEventListener('lt:route-change', onReconnect)
    return () => {
      window.removeEventListener('online', onReconnect)
      window.removeEventListener('lt:route-change', onReconnect)
    }
  }, [currentPath, searchQuery, loadFolder, loadDrives])

  const runSearch = useCallback(async (rootPath: string, query: string) => {
    if (!enabled || !rootPath || !query.trim()) return
    listAbortRef.current?.abort()
    const controller = new AbortController()
    listAbortRef.current = controller
    setLoading(true)
    setError('')
    try {
      const res = await pcApi.search(rootPath, query, controller.signal)
      if (controller.signal.aborted) return
      setItems(res.items)
      setSearchTruncated(res.truncated)
    } catch (err) {
      if (controller.signal.aborted) return
      if (isPcPinLockedError(err)) {
        onPinLocked()
        return
      }
      setError((err as Error).message || 'Search failed')
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [enabled, onPinLocked])

  useEffect(() => {
    if (!currentPath) return
    if (searchQuery) void runSearch(currentPath, searchQuery)
    else void loadFolder(currentPath)
  }, [currentPath, searchQuery, loadFolder, runSearch])

  useEffect(() => {
    if (!onRegisterBack) return
    onRegisterBack(() => {
      if (previewModalItem) { setPreviewModalItem(null); return true }
      if (sheetItem) { setSheetItem(null); return true }
      if (mkdirOpen) { setMkdirOpen(false); return true }
      if (renameItem) { setRenameItem(null); return true }
      if (transferModal) { setTransferModal(null); return true }
      if (recycleTarget) { setRecycleTarget(null); return true }
      if (recycleBulkTarget) { setRecycleBulkTarget(null); return true }
      if (selectedPaths.size > 0) { setSelectedPaths(new Set()); return true }
      if (searchQuery) { setSearchQuery(''); setSearchInput(''); return true }
      if (parentPath) { setCurrentPath(parentPath); return true }
      return false
    })
  }, [onRegisterBack, previewModalItem, sheetItem, mkdirOpen, renameItem, transferModal, recycleTarget, recycleBulkTarget, selectedPaths.size, searchQuery, parentPath])

  function navigateTo(nextPath: string) {
    setSearchQuery('')
    setSearchInput('')
    setSearchTruncated(false)
    setSelectedPaths(new Set())
    setCurrentPath(nextPath)
  }

  function toggleSelectedPath(path: string) {
    setSelectedPaths(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  function cancelHold() {
    if (holdRef.current) window.clearTimeout(holdRef.current.timer)
    holdRef.current = null
  }

  function startHold(event: PointerEvent<HTMLElement>, entry: FsEntry) {
    longPressedRef.current = false
    cancelHold()
    if (event.pointerType !== 'touch' || !event.isPrimary) return
    const timer = window.setTimeout(() => {
      longPressedRef.current = true
      setSelectedPaths(prev => {
        const next = new Set(prev)
        next.add(entry.path)
        return next
      })
    }, 450)
    holdRef.current = {timer, x: event.clientX, y: event.clientY, path: entry.path}
  }

  function moveHold(event: PointerEvent<HTMLElement>) {
    const h = holdRef.current
    if (h && Math.hypot(event.clientX - h.x, event.clientY - h.y) > 10) cancelHold()
  }

  // Instant client-side filter while typing, debounced recursive server search
  const displayItems = useMemo(() => {
    const q = searchInput.trim().toLowerCase()
    if (!q || searchQuery) return items
    return items.filter(i => i.name.toLowerCase().includes(q))
  }, [items, searchInput, searchQuery])

  const selectedEntries = useMemo(
    () => items.filter(i => selectedPaths.has(i.path)),
    [items, selectedPaths],
  )

  const shouldVirtualize = viewMode === 'list' && displayItems.length >= 60
  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? displayItems.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 53,
    overscan: 8,
  })

  function handleEntryTap(entry: FsEntry) {
    if (longPressedRef.current) {
      longPressedRef.current = false
      return
    }
    if (multiSelectMode) {
      toggleSelectedPath(entry.path)
      return
    }
    setSelected(entry)
    if (entry.is_dir) {
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current)
      lastTapRef.current = null
      navigateTo(entry.path)
      return
    }

    const now = performance.now()
    const prevTap = lastTapRef.current
    if (prevTap && prevTap.path === entry.path && now - prevTap.time <= 340) {
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current)
      singleTapTimerRef.current = undefined
      lastTapRef.current = null
      void openOnPhone(entry)
      return
    }

    lastTapRef.current = {path: entry.path, time: now}
    if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current)
    singleTapTimerRef.current = window.setTimeout(() => {
      singleTapTimerRef.current = undefined
      if ((entry.kind === 'video' || entry.kind === 'audio') && mediaStreamEnabled) {
        onStream(entry)
        return
      }
      const wideSplit = window.matchMedia('(min-width: 820px), ((min-width: 640px) and (orientation: landscape))').matches
      if (!wideSplit) {
        if (entry.kind === 'photo' || entry.kind === 'text' || entry.kind === 'pdf') setPreviewModalItem(entry)
        else setSheetItem(entry)
      }
    }, 280)
  }

  function cycleSort() {
    const order: FsSort[] = ['name', 'mtime', 'size', 'type']
    if (dir === 'asc') {
      setDir('desc')
    } else {
      setDir('asc')
      setSort(prev => order[(order.indexOf(prev) + 1) % order.length])
    }
  }

  async function submitMkdir(event: React.FormEvent) {
    event.preventDefault()
    if (!mkdirName.trim() || !currentPath || busy) return
    setBusy(true)
    try {
      await pcApi.mkdir(currentPath, mkdirName.trim())
      setMkdirOpen(false)
      setMkdirName('')
      notify('Folder created')
      void loadFolder(currentPath)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not create folder')
    } finally {
      setBusy(false)
    }
  }

  async function submitRename(event: React.FormEvent) {
    event.preventDefault()
    if (!renameItem || !renameName.trim() || busy) return
    setBusy(true)
    try {
      await pcApi.rename(renameItem.path, renameName.trim())
      setRenameItem(null)
      notify('Renamed')
      void (searchQuery ? runSearch(currentPath, searchQuery) : loadFolder(currentPath))
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not rename item')
    } finally {
      setBusy(false)
    }
  }

  async function executeTransfer(destinationDir: string, conflict: 'rename' | 'skip' | 'overwrite') {
    if (!transferModal) return
    const {mode, item} = transferModal
    setTransferModal(null)
    setBusy(true)
    try {
      const res = mode === 'move'
        ? await pcApi.move(item.path, destinationDir, conflict)
        : await pcApi.copy(item.path, destinationDir, conflict)
      notify(res.skipped ? 'Skipped (already exists)' : mode === 'move' ? 'Moved item' : 'Copied item')
      void (searchQuery ? runSearch(currentPath, searchQuery) : loadFolder(currentPath))
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || `Could not ${mode} item`)
    } finally {
      setBusy(false)
    }
  }

  async function executeRecycle(entry: FsEntry) {
    setBusy(true)
    try {
      await pcApi.recycle(entry.path)
      setSelected(prev => (prev?.path === entry.path ? null : prev))
      notify(`Moved "${entry.name}" to Recycle Bin`)
      void (searchQuery ? runSearch(currentPath, searchQuery) : loadFolder(currentPath))
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not move item to Recycle Bin')
    } finally {
      setBusy(false)
    }
  }

  async function sendToChat(entry: FsEntry) {
    try {
      await pcApi.sendToChat(entry.path)
      notify(`Sent "${entry.name}" to chat`)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not send file to chat')
    }
  }

  async function openOnPc(entry: FsEntry) {
    try {
      await pcApi.openOnPc(entry.path)
      notify(`Opened "${entry.name}" on laptop`)
    } catch (err) {
      if (isPcPinLockedError(err)) onPinLocked()
      else notify((err as Error).message || 'Could not open item on laptop')
    }
  }

  async function openOnPhone(entry: FsEntry) {
    if (entry.is_dir) {
      navigateTo(entry.path)
      return
    }
    try {
      notify(`Opening "${entry.name}"…`)
      const handled = await openPcItemOnPhone(entry)
      if (!handled) {
        window.open(pcDownloadUrl(entry.path, true), '_blank', 'noopener,noreferrer')
      }
    } catch (err) {
      notify((err as Error).message || 'Could not open file on phone')
    }
  }

  async function saveToPhone(entry: FsEntry) {
    try {
      notify(entry.is_dir ? `Preparing "${entry.name}.zip"…` : `Saving "${entry.name}"…`)
      await savePcItemToPhone(entry)
      notify(entry.is_dir ? `Saved "${entry.name}.zip" to Downloads` : `Saved "${entry.name}" to Downloads`)
    } catch (err) {
      notify((err as Error).message || 'Could not save to phone')
    }
  }

  async function shareToApp(entry: FsEntry) {
    try {
      const handled = await sharePcItemToApp(entry)
      if (!handled) {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(entry.path)
          notify('Copied path to clipboard')
        } else {
          await saveToPhone(entry)
        }
      }
    } catch (err) {
      notify((err as Error).message || 'Could not share item')
    }
  }

  async function copyPathToClipboard(entry: FsEntry) {
    try {
      await navigator.clipboard.writeText(entry.path)
      notify('Copied path')
    } catch {
      notify(entry.path)
    }
  }

  async function pasteClipboardHere() {
    if (!clipboard || !currentPath || busy) return
    const {mode, items: staged} = clipboard
    setBusy(true)
    let ok = 0
    let skipped = 0
    try {
      for (const item of staged) {
        try {
          const res = mode === 'move'
            ? await pcApi.move(item.path, currentPath, 'rename')
            : await pcApi.copy(item.path, currentPath, 'rename')
          if (res.skipped) skipped++
          else ok++
        } catch (err) {
          if (isPcPinLockedError(err)) { onPinLocked(); return }
        }
      }
      if (mode === 'move') setClipboard(null)
      notify(ok > 0
        ? `${mode === 'move' ? 'Moved' : 'Pasted'} ${ok} item${ok === 1 ? '' : 's'}${skipped ? ` (${skipped} skipped)` : ''}`
        : 'Nothing to paste')
      void loadFolder(currentPath)
    } finally {
      setBusy(false)
    }
  }

  async function bulkSaveToPhone(entries: FsEntry[]) {
    if (!entries.length) return
    try {
      notify(entries.length === 1 ? `Saving "${entries[0].name}"…` : `Preparing ZIP of ${entries.length} items…`)
      await saveMultiPcItemsToPhone(entries)
      notify(entries.length === 1 ? 'Saved to Downloads' : `Saved ${entries.length} items as ZIP`)
      setSelectedPaths(new Set())
    } catch (err) {
      notify((err as Error).message || 'Could not save selection')
    }
  }

  async function bulkShareToApp(entries: FsEntry[]) {
    if (!entries.length) return
    try {
      const handled = await shareMultiPcItemsToApp(entries)
      if (!handled) await bulkSaveToPhone(entries)
      else setSelectedPaths(new Set())
    } catch (err) {
      notify((err as Error).message || 'Could not share selection')
    }
  }

  async function bulkSendToChat(entries: FsEntry[]) {
    const fileOnly = entries.filter(e => !e.is_dir)
    if (!fileOnly.length) {
      notify('Select files to send to chat')
      return
    }
    let sent = 0
    for (const file of fileOnly) {
      try {
        await pcApi.sendToChat(file.path)
        sent++
      } catch (err) {
        if (isPcPinLockedError(err)) { onPinLocked(); return }
      }
    }
    setSelectedPaths(new Set())
    notify(`Sent ${sent} file${sent === 1 ? '' : 's'} to chat`)
  }

  async function bulkRecycle(entries: FsEntry[]) {
    if (!entries.length) return
    setBusy(true)
    let done = 0
    try {
      for (const item of entries) {
        try {
          await pcApi.recycle(item.path)
          done++
        } catch (err) {
          if (isPcPinLockedError(err)) { onPinLocked(); return }
        }
      }
      setSelectedPaths(new Set())
      notify(`Moved ${done} item${done === 1 ? '' : 's'} to Recycle Bin`)
      void (searchQuery ? runSearch(currentPath, searchQuery) : loadFolder(currentPath))
    } finally {
      setBusy(false)
    }
  }

  async function pasteMobileTextToFolder() {
    if (!currentPath || busy) return
    try {
      const text = (await readSystemClipboardText()).trim()
      if (!text) {
        notify('Clipboard is empty')
        return
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const file = new window.File([text], `pasted-${stamp}.txt`, {type: 'text/plain'})
      setUploadState({name: file.name, loaded: 0, total: file.size || 1})
      const job = uploadFileToPc(currentPath, file, (loaded, total) => {
        setUploadState({name: file.name, loaded, total})
      })
      uploadAbortRef.current = job.abort
      await job.promise
      setUploadState(null)
      notify(`Saved clipboard as "${file.name}"`)
      void loadFolder(currentPath)
    } catch (err) {
      setUploadState(null)
      notify((err as Error).message || 'Could not paste clipboard text')
    } finally {
      uploadAbortRef.current = null
    }
  }

  function triggerUpload() {
    if (!currentPath) return
    if (canUseNativePcUpload()) {
      setUploadState({name: 'Selecting files…', loaded: 0, total: 1})
      const job = pickAndUploadToPcNative(currentPath, (name, loaded, total) => {
        setUploadState({name, loaded, total: Math.max(1, total)})
      })
      uploadAbortRef.current = job.cancel
      void job.promise
        .then(count => {
          if (count > 0) {
            notify(`Uploaded ${count} file${count === 1 ? '' : 's'}`)
            void loadFolder(currentPath)
          }
        })
        .catch(err => notify((err as Error).message || 'Upload failed'))
        .finally(() => {
          uploadAbortRef.current = null
          setUploadState(null)
        })
      return
    }
    fileInputRef.current?.click()
  }

  async function handleUploadFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0 || !currentPath) return
    const files = Array.from(fileList)
    for (const file of files) {
      setUploadState({name: file.name, loaded: 0, total: file.size || 1})
      const job = uploadFileToPc(currentPath, file, (loaded, total) => {
        setUploadState({name: file.name, loaded, total})
      })
      uploadAbortRef.current = job.abort
      try {
        await job.promise
        notify(`Uploaded "${file.name}"`)
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          if (isPcPinLockedError(err)) { onPinLocked(); break }
          notify((err as Error).message || `Failed to upload ${file.name}`)
        }
      } finally {
        uploadAbortRef.current = null
      }
    }
    setUploadState(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
    void loadFolder(currentPath)
  }

  if (!enabled) {
    return (
      <div className="qe-section-scroll">
        <div className="fe-empty">
          <Folder size={26}/>
          <strong>File Explorer is disabled</strong>
          <span>Enable it from the host laptop PC Control settings.</span>
        </div>
      </div>
    )
  }

  const sortLabel = sort === 'name' ? 'Name' : sort === 'mtime' ? 'Date' : sort === 'size' ? 'Size' : 'Type'

  return (
    <div className="fe-root">
      <div className="fe-main">
        <div className="fe-toolbar">
          <div className="fe-chip-row" aria-label="Drives and quick access">
            {drives.map(drive => (
              <button
                key={drive.path}
                type="button"
                className={'fe-chip' + (currentPath.toLowerCase() === drive.path.toLowerCase() ? ' active' : '')}
                onClick={() => navigateTo(drive.path)}
              >
                <HardDrive size={14}/> {drive.letter}
              </button>
            ))}
            {quickAccess.map(item => (
              <button
                key={item.path}
                type="button"
                className={'fe-chip' + (currentPath.toLowerCase() === item.path.toLowerCase() ? ' active' : '')}
                onClick={() => navigateTo(item.path)}
              >
                {item.name}
              </button>
            ))}
          </div>

          <div className="fe-path-row">
            <button
              type="button"
              className="icon-button fe-tool-btn"
              aria-label="Go to parent folder"
              title="Up"
              disabled={!parentPath}
              onClick={() => { if (parentPath) navigateTo(parentPath) }}
            >
              <ArrowLeft size={17}/>
            </button>
            <nav className="fe-breadcrumbs" aria-label="Folder path">
              {breadcrumbs.map((crumb, index) => (
                <span key={crumb.path} style={{display: 'inline-flex', alignItems: 'center'}}>
                  {index > 0 && <ChevronRight size={13} style={{color: 'var(--muted)', flex: 'none'}}/>}
                  <button
                    type="button"
                    className={'fe-crumb' + (index === breadcrumbs.length - 1 ? ' current' : '')}
                    onClick={() => navigateTo(crumb.path)}
                  >
                    {crumb.name}
                  </button>
                </span>
              ))}
            </nav>
            <div className="fe-path-actions">
              <button
                type="button"
                className="icon-button fe-tool-btn"
                aria-label="New folder"
                title="New folder"
                onClick={() => { setMkdirName(''); setMkdirOpen(true) }}
              >
                <FolderPlus size={17}/>
              </button>
              <button
                type="button"
                className="icon-button fe-tool-btn"
                aria-label="Paste clipboard text as file"
                title="Paste text from clipboard"
                onClick={() => void pasteMobileTextToFolder()}
              >
                <ClipboardPaste size={16}/>
              </button>
              <button
                type="button"
                className="icon-button fe-tool-btn"
                aria-label="Upload file"
                title="Upload file from device"
                onClick={triggerUpload}
              >
                <Upload size={17}/>
              </button>
              <button
                type="button"
                className="icon-button fe-tool-btn"
                aria-label="Refresh folder"
                title="Refresh"
                onClick={() => { if (currentPath) void (searchQuery ? runSearch(currentPath, searchQuery) : loadFolder(currentPath)) }}
              >
                <RefreshCw size={16}/>
              </button>
            </div>
          </div>

          <div className="fe-search-row">
            <form
              className="search-field"
              style={{flex: 1}}
              onSubmit={event => {
                event.preventDefault()
                setSearchQuery(searchInput.trim())
              }}
            >
              <Search size={16}/>
              <input
                type="search"
                placeholder="Search in folder…"
                aria-label="Search files in current folder"
                value={searchInput}
                onChange={event => {
                  const val = event.target.value
                  setSearchInput(val)
                  if (searchDebounceRef.current) window.clearTimeout(searchDebounceRef.current)
                  if (!val.trim()) {
                    if (searchQuery) setSearchQuery('')
                    return
                  }
                  searchDebounceRef.current = window.setTimeout(() => {
                    setSearchQuery(val.trim())
                  }, 250)
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Clear search"
                  style={{minWidth: 28, minHeight: 28, padding: 2}}
                  onClick={() => { setSearchInput(''); setSearchQuery('') }}
                >
                  <X size={14}/>
                </button>
              )}
            </form>

            <div className="fe-tools-menu">
              <button
                type="button"
                className="icon-button"
                title={`Sort: ${sortLabel} (${dir})`}
                aria-label={`Sort by ${sortLabel} ${dir === 'asc' ? 'ascending' : 'descending'}`}
                onClick={cycleSort}
                style={{minWidth: 38, minHeight: 38}}
              >
                <ArrowUpDown size={17}/>
              </button>
              <button
                type="button"
                className="icon-button"
                title={showHidden ? 'Hide hidden files' : 'Show hidden files'}
                aria-label={showHidden ? 'Hide hidden files' : 'Show hidden files'}
                onClick={() => setShowHidden(h => !h)}
                style={{minWidth: 38, minHeight: 38, color: showHidden ? 'var(--accent)' : undefined}}
              >
                {showHidden ? <Eye size={17}/> : <EyeOff size={17}/>}
              </button>
              <button
                type="button"
                className="icon-button"
                title={multiSelectMode ? 'Exit selection' : 'Select multiple'}
                aria-label={multiSelectMode ? 'Exit selection mode' : 'Select multiple items'}
                onClick={() => {
                  if (multiSelectMode) setSelectedPaths(new Set())
                  else if (displayItems[0]) setSelectedPaths(new Set([displayItems[0].path]))
                }}
                style={{minWidth: 34, minHeight: 34, color: multiSelectMode ? 'var(--accent)' : undefined}}
              >
                <CheckSquare size={16}/>
              </button>
              <button
                type="button"
                className="icon-button"
                title={viewMode === 'list' ? 'Grid view' : 'List view'}
                aria-label={viewMode === 'list' ? 'Switch to grid view' : 'Switch to list view'}
                onClick={() => setViewMode(v => (v === 'list' ? 'grid' : 'list'))}
                style={{minWidth: 38, minHeight: 38}}
              >
                {viewMode === 'list' ? <LayoutGrid size={17}/> : <List size={17}/>}
              </button>
            </div>
          </div>
        </div>

        {offlineBanner && (
          <div className="pc-offline-bar" role="status">
            <span>Offline — showing cached folder</span>
            <button type="button" className="button secondary pc-square-btn" onClick={() => { if (currentPath) void loadFolder(currentPath) }}>
              Retry
            </button>
          </div>
        )}

        {multiSelectMode && (
          <div className="pc-multiselect-bar" role="region" aria-label="Selected items actions">
            <div className="pc-multiselect-top">
              <span>{selectedEntries.length} selected</span>
              <div style={{display: 'flex', gap: 6, alignItems: 'center'}}>
                {selectedEntries.length === 1 && !selectedEntries[0].is_dir && (
                  <button
                    type="button"
                    className="button primary pc-square-btn"
                    onClick={() => {
                      const target = selectedEntries[0]
                      setSelectedPaths(new Set())
                      void openOnPhone(target)
                    }}
                  >
                    <ExternalLink size={13}/> Open
                  </button>
                )}
                <button type="button" className="button secondary pc-square-btn" onClick={() => {
                  if (selectedPaths.size === displayItems.length) setSelectedPaths(new Set())
                  else setSelectedPaths(new Set(displayItems.map(i => i.path)))
                }}>
                  {selectedPaths.size === displayItems.length ? 'None' : 'All'}
                </button>
                <button type="button" className="icon-button" aria-label="Clear selection" style={{minWidth: 32, minHeight: 32}} onClick={() => setSelectedPaths(new Set())}>
                  <X size={16}/>
                </button>
              </div>
            </div>
            <div className="pc-multiselect-actions">
              <button type="button" className="button secondary" onClick={() => {
                setClipboard({mode: 'copy', items: selectedEntries})
                setSelectedPaths(new Set())
                notify(`Copied ${selectedEntries.length} item(s). Open destination folder and tap Paste here.`)
              }}><Copy size={14}/> Copy</button>
              <button type="button" className="button secondary" onClick={() => {
                setClipboard({mode: 'move', items: selectedEntries})
                setSelectedPaths(new Set())
                notify(`Ready to move ${selectedEntries.length} item(s). Open destination folder and tap Paste here.`)
              }}><Scissors size={14}/> Move</button>
              <button type="button" className="button secondary" onClick={() => void bulkSaveToPhone(selectedEntries)}>
                <ArrowDownToLine size={14}/> Save
              </button>
              <button type="button" className="button secondary" onClick={() => void bulkShareToApp(selectedEntries)}>
                <Share2 size={14}/> Share
              </button>
              <button type="button" className="button secondary" onClick={() => void bulkSendToChat(selectedEntries)}>
                <MessageSquare size={14}/> Chat
              </button>
              <button type="button" className="button quiet" onClick={() => setRecycleBulkTarget(selectedEntries)}>
                <Trash2 size={14}/> Trash
              </button>
            </div>
          </div>
        )}

        {clipboard && (
          <div className="pc-clipboard-bar" role="region" aria-label="Copied item">
            <strong>
              {clipboard.mode === 'move' ? 'Move: ' : 'Copy: '}
              {clipboard.items.length === 1 ? clipboard.items[0].name : `${clipboard.items.length} items`}
            </strong>
            <div className="pc-clipboard-actions">
              <button type="button" className="button primary pc-square-btn" disabled={busy} onClick={() => void pasteClipboardHere()}>
                <ClipboardPaste size={14}/> Paste here
              </button>
              <button type="button" className="icon-button" aria-label="Cancel copy" style={{minWidth: 30, minHeight: 30}} onClick={() => setClipboard(null)}>
                <X size={15}/>
              </button>
            </div>
          </div>
        )}

        {uploadState && (
          <div className="fe-upload-bar" role="status">
            <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8}}>
              <span style={{overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'}}>
                Uploading {uploadState.name} ({Math.round((uploadState.loaded / Math.max(1, uploadState.total)) * 100)}%)
              </span>
              <button
                type="button"
                className="icon-button"
                aria-label="Cancel upload"
                style={{minWidth: 28, minHeight: 28, padding: 2}}
                onClick={() => uploadAbortRef.current?.()}
              >
                <X size={14}/>
              </button>
            </div>
            <div className="fe-upload-progress">
              <span style={{width: `${Math.min(100, (uploadState.loaded / Math.max(1, uploadState.total)) * 100)}%`}}/>
            </div>
          </div>
        )}

        <div className="fe-scroll" ref={scrollRef}>
          {error && <div className="pc-inline-alert danger" role="alert" style={{marginBottom: 10}}>{error}</div>}
          {searchQuery && (
            <p style={{margin: '0 0 8px', fontSize: 12, color: 'var(--muted)'}}>
              Search results for "{searchQuery}" ({displayItems.length}{searchTruncated ? '+' : ''})
            </p>
          )}

          {loading ? (
            <div className="fe-empty"><LoaderCircle className="spin" size={22}/> Loading folder…</div>
          ) : displayItems.length === 0 ? (
            <div className="fe-empty">
              <Folder size={26}/>
              <span>{searchInput.trim() ? 'No files matched your search.' : 'This folder is empty.'}</span>
            </div>
          ) : viewMode === 'list' ? (
            shouldVirtualize ? (
              <div className="fe-list" style={{position: 'relative', height: rowVirtualizer.getTotalSize()}}>
                {rowVirtualizer.getVirtualItems().map(vRow => {
                  const entry = displayItems[vRow.index]
                  if (!entry) return null
                  const checked = selectedPaths.has(entry.path)
                  return (
                    <div
                      key={entry.path}
                      className={'fe-row' + (checked || selected?.path === entry.path ? ' selected' : '') + (multiSelectMode ? ' has-checkbox' : '')}
                      style={{position: 'absolute', top: 0, left: 0, width: '100%', height: 53, transform: `translateY(${vRow.start}px)`}}
                      onPointerDown={e => startHold(e, entry)}
                      onPointerMove={moveHold}
                      onPointerUp={cancelHold}
                      onPointerCancel={cancelHold}
                    >
                      {multiSelectMode && (
                        <button type="button" className={'fe-select-box' + (checked ? ' checked' : '')} aria-label={checked ? 'Deselect' : 'Select'} onClick={() => toggleSelectedPath(entry.path)}>
                          {checked && <Check size={14}/>}
                        </button>
                      )}
                      <button type="button" className="fe-row-main" onClick={() => handleEntryTap(entry)}>
                        <span className={'fe-item-icon' + (entry.is_dir ? ' folder' : '')}>
                          {entry.kind === 'photo'
                            ? <img src={pcPreviewUrl(entry.path, 128)} alt="" loading="lazy" decoding="async"/>
                            : <EntryGlyph entry={entry} size={19}/>}
                        </span>
                        <span className="fe-item-text">
                          <strong>{entry.name}</strong>
                          <small>{entry.is_dir ? 'Folder' : formatBytes(entry.size)} · {formatShortDate(entry.mtime)}</small>
                        </span>
                      </button>
                      <button type="button" className="icon-button fe-row-more" aria-label={'Actions for ' + entry.name} onClick={() => { setSelected(entry); setSheetItem(entry) }}>
                        <MoreVertical size={18}/>
                      </button>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="fe-list">
                {displayItems.map(entry => {
                  const checked = selectedPaths.has(entry.path)
                  return (
                    <div
                      key={entry.path}
                      className={'fe-row' + (checked || selected?.path === entry.path ? ' selected' : '') + (multiSelectMode ? ' has-checkbox' : '')}
                      onPointerDown={e => startHold(e, entry)}
                      onPointerMove={moveHold}
                      onPointerUp={cancelHold}
                      onPointerCancel={cancelHold}
                    >
                      {multiSelectMode && (
                        <button type="button" className={'fe-select-box' + (checked ? ' checked' : '')} aria-label={checked ? 'Deselect' : 'Select'} onClick={() => toggleSelectedPath(entry.path)}>
                          {checked && <Check size={14}/>}
                        </button>
                      )}
                      <button type="button" className="fe-row-main" onClick={() => handleEntryTap(entry)}>
                        <span className={'fe-item-icon' + (entry.is_dir ? ' folder' : '')}>
                          {entry.kind === 'photo'
                            ? <img src={pcPreviewUrl(entry.path, 128)} alt="" loading="lazy" decoding="async"/>
                            : <EntryGlyph entry={entry} size={19}/>}
                        </span>
                        <span className="fe-item-text">
                          <strong>{entry.name}</strong>
                          <small>{entry.is_dir ? 'Folder' : formatBytes(entry.size)} · {formatShortDate(entry.mtime)}</small>
                        </span>
                      </button>
                      <button type="button" className="icon-button fe-row-more" aria-label={'Actions for ' + entry.name} onClick={() => { setSelected(entry); setSheetItem(entry) }}>
                        <MoreVertical size={18}/>
                      </button>
                    </div>
                  )
                })}
              </div>
            )
          ) : (
            <div className="fe-grid">
              {displayItems.map(entry => {
                const checked = selectedPaths.has(entry.path)
                return (
                  <div
                    key={entry.path}
                    className={'fe-card' + (checked || selected?.path === entry.path ? ' selected' : '')}
                    onPointerDown={e => startHold(e, entry)}
                    onPointerMove={moveHold}
                    onPointerUp={cancelHold}
                    onPointerCancel={cancelHold}
                  >
                    {multiSelectMode && (
                      <button type="button" className={'fe-select-box fe-card-select' + (checked ? ' checked' : '')} aria-label={checked ? 'Deselect' : 'Select'} onClick={() => toggleSelectedPath(entry.path)}>
                        {checked && <Check size={14}/>}
                      </button>
                    )}
                    <button type="button" className="fe-card-tap" onClick={() => handleEntryTap(entry)}>
                      <span className={'fe-card-visual' + (entry.is_dir ? ' folder' : '')}>
                        {entry.kind === 'photo'
                          ? <img src={pcPreviewUrl(entry.path, 240)} alt="" loading="lazy" decoding="async"/>
                          : <EntryGlyph entry={entry} size={28}/>}
                      </span>
                      <span className="fe-item-text">
                        <strong>{entry.name}</strong>
                        <small>{entry.is_dir ? 'Folder' : formatBytes(entry.size)}</small>
                      </span>
                    </button>
                    <button type="button" className="icon-button fe-card-more" aria-label={'Actions for ' + entry.name} onClick={() => { setSelected(entry); setSheetItem(entry) }}>
                      <MoreVertical size={16}/>
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={event => void handleUploadFiles(event.target.files)}
        />
      </div>

      {/* Landscape / Desktop Master-Detail Inspector */}
      <aside className="fe-inspector" aria-label="Item preview and details">
        {!selected ? (
          <div className="fe-empty" style={{flex: 1}}>
            <Eye size={26}/>
            <span>Select a file or folder to preview and manage it.</span>
          </div>
        ) : (
          <>
            <div style={{display: 'flex', alignItems: 'center', gap: 10}}>
              <span className={'fe-item-icon' + (selected.is_dir ? ' folder' : '')}>
                <EntryGlyph entry={selected} size={20}/>
              </span>
              <div className="fe-item-text" style={{flex: 1}}>
                <strong style={{whiteSpace: 'normal', overflowWrap: 'anywhere'}}>{selected.name}</strong>
                <small>{selected.is_dir ? 'Folder' : formatBytes(selected.size)} · {formatShortDate(selected.mtime)}</small>
              </div>
            </div>

            <PreviewPane entry={selected} onStream={onStream} onOpenOnPhone={item => void openOnPhone(item)} notify={notify} onPinLocked={onPinLocked}/>

            <div className="fe-inspector-actions">
              {!selected.is_dir && (
                <button type="button" className="button primary" onClick={() => void openOnPhone(selected)}>
                  <ExternalLink size={15}/> Open with app
                </button>
              )}
              {!selected.is_dir && (selected.kind === 'audio' || selected.kind === 'video') && mediaStreamEnabled && (
                <button type="button" className="button secondary" onClick={() => onStream(selected)}>
                  <Play size={15}/> Stream
                </button>
              )}
              <button type="button" className="button secondary" onClick={() => void saveToPhone(selected)}>
                <ArrowDownToLine size={15}/> {selected.is_dir ? 'Save ZIP' : 'Save to phone'}
              </button>
              <button type="button" className="button secondary" onClick={() => void shareToApp(selected)}>
                <Share2 size={15}/> Share / App
              </button>
              {!selected.is_dir && (
                <button type="button" className="button secondary" onClick={() => void sendToChat(selected)}>
                  <MessageSquare size={15}/> Send to Chat
                </button>
              )}
              {!isBlockedOpenExt(selected.ext) && (
                <button type="button" className="button secondary" onClick={() => void openOnPc(selected)}>
                  <ExternalLink size={15}/> Open on PC
                </button>
              )}
              <button type="button" className="button secondary" onClick={() => { setClipboard({mode: 'copy', items: [selected]}); notify(`Copied "${selected.name}". Navigate to a folder and tap Paste.`) }}>
                <Copy size={15}/> Copy
              </button>
              <button type="button" className="button secondary" onClick={() => { setClipboard({mode: 'move', items: [selected]}); notify(`Cut "${selected.name}". Navigate to a folder and tap Paste.`) }}>
                <Scissors size={15}/> Cut / Move
              </button>
              <button type="button" className="button secondary" onClick={() => { setRenameItem(selected); setRenameName(selected.name) }}>
                <Pencil size={15}/> Rename
              </button>
              <button type="button" className="button secondary" onClick={() => void copyPathToClipboard(selected)}>
                <FolderInput size={15}/> Copy path
              </button>
              <button type="button" className="button quiet" onClick={() => setRecycleTarget(selected)}>
                <Trash2 size={15}/> Recycle Bin
              </button>
            </div>
          </>
        )}
      </aside>

      {/* Mobile Action Sheet */}
      <AnimatePresence>
        {sheetItem && (
          <motion.div
            className="pc-sheet-backdrop"
            initial={{opacity: 0}}
            animate={{opacity: 1}}
            exit={{opacity: 0}}
            transition={{duration: 0.14}}
            onClick={event => { if (event.target === event.currentTarget) setSheetItem(null) }}
          >
            <motion.div
              className="pc-sheet"
              role="dialog"
              aria-modal="true"
              aria-label={'Actions for ' + sheetItem.name}
              initial={{y: '100%'}}
              animate={{y: 0}}
              exit={{y: '100%'}}
              transition={{type: 'spring', stiffness: 420, damping: 36}}
            >
              <div className="pc-sheet-handle"/>
              <div className="pc-sheet-head">
                <span className={'fe-item-icon' + (sheetItem.is_dir ? ' folder' : '')}>
                  <EntryGlyph entry={sheetItem} size={19}/>
                </span>
                <div style={{minWidth: 0, flex: 1}}>
                  <strong>{sheetItem.name}</strong>
                  <small>{sheetItem.is_dir ? 'Folder' : formatBytes(sheetItem.size)} · {formatShortDate(sheetItem.mtime)}</small>
                </div>
                <button type="button" className="icon-button" aria-label="Close" onClick={() => setSheetItem(null)}>
                  <X size={18}/>
                </button>
              </div>
              <div className="pc-sheet-list">
                {sheetItem.is_dir && (
                  <button type="button" className="pc-sheet-item" onClick={() => { navigateTo(sheetItem.path); setSheetItem(null) }}>
                    <Folder size={18}/> Open folder
                  </button>
                )}
                {!sheetItem.is_dir && (
                  <button type="button" className="pc-sheet-item" onClick={() => { void openOnPhone(sheetItem); setSheetItem(null) }}>
                    <ExternalLink size={18}/> Open with phone app
                  </button>
                )}
                {!sheetItem.is_dir && (sheetItem.kind === 'audio' || sheetItem.kind === 'video') && mediaStreamEnabled && (
                  <button type="button" className="pc-sheet-item" onClick={() => { onStream(sheetItem); setSheetItem(null) }}>
                    <Play size={18}/> Stream media
                  </button>
                )}
                {!sheetItem.is_dir && (sheetItem.kind === 'photo' || sheetItem.kind === 'text' || sheetItem.kind === 'pdf') && (
                  <button type="button" className="pc-sheet-item" onClick={() => { setPreviewModalItem(sheetItem); setSheetItem(null) }}>
                    <Eye size={18}/> Preview
                  </button>
                )}
                <button type="button" className="pc-sheet-item" onClick={() => { void saveToPhone(sheetItem); setSheetItem(null) }}>
                  <ArrowDownToLine size={18}/> {sheetItem.is_dir ? 'Save folder as ZIP' : 'Save to internal storage'}
                </button>
                <button type="button" className="pc-sheet-item" onClick={() => { void shareToApp(sheetItem); setSheetItem(null) }}>
                  <Share2 size={18}/> Share / paste to other app
                </button>
                {!sheetItem.is_dir && (
                  <button type="button" className="pc-sheet-item" onClick={() => { void sendToChat(sheetItem); setSheetItem(null) }}>
                    <MessageSquare size={18}/> Send to Chat
                  </button>
                )}
                {!isBlockedOpenExt(sheetItem.ext) && (
                  <button type="button" className="pc-sheet-item" onClick={() => { void openOnPc(sheetItem); setSheetItem(null) }}>
                    <ExternalLink size={18}/> Open on PC
                  </button>
                )}
                <button type="button" className="pc-sheet-item" onClick={() => { setClipboard({mode: 'copy', items: [sheetItem]}); notify(`Copied "${sheetItem.name}". Open a folder and tap Paste here.`); setSheetItem(null) }}>
                  <Copy size={18}/> Copy (paste in PC folder)
                </button>
                <button type="button" className="pc-sheet-item" onClick={() => { setClipboard({mode: 'move', items: [sheetItem]}); notify(`Ready to move "${sheetItem.name}". Open a folder and tap Paste here.`); setSheetItem(null) }}>
                  <Scissors size={18}/> Cut / Move
                </button>
                <button type="button" className="pc-sheet-item" onClick={() => { toggleSelectedPath(sheetItem.path); setSheetItem(null) }}>
                  <CheckSquare size={18}/> Select multiple
                </button>
                <button type="button" className="pc-sheet-item" onClick={() => { setRenameItem(sheetItem); setRenameName(sheetItem.name); setSheetItem(null) }}>
                  <Pencil size={18}/> Rename
                </button>
                <button type="button" className="pc-sheet-item" onClick={() => { void copyPathToClipboard(sheetItem); setSheetItem(null) }}>
                  <FolderInput size={18}/> Copy path
                </button>
                <button type="button" className="pc-sheet-item" onClick={() => { setTransferModal({mode: 'move', item: sheetItem}); setSheetItem(null) }}>
                  <Folder size={18}/> Move to folder…
                </button>
                <button type="button" className="pc-sheet-item danger" onClick={() => { setRecycleTarget(sheetItem); setSheetItem(null) }}>
                  <Trash2 size={18}/> Move to Recycle Bin
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Portrait Inline Preview Modal */}
      {previewModalItem && (
        <div className="pc-modal-backdrop" onClick={event => { if (event.target === event.currentTarget) setPreviewModalItem(null) }}>
          <div className="pc-modal pc-preview-modal" role="dialog" aria-modal="true" aria-label={previewModalItem.name}>
            <div className="pc-preview-head">
              <span className={'fe-item-icon' + (previewModalItem.is_dir ? ' folder' : '')}>
                <EntryGlyph entry={previewModalItem} size={19}/>
              </span>
              <div className="pc-preview-meta">
                <strong>{previewModalItem.name}</strong>
                <small>
                  {previewModalItem.kind === 'pdf'
                    ? 'PDF document'
                    : previewModalItem.kind === 'photo'
                      ? 'Image'
                      : previewModalItem.ext.toUpperCase().replace('.', '') || 'File'}
                  {' · '}{formatBytes(previewModalItem.size)}
                  {' · '}{formatShortDate(previewModalItem.mtime)}
                </small>
              </div>
              <button type="button" className="icon-button" aria-label="Close preview" onClick={() => setPreviewModalItem(null)}>
                <X size={18}/>
              </button>
            </div>
            <div className="pc-preview-body">
              <PreviewPane
                entry={previewModalItem}
                onStream={onStream}
                onOpenOnPhone={item => void openOnPhone(item)}
                notify={notify}
                onPinLocked={onPinLocked}
                hideActionButtons
              />
            </div>
            <div className="pc-preview-actions">
              <button
                type="button"
                className="button primary pc-preview-primary"
                onClick={() => void openOnPhone(previewModalItem)}
              >
                <ExternalLink size={15}/>
                {previewModalItem.kind === 'photo'
                  ? 'Open in Gallery'
                  : previewModalItem.kind === 'pdf'
                    ? 'Open PDF'
                    : 'Open with app'}
              </button>
              <div className="pc-preview-secondary-row">
                <button type="button" className="button secondary" onClick={() => void saveToPhone(previewModalItem)}>
                  <ArrowDownToLine size={14}/> Save
                </button>
                <button type="button" className="button secondary" onClick={() => void shareToApp(previewModalItem)}>
                  <Share2 size={14}/> Share
                </button>
                <button type="button" className="button secondary" onClick={() => void sendToChat(previewModalItem)}>
                  <MessageSquare size={14}/> Chat
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* New Folder Dialog */}
      {mkdirOpen && (
        <div className="pc-modal-backdrop" onClick={event => { if (event.target === event.currentTarget) setMkdirOpen(false) }}>
          <form className="pc-modal" role="dialog" aria-modal="true" onSubmit={submitMkdir}>
            <div className="pc-modal-head">
              <h2>New folder</h2>
              <button type="button" className="icon-button" aria-label="Close" onClick={() => setMkdirOpen(false)}><X size={18}/></button>
            </div>
            <div className="pc-field">
              <label htmlFor="pc-mkdir-name">Folder name</label>
              <input id="pc-mkdir-name" type="text" autoFocus maxLength={200} value={mkdirName} onChange={e => setMkdirName(e.target.value)} placeholder="New folder"/>
            </div>
            <div className="pc-modal-actions">
              <button type="button" className="button secondary" onClick={() => setMkdirOpen(false)}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy || !mkdirName.trim()}>Create</button>
            </div>
          </form>
        </div>
      )}

      {/* Rename Dialog */}
      {renameItem && (
        <div className="pc-modal-backdrop" onClick={event => { if (event.target === event.currentTarget) setRenameItem(null) }}>
          <form className="pc-modal" role="dialog" aria-modal="true" onSubmit={submitRename}>
            <div className="pc-modal-head">
              <h2>Rename</h2>
              <button type="button" className="icon-button" aria-label="Close" onClick={() => setRenameItem(null)}><X size={18}/></button>
            </div>
            <div className="pc-field">
              <label htmlFor="pc-rename-name">New name</label>
              <input id="pc-rename-name" type="text" autoFocus maxLength={200} value={renameName} onChange={e => setRenameName(e.target.value)}/>
            </div>
            <div className="pc-modal-actions">
              <button type="button" className="button secondary" onClick={() => setRenameItem(null)}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy || !renameName.trim()}>Save</button>
            </div>
          </form>
        </div>
      )}

      {/* Move / Copy Dialog */}
      {transferModal && (
        <FolderPickerModal
          mode={transferModal.mode}
          source={transferModal.item}
          drives={drives}
          initialDir={currentPath}
          onCancel={() => setTransferModal(null)}
          onConfirm={(dest, conflict) => void executeTransfer(dest, conflict)}
        />
      )}

      {/* Recycle Bin Confirm */}
      <ConfirmDialog
        open={!!recycleTarget}
        title="Move to Recycle Bin"
        message={recycleTarget ? `Move "${recycleTarget.name}" to the Windows Recycle Bin? You can restore it from your laptop if needed.` : ''}
        confirmLabel="Move to Recycle Bin"
        danger
        onCancel={() => setRecycleTarget(null)}
        onConfirm={() => {
          const target = recycleTarget
          setRecycleTarget(null)
          if (target) void executeRecycle(target)
        }}
      />

      {/* Bulk Recycle Bin Confirm */}
      <ConfirmDialog
        open={!!recycleBulkTarget}
        title="Move selected items to Recycle Bin"
        message={recycleBulkTarget ? `Move ${recycleBulkTarget.length} selected item(s) to the Windows Recycle Bin?` : ''}
        confirmLabel="Move all to Recycle Bin"
        danger
        onCancel={() => setRecycleBulkTarget(null)}
        onConfirm={() => {
          const targets = recycleBulkTarget
          setRecycleBulkTarget(null)
          if (targets) void bulkRecycle(targets)
        }}
      />
    </div>
  )
}
