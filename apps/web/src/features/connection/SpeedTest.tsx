import {useEffect, useRef, useState} from 'react'
import {motion} from 'framer-motion'
import {ArrowDown, ArrowUp, Gauge} from 'lucide-react'
import {apiOrigin} from '../../../../android'

const testBytes = 32 * 1024 ** 2
type Result = {upload: number; download: number}
type SpeedWindow = Window & {
  LocalTransferHost?: {speedTest?: (origin: string, id: string, cancel: boolean) => void}
  __ltSpeedTest?: (id: string, upload: number, download: number, error: string) => void
  __ltSpeedProgress?: (id: string, label: string) => void
}

async function runSpeed(signal: AbortSignal, progress: (label: string) => void): Promise<Result> {
  const bridge = window as SpeedWindow
  const origin = apiOrigin()
  if (bridge.LocalTransferHost?.speedTest) {
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', cancel)
        if (bridge.__ltSpeedTest === finish) bridge.__ltSpeedTest = undefined
        if (bridge.__ltSpeedProgress === onProgress) bridge.__ltSpeedProgress = undefined
      }
      const cancel = () => {
        bridge.LocalTransferHost?.speedTest?.(origin, id, true)
        cleanup()
        reject(new DOMException('Cancelled', 'AbortError'))
      }
      const onProgress = (request: string, label: string) => {
        if (request === id && label) progress(label)
      }
      const finish = (request: string, upload: number, download: number, error: string) => {
        if (request !== id) return
        cleanup()
        if (error) reject(new Error(error))
        else resolve({upload, download})
      }
      signal.addEventListener('abort', cancel, {once: true})
      bridge.__ltSpeedProgress = onProgress
      bridge.__ltSpeedTest = finish
      progress('Measuring upload…')
      bridge.LocalTransferHost?.speedTest?.(origin, id, false)
    })
  }
  const options = {credentials: 'include' as const, cache: 'no-store' as const, signal}
  const payload = new Uint8Array(testBytes)
  progress('Measuring upload…')
  let start = performance.now()
  const sent = await fetch(origin + '/api/speed/upload', {...options, method: 'POST', body: payload})
  if (!sent.ok || (await sent.json()).bytes !== testBytes) throw new Error('The upload test could not finish.')
  const upload = testBytes / Math.max(1, performance.now() - start) / 1000
  progress('Measuring download…')
  start = performance.now()
  const received = await fetch(origin + '/api/speed/download', options)
  if (!received.ok || !received.body) throw new Error('The download test could not start.')
  let bytes = 0
  const reader = received.body.getReader()
  try {
    for (;;) {
      const {done, value} = await reader.read()
      if (done) break
      bytes += value.byteLength
    }
  } finally { reader.releaseLock() }
  if (bytes !== testBytes) throw new Error('The download test ended early.')
  return {upload, download: bytes / Math.max(1, performance.now() - start) / 1000}
}

export function SpeedTest({connected, owner}: {connected: boolean; owner: boolean}) {
  const current = useRef<AbortController | null>(null)
  const [result, setResult] = useState<Result>()
  const [status, setStatus] = useState('')
  const [testing, setTesting] = useState(false)
  useEffect(() => () => current.current?.abort(), [])
  useEffect(() => {
    const abort = () => current.current?.abort()
    window.addEventListener('offline', abort)
    return () => window.removeEventListener('offline', abort)
  }, [])

  async function start() {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller
    setTesting(true)
    setResult(undefined)
    try {
      setResult(await runSpeed(controller.signal, setStatus))
      setStatus('')
    } catch (error) {
      setStatus(controller.signal.aborted ? 'Test cancelled' : (error as Error).message)
    } finally {
      current.current = null
      setTesting(false)
    }
  }

  return <section className={'panel speed-panel' + (owner ? ' speed-panel-owner' : '')}>
    <div className="panel-heading"><span className="section-icon"><Gauge size={20}/></span>
      <div><h2>Transfer speed</h2><p>{owner ? 'Run on your phone to measure the Wi-Fi link.' : 'Measure the connection between this phone and your laptop.'}</p></div>
    </div>
    {result && <motion.div className="speed-results"
      initial={{opacity: 0, y: 8}} animate={{opacity: 1, y: 0}} transition={{duration: 0.22}}>
      <div><ArrowUp size={16}/><span>Phone to laptop</span><strong>{result.upload.toFixed(1)} MB/s</strong><small>{result.upload > 0 ? '1 GB in about ' + Math.ceil(1000 / result.upload) + 's' : '—'}</small></div>
      <div><ArrowDown size={16}/><span>Laptop to phone</span><strong>{result.download.toFixed(1)} MB/s</strong><small>{result.download > 0 ? '1 GB in about ' + Math.ceil(1000 / result.download) + 's' : '—'}</small></div>
    </motion.div>}
    {status && <p className="speed-status" role="status">{status}</p>}
    {!owner && (testing ? <button className="button secondary" onClick={() => current.current?.abort()}>Cancel test</button> :
      <button className="button secondary" disabled={!connected} onClick={() => void start()}><Gauge size={16}/>{result ? 'Test again' : 'Test transfer speed'}</button>)}
  </section>
}
