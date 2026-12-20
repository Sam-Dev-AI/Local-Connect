import {useEffect, useRef, useState} from 'react'
import jsQR from 'jsqr'
import {QrCode, X} from 'lucide-react'

export function QrScanner({onScan, onClose}: {onScan: (value: string) => void; onClose: () => void}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    let stream: MediaStream | undefined
    let frameId = 0

    async function start() {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {facingMode: {ideal: 'environment'}},
          audio: false,
        })
        if (!active) {
          stream.getTracks().forEach(t => t.stop())
          return
        }
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        await video.play()

        const tick = () => {
          if (!active) return
          const canvas = canvasRef.current
          if (canvas && video.readyState >= video.HAVE_ENOUGH_DATA) {
            const width = video.videoWidth
            const height = video.videoHeight
            if (width && height) {
              canvas.width = width
              canvas.height = height
              const ctx = canvas.getContext('2d', {willReadFrequently: true})
              if (ctx) {
                ctx.drawImage(video, 0, 0, width, height)
                const image = ctx.getImageData(0, 0, width, height)
                const code = jsQR(image.data, width, height, {inversionAttempts: 'dontInvert'})
                if (code?.data) {
                  onScan(code.data)
                  return
                }
              }
            }
          }
          frameId = window.requestAnimationFrame(tick)
        }
        frameId = window.requestAnimationFrame(tick)
      } catch {
        if (active) setError('Camera permission is required to scan the QR code.')
      }
    }

    void start()
    return () => {
      active = false
      window.cancelAnimationFrame(frameId)
      stream?.getTracks().forEach(t => t.stop())
    }
  }, [onScan])

  return (
    <div className="qr-scanner-backdrop" role="dialog" aria-modal="true" aria-label="Scan pairing QR code">
      <div className="qr-scanner-modal">
        <div className="qr-scanner-header">
          <div className="qr-scanner-title"><QrCode size={18}/> <strong>Scan pairing QR code</strong></div>
          <button type="button" className="icon-button" aria-label="Close scanner" onClick={onClose}><X size={18}/></button>
        </div>
        {error ? (
          <p className="qr-scanner-error">{error}</p>
        ) : (
          <div className="qr-scanner-viewport">
            <video ref={videoRef} playsInline muted/>
            <canvas ref={canvasRef} hidden/>
            <div className="qr-scanner-frame" aria-hidden="true"/>
          </div>
        )}
        <p className="qr-scanner-hint">Point your camera at the QR code shown on your Windows laptop.</p>
      </div>
    </div>
  )
}
