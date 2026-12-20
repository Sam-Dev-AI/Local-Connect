import {memo, useState} from 'react'
import {Check, CheckCheck, ChevronDown, Download, Layers} from 'lucide-react'
import {api, sizeLabel, type Attachment, type Message} from '../../shared/api'
import {downloadDefault, saveAs, saveToGallery} from './files'

export const BatchCard = memo(function BatchCard({members, connected, own, time, onOpen, notify}: {
  members: Message[]; connected: boolean; own: boolean; time: string
  onOpen: (file: Attachment) => void; notify: (message: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [loaded, setLoaded] = useState<Message[]>()
  const [saving, setSaving] = useState(false)
  const latest = new Map(loaded?.map(item => [item.id, item]))
  for (const item of members) latest.set(item.id, item)
  const items = [...latest.values()]
  const files = items.flatMap(item => item.attachment ? [item.attachment] : [])
  const allPhotos = files.every(file => file.kind === 'photo')
  const allDelivered = items.every(item => item.delivered_at)

  async function load() {
    if (!connected || !members[0]?.batch_id) return files
    const full = await api<Message[]>('/batches/' + members[0].batch_id)
    setLoaded(full)
    return full.flatMap(item => item.attachment ? [item.attachment] : [])
  }

  async function saveAll() {
    setSaving(true)
    try {
      const all = await load()
      let failed = 0
      for (const file of all) {
        try {
          if (/Android/i.test(navigator.userAgent) && (file.kind === 'photo' || file.kind === 'video')) await saveToGallery(file, connected)
          else await downloadDefault(file, connected)
        } catch { failed++ }
      }
      notify(failed ? (all.length - failed) + ' of ' + all.length + ' files saved' : all.length + ' files saved')
    } catch (error) {
      if ((error as Error).name !== 'AbortError') notify((error as Error).message)
    } finally { setSaving(false) }
  }

  async function saveFolder() {
    const picker = (window as Window & {showDirectoryPicker?: (options: {mode: 'readwrite'}) => Promise<FileSystemDirectoryHandle>}).showDirectoryPicker
    if (!picker || /Android/i.test(navigator.userAgent)) { await saveAll(); return }
    setSaving(true)
    try {
      const folder = await picker.call(window, {mode: 'readwrite'})
      const all = await load()
      for (const file of all) await saveAs(file, connected, folder)
      notify(all.length + ' files saved')
    } catch (error) {
      if ((error as Error).name !== 'AbortError') notify((error as Error).message)
    } finally { setSaving(false) }
  }

  return <div className={'message-line ' + (own ? 'own' : 'incoming')}>
    <article className="bubble batch-card">
      <button className="batch-heading" type="button" aria-expanded={expanded} onClick={() => {
        setExpanded(!expanded)
        if (!expanded) void load().catch(error => notify(error.message))
      }}><Layers size={18}/><span><strong>{files.length} {allPhotos ? files.length === 1 ? 'photo' : 'photos' : files.length === 1 ? 'file' : 'files'}</strong>
        <small>{sizeLabel(files.reduce((sum, file) => sum + file.size, 0))}</small></span><ChevronDown size={16}/></button>
      {expanded && <ul>{files.map(file => <li key={file.id}><button type="button" onClick={() => onOpen(file)}>{file.filename}</button></li>)}</ul>}
      <div className="batch-footer"><button type="button" className="button secondary" disabled={saving} onClick={() => void saveFolder()}>
        <Download size={14}/>{saving ? 'Saving…' : 'Save all'}</button><span className="message-meta">
        <time dateTime={members[0]?.created_at}>{time}</time>
        {own && (allDelivered ? <CheckCheck size={15} className="delivered-mark" aria-label="Delivered"/> : <Check size={13} aria-label="Saved on laptop"/>)}
      </span></div>
    </article>
  </div>
})
