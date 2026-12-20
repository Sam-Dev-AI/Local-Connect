type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{outcome: 'accepted' | 'dismissed'}>
}

let deferredPrompt: BeforeInstallPromptEvent | null = null
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) listener()
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault()
    deferredPrompt = event as BeforeInstallPromptEvent
    notify()
  })
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null
    notify()
  })
}

export function isStandaloneMode() {
  if (typeof window === 'undefined') return false
  return window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (navigator as Navigator & {standalone?: boolean}).standalone === true
}

export function isAndroidBrowser() {
  if (typeof navigator === 'undefined') return false
  const uaData = (navigator as Navigator & {userAgentData?: {mobile?: boolean}}).userAgentData
  return /Android/i.test(navigator.userAgent) || Boolean(uaData?.mobile && /Linux/i.test(navigator.userAgent))
}

export function canPromptInstall() {
  return Boolean(deferredPrompt) && !isStandaloneMode()
}

export function subscribeInstallState(listener: () => void): () => void {
  listeners.add(listener)
  const media = typeof window !== 'undefined' ? window.matchMedia?.('(display-mode: standalone)') : undefined
  media?.addEventListener?.('change', listener)
  return () => {
    listeners.delete(listener)
    media?.removeEventListener?.('change', listener)
  }
}

export async function triggerInstallPrompt(): Promise<boolean> {
  if (!deferredPrompt) return false
  const promptEvent = deferredPrompt
  await promptEvent.prompt()
  const choice = await promptEvent.userChoice.catch(() => ({outcome: 'dismissed' as const}))
  if (choice.outcome === 'accepted') {
    deferredPrompt = null
    notify()
    return true
  }
  return false
}
