import {useEffect, useRef} from 'react'
import {motion} from 'framer-motion'

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  danger = false,
  onConfirm,
  onCancel,
}: {
  open: boolean
  title: string
  message: string
  confirmLabel?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const node = dialogRef.current
    if (!node) return
    if (open && !node.open) node.showModal()
    else if (!open && node.open) node.close()
  }, [open])

  if (!open) return null

  return (
    <dialog
      ref={dialogRef}
      className="confirm-dialog"
      aria-labelledby="confirm-dialog-title"
      onCancel={event => {
        event.preventDefault()
        onCancel()
      }}
      onClick={event => {
        if (event.target === dialogRef.current) onCancel()
      }}
    >
      <motion.div className="confirm-dialog-body"
        initial={{opacity: 0, scale: 0.94, y: 6}}
        animate={{opacity: 1, scale: 1, y: 0}}
        transition={{type: 'spring', stiffness: 460, damping: 32}}>
        <h2 id="confirm-dialog-title">{title}</h2>
        <p>{message}</p>
        <div className="confirm-dialog-actions">
          <button type="button" className="button secondary" onClick={onCancel}>Cancel</button>
          <button type="button" className={'button ' + (danger ? 'danger-solid' : 'primary')} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </motion.div>
    </dialog>
  )
}
