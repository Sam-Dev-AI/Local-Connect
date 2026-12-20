import {useCallback, useEffect, useState} from 'react'
import {
  canPromptInstall,
  isAndroidBrowser,
  isStandaloneMode,
  subscribeInstallState,
  triggerInstallPrompt,
} from '../../../android'

export function useInstallPrompt() {
  const [canInstall, setCanInstall] = useState(canPromptInstall)
  const [isStandalone, setIsStandalone] = useState(isStandaloneMode)

  useEffect(() => {
    const sync = () => {
      setCanInstall(canPromptInstall())
      setIsStandalone(isStandaloneMode())
    }
    sync()
    return subscribeInstallState(sync)
  }, [])

  const promptInstall = useCallback(() => triggerInstallPrompt(), [])

  return {
    canInstall,
    isStandalone,
    isAndroid: isAndroidBrowser(),
    promptInstall,
  }
}
