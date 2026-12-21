import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {AnimatePresence, motion} from 'framer-motion'
import {
  ArrowDownToLine,
  ArrowLeft,
  FastForward,
  LoaderCircle,
  Music,
  Pause,
  PictureInPicture2,
  Play,
  Rewind,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react'
import {
  formatBytes,
  formatDuration,
  pcApi,
  pcDownloadUrl,
  pcStreamUrl,
  type FsEntry,
  type StreamPlaylist,
  type StreamQuality,
  type StreamTicket,
} from './pcApi'

const QUALITY_LABELS: Record<StreamQuality, string> = {
  original: 'Original',
  '720p': '720p',
  '480p': '480p',
  'audio-low': 'Audio Saver',
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2]

export function MobileMediaPlayer({
  entry,
  onClose,
  notify,
  onPinLocked,
}: {
  entry: FsEntry
  onClose: () => void
  notify: (message: string) => void
  onPinLocked: () => void
}) {
  const [playlist, setPlaylist] = useState<StreamPlaylist | null>(null)
  const [activePath, setActivePath] = useState(entry.path)
  const [ticket, setTicket] = useState<StreamTicket | null>(null)
  const [quality, setQuality] = useState<StreamQuality>('original')
  const [speed, setSpeed] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [chromeVisible, setChromeVisible] = useState(true)
  const [seekOffset, setSeekOffset] = useState(0)
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null)
  const hideTimer = useRef<number | undefined>(undefined)
  const prefetchedNextRef = useRef<{path: string; ticket: StreamTicket} | null>(null)

  const currentItem = useMemo(() => {
    if (!playlist) return entry
    return playlist.items.find(i => i.path === activePath) ?? entry
  }, [playlist, activePath, entry])

  const currentIndex = useMemo(() => {
    if (!playlist) return 0
    const idx = playlist.items.findIndex(i => i.path === activePath)
    return idx >= 0 ? idx : playlist.current_index
  }, [playlist, activePath])

  const prevItem = playlist && currentIndex > 0 ? playlist.items[currentIndex - 1] : undefined
  const nextItem = playlist && currentIndex < playlist.items.length - 1 ? playlist.items[currentIndex + 1] : undefined

  useEffect(() => {
    const onBack = (event: Event) => {
      event.preventDefault()
      onClose()
    }
    document.addEventListener('lt:back', onBack)
    return () => document.removeEventListener('lt:back', onBack)
  }, [onClose])

  useEffect(() => {
    let live = true
    void pcApi.streamPlaylist(entry.path)
      .then(data => { if (live) setPlaylist(data) })
      .catch(() => {})
    return () => { live = false }
  }, [entry.path])

  useEffect(() => {
    let live = true
    setLoading(true)
    setError('')
    setCurrentTime(0)
    setDuration(0)
    setSeekOffset(0)
    setTicket(null)
    const prefetched = prefetchedNextRef.current
    if (prefetched && prefetched.path === activePath) {
      prefetchedNextRef.current = null
      setTicket(prefetched.ticket)
      const nextQuality: StreamQuality = prefetched.ticket.available_qualities.includes('original')
        ? 'original'
        : (prefetched.ticket.available_qualities[0] ?? 'original')
      setQuality(nextQuality)
      setLoading(false)
      return () => { live = false }
    }
    void pcApi.streamTicket(activePath)
      .then(data => {
        if (!live) return
        setTicket(data)
        const nextQuality: StreamQuality = data.available_qualities.includes('original')
          ? 'original'
          : (data.available_qualities[0] ?? 'original')
        setQuality(nextQuality)
        if (data.available_qualities.length === 0) {
          setError('This format requires ffmpeg on your laptop to transcode. Download it or open in an external player.')
        }
      })
      .catch(err => {
        if (!live) return
        if ((err as {status?: number}).status === 423) {
          onPinLocked()
          onClose()
          return
        }
        setError((err as Error).message || 'Could not start media stream')
      })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [activePath, onPinLocked, onClose])

  const isVideoMode = (ticket?.media_kind ?? currentItem.kind) === 'video' && quality !== 'audio-low'
  const streamSrc = useMemo(() => {
    if (!ticket || ticket.available_qualities.length === 0) return ''
    return pcStreamUrl(ticket.ticket, quality, seekOffset > 0 ? seekOffset : undefined)
  }, [ticket, quality, seekOffset])

  useEffect(() => {
    const el = mediaRef.current
    if (el) el.playbackRate = speed
  }, [speed, streamSrc])

  const bumpChrome = useCallback(() => {
    setChromeVisible(true)
    if (hideTimer.current) window.clearTimeout(hideTimer.current)
    if (isVideoMode && playing) {
      hideTimer.current = window.setTimeout(() => setChromeVisible(false), 3200)
    }
  }, [isVideoMode, playing])

  useEffect(() => {
    if (!isVideoMode || !playing) {
      setChromeVisible(true)
      if (hideTimer.current) window.clearTimeout(hideTimer.current)
      return
    }
    hideTimer.current = window.setTimeout(() => setChromeVisible(false), 3200)
    return () => { if (hideTimer.current) window.clearTimeout(hideTimer.current) }
  }, [isVideoMode, playing])

  const togglePlay = useCallback(() => {
    const el = mediaRef.current
    if (!el) return
    if (el.paused) void el.play().catch(() => {})
    else el.pause()
    bumpChrome()
  }, [bumpChrome])

  const seekBy = useCallback((delta: number) => {
    const el = mediaRef.current
    if (!el) return
    const next = Math.max(0, (el.currentTime || 0) + delta)
    if (quality === 'original' && ticket?.native_playable) {
      el.currentTime = Math.min(Number.isFinite(el.duration) ? el.duration : next, next)
    } else {
      setSeekOffset(Math.max(0, seekOffset + (el.currentTime || 0) + delta))
    }
    bumpChrome()
  }, [quality, ticket, seekOffset, bumpChrome])

  const goPrev = useCallback(() => {
    if (prevItem) setActivePath(prevItem.path)
  }, [prevItem])

  const goNext = useCallback(() => {
    if (nextItem) setActivePath(nextItem.path)
  }, [nextItem])

  // Browser MediaSession integration for background audio & lock screen controls
  useEffect(() => {
    if (!('mediaSession' in navigator) || !ticket) return
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentItem.name,
        artist: 'Local Connect PC',
        album: playlist?.folder?.split(/[\\/]/).pop() ?? 'Remote Media',
      })
      navigator.mediaSession.setActionHandler('play', () => { void mediaRef.current?.play().catch(() => {}) })
      navigator.mediaSession.setActionHandler('pause', () => { mediaRef.current?.pause() })
      navigator.mediaSession.setActionHandler('previoustrack', prevItem ? goPrev : null)
      navigator.mediaSession.setActionHandler('nexttrack', nextItem ? goNext : null)
      navigator.mediaSession.setActionHandler('seekbackward', () => seekBy(-10))
      navigator.mediaSession.setActionHandler('seekforward', () => seekBy(10))
    } catch {}
    return () => {
      try {
        navigator.mediaSession.setActionHandler('play', null)
        navigator.mediaSession.setActionHandler('pause', null)
        navigator.mediaSession.setActionHandler('previoustrack', null)
        navigator.mediaSession.setActionHandler('nexttrack', null)
      } catch {}
    }
  }, [ticket, currentItem.name, playlist, prevItem, nextItem, goPrev, goNext, seekBy])

  async function togglePip() {
    const el = mediaRef.current as HTMLVideoElement | null
    if (!el || typeof el.requestPictureInPicture !== 'function') {
      notify('Picture-in-Picture is not supported on this device')
      return
    }
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else await el.requestPictureInPicture()
    } catch {
      notify('Could not open Picture-in-Picture')
    }
  }

  function handleQualityChange(next: StreamQuality) {
    const el = mediaRef.current
    const currentPos = el ? el.currentTime + seekOffset : 0
    setQuality(next)
    if (next === 'original' && ticket?.native_playable) {
      setSeekOffset(0)
    } else if (currentPos > 1) {
      setSeekOffset(currentPos)
    }
  }

  const displayedCurrent = seekOffset + currentTime
  const canPip = isVideoMode && typeof document !== 'undefined' && 'pictureInPictureEnabled' in document

  return (
    <AnimatePresence>
      <motion.div
        className={'mmp-overlay ' + (isVideoMode ? 'video' : 'audio') + (isVideoMode && !chromeVisible ? ' chrome-hidden' : '')}
        role="dialog"
        aria-modal="true"
        aria-label={'Playing ' + currentItem.name}
        initial={{opacity: 0}}
        animate={{opacity: 1}}
        exit={{opacity: 0}}
        transition={{duration: 0.18}}
        onClick={() => { if (isVideoMode) setChromeVisible(v => !v) }}
      >
        <div className="mmp-topbar" onClick={event => event.stopPropagation()}>
          <button type="button" className="icon-button" aria-label="Close player" onClick={onClose}>
            <ArrowLeft size={22}/>
          </button>
          <div className="mmp-topbar-title">
            <strong>{currentItem.name}</strong>
            <small>
              {formatBytes(currentItem.size)}
              {playlist && playlist.items.length > 1 ? ` · ${currentIndex + 1} / ${playlist.items.length}` : ''}
              {quality !== 'original' ? ` · ${QUALITY_LABELS[quality]}` : ''}
            </small>
          </div>
          {canPip && (
            <button type="button" className="icon-button" aria-label="Picture in Picture" onClick={() => void togglePip()}>
              <PictureInPicture2 size={20}/>
            </button>
          )}
          <a
            className="icon-button"
            aria-label="Download file"
            href={pcDownloadUrl(currentItem.path)}
            download={currentItem.name}
          >
            <ArrowDownToLine size={20}/>
          </a>
        </div>

        <div className="mmp-stage">
          {loading ? (
            <div style={{display: 'flex', alignItems: 'center', gap: 10, color: '#d4dcd5'}}>
              <LoaderCircle className="spin" size={22}/> Preparing stream…
            </div>
          ) : error ? (
            <div className="mmp-error" onClick={event => event.stopPropagation()}>
              <p>{error}</p>
              <a className="button primary" href={pcDownloadUrl(currentItem.path)} download={currentItem.name}>
                <ArrowDownToLine size={16}/> Download file
              </a>
            </div>
          ) : isVideoMode ? (
            <video
              ref={mediaRef as React.RefObject<HTMLVideoElement>}
              src={streamSrc}
              autoPlay
              playsInline
              muted={muted}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onTimeUpdate={event => {
                const el = event.currentTarget
                setCurrentTime(el.currentTime)
                if (nextItem && el.duration > 5 && el.currentTime / el.duration >= 0.75 && prefetchedNextRef.current?.path !== nextItem.path) {
                  void pcApi.streamTicket(nextItem.path).then(t => {
                    prefetchedNextRef.current = {path: nextItem.path, ticket: t}
                  }).catch(() => {})
                }
              }}
              onLoadedMetadata={event => {
                if (Number.isFinite(event.currentTarget.duration)) setDuration(event.currentTarget.duration)
              }}
              onEnded={goNext}
              onError={() => setError('Could not play this video stream. Try another quality or download the file.')}
            />
          ) : (
            <div className="mmp-audio-art">
              <div className="mmp-audio-disc"><Music size={48} strokeWidth={1.6}/></div>
              <strong style={{fontSize: 17, maxWidth: '82vw', overflowWrap: 'anywhere'}}>{currentItem.name}</strong>
              <small style={{color: '#b7c1b9'}}>{quality === 'audio-low' ? 'Audio Saver (96 kbps)' : 'Direct Stream'}</small>
              <audio
                ref={mediaRef as React.RefObject<HTMLAudioElement>}
                src={streamSrc}
                autoPlay
                muted={muted}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onTimeUpdate={event => {
                const el = event.currentTarget
                setCurrentTime(el.currentTime)
                if (nextItem && el.duration > 5 && el.currentTime / el.duration >= 0.75 && prefetchedNextRef.current?.path !== nextItem.path) {
                  void pcApi.streamTicket(nextItem.path).then(t => {
                    prefetchedNextRef.current = {path: nextItem.path, ticket: t}
                  }).catch(() => {})
                }
              }}
                onLoadedMetadata={event => {
                  if (Number.isFinite(event.currentTarget.duration)) setDuration(event.currentTarget.duration)
                }}
                onEnded={goNext}
                onError={() => setError('Could not play this audio stream. Try downloading the file.')}
              />
            </div>
          )}
        </div>

        <div className="mmp-controls" onClick={event => event.stopPropagation()}>
          <div className="mmp-seek-row">
            <span>{formatDuration(displayedCurrent)}</span>
            <input
              type="range"
              aria-label="Playback position"
              min={0}
              max={duration > 0 ? duration : Math.max(100, displayedCurrent)}
              step={0.5}
              value={Math.min(displayedCurrent, duration > 0 ? duration : Math.max(100, displayedCurrent))}
              disabled={!streamSrc || (quality !== 'original' && !ticket?.ffmpeg_available)}
              onChange={event => {
                const target = Number(event.target.value)
                const el = mediaRef.current
                if (quality === 'original' && ticket?.native_playable && el) {
                  el.currentTime = target
                  setCurrentTime(target)
                } else {
                  setSeekOffset(target)
                  setCurrentTime(0)
                }
              }}
            />
            <span>{duration > 0 ? formatDuration(duration) : '--:--'}</span>
          </div>

          <div className="mmp-transport">
            <button type="button" className="icon-button" aria-label="Previous track" disabled={!prevItem} onClick={goPrev}>
              <SkipBack size={22}/>
            </button>
            <button type="button" className="icon-button" aria-label="Back 10 seconds" onClick={() => seekBy(-10)}>
              <Rewind size={22}/>
            </button>
            <button type="button" className="mmp-play-btn" aria-label={playing ? 'Pause' : 'Play'} onClick={togglePlay}>
              {playing ? <Pause size={26}/> : <Play size={26} style={{marginLeft: 2}}/>}
            </button>
            <button type="button" className="icon-button" aria-label="Forward 10 seconds" onClick={() => seekBy(10)}>
              <FastForward size={22}/>
            </button>
            <button type="button" className="icon-button" aria-label="Next track" disabled={!nextItem} onClick={goNext}>
              <SkipForward size={22}/>
            </button>
          </div>

          <div className="mmp-options">
            <button type="button" className="icon-button" aria-label={muted ? 'Unmute' : 'Mute'} onClick={() => setMuted(m => !m)}>
              {muted ? <VolumeX size={19}/> : <Volume2 size={19}/>}
            </button>

            <div style={{display: 'flex', alignItems: 'center', gap: 8}}>
              <select
                className="mmp-select"
                aria-label="Playback speed"
                value={String(speed)}
                onChange={event => setSpeed(Number(event.target.value))}
              >
                {SPEED_OPTIONS.map(rate => (
                  <option key={rate} value={String(rate)}>{rate}x</option>
                ))}
              </select>

              <select
                className="mmp-select"
                aria-label="Stream quality"
                value={quality}
                disabled={!ticket || ticket.available_qualities.length <= 1}
                onChange={event => handleQualityChange(event.target.value as StreamQuality)}
              >
                {(ticket?.available_qualities ?? ['original']).map(q => (
                  <option key={q} value={q}>{QUALITY_LABELS[q]}</option>
                ))}
              </select>
            </div>
          </div>

          {ticket && !ticket.ffmpeg_available && (
            <small style={{color: '#b7c1b9', textAlign: 'center', fontSize: 11}}>
              Install ffmpeg on your laptop to enable 720p, 480p, and Audio Saver presets.
            </small>
          )}
        </div>
      </motion.div>
    </AnimatePresence>
  )
}
