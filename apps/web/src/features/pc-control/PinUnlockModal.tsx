import {useEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {AnimatePresence, motion} from 'framer-motion'
import {KeyRound, LoaderCircle, Lock, X} from 'lucide-react'
import {ApiError} from '../../shared/api'
import {pcApi} from './pcApi'

export function PinUnlockModal({
  open,
  onUnlocked,
  onClose,
}: {
  open: boolean
  onUnlocked: () => void
  onClose: () => void
}) {
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lockoutSeconds, setLockoutSeconds] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) {
      setPin('')
      setError('')
      return
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 60)
    return () => window.clearTimeout(timer)
  }, [open])

  useEffect(() => {
    if (lockoutSeconds <= 0) return
    const timer = window.setInterval(() => {
      setLockoutSeconds(prev => (prev <= 1 ? 0 : prev - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [lockoutSeconds])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const cleaned = pin.trim()
    if (!cleaned || busy || lockoutSeconds > 0) return
    setBusy(true)
    setError('')
    try {
      await pcApi.verifyPin(cleaned)
      setPin('')
      onUnlocked()
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setLockoutSeconds(60)
        setError(err.message || 'Too many attempts. Wait a moment and try again.')
      } else {
        setError((err as Error).message || 'Incorrect PIN')
      }
      setPin('')
      inputRef.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  const modal = (
    <AnimatePresence>
      {open && (
        <motion.div
          className="pc-modal-backdrop"
          initial={{opacity: 0}}
          animate={{opacity: 1}}
          exit={{opacity: 0}}
          transition={{duration: 0.16}}
          onClick={event => { if (event.target === event.currentTarget) onClose() }}
        >
          <motion.form
            className="pc-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pc-pin-title"
            initial={{opacity: 0, scale: 0.95, y: 10}}
            animate={{opacity: 1, scale: 1, y: 0}}
            exit={{opacity: 0, scale: 0.96, y: 6}}
            transition={{type: 'spring', stiffness: 460, damping: 32}}
            onSubmit={submit}
          >
            <div className="pc-modal-head">
              <div style={{display: 'flex', alignItems: 'center', gap: 10}}>
                <span className="section-icon"><Lock size={19}/></span>
                <div>
                  <h2 id="pc-pin-title">Enter PC Control PIN</h2>
                  <small style={{color: 'var(--muted)'}}>Unlocks this session for 12 hours</small>
                </div>
              </div>
              <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
                <X size={18}/>
              </button>
            </div>

            <div className="pc-field">
              <label htmlFor="pc-pin-field">PIN code</label>
              <input
                ref={inputRef}
                id="pc-pin-field"
                className="pc-pin-input"
                type="password"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={12}
                value={pin}
                disabled={busy || lockoutSeconds > 0}
                onChange={event => {
                  setPin(event.target.value)
                  if (error) setError('')
                }}
                placeholder="••••"
              />
              {error && (
                <small role="alert" style={{color: 'var(--danger)', fontWeight: 600}}>
                  {error}{lockoutSeconds > 0 ? ` (${lockoutSeconds}s)` : ''}
                </small>
              )}
            </div>

            <div className="pc-modal-actions">
              <button type="button" className="button secondary" onClick={onClose}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy || !pin.trim() || lockoutSeconds > 0}>
                {busy ? <LoaderCircle className="spin" size={16}/> : <KeyRound size={16}/>}
                Unlock
              </button>
            </div>
          </motion.form>
        </motion.div>
      )}
    </AnimatePresence>
  )
  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}
