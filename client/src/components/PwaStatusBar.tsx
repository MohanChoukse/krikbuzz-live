import { useEffect, useState } from 'react'
import {
  applyServiceWorkerUpdate,
  isStandaloneDisplayMode,
  registerAppServiceWorker,
} from '../lib/pwa'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

export function PwaStatusBar() {
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  )
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(null)
  const [isInstalled, setIsInstalled] = useState(() => isStandaloneDisplayMode())
  const [showInstallHelp, setShowInstallHelp] = useState(false)
  const [waitingRegistration, setWaitingRegistration] =
    useState<ServiceWorkerRegistration | null>(null)
  const [serviceWorkerError, setServiceWorkerError] = useState(false)
  const [installError, setInstallError] = useState(false)
  const [isInstalling, setIsInstalling] = useState(false)
  const [registrationAttempt, setRegistrationAttempt] = useState(0)

  useEffect(() => {
    const handleOnline = () => setIsOnline(true)
    const handleOffline = () => setIsOnline(false)
    const handleBeforeInstall = (event: Event) => {
      event.preventDefault()
      setDeferredPrompt(event as BeforeInstallPromptEvent)
    }
    const handleAppInstalled = () => {
      setDeferredPrompt(null)
      setIsInstalled(true)
      setShowInstallHelp(false)
    }

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    window.addEventListener('beforeinstallprompt', handleBeforeInstall)
    window.addEventListener('appinstalled', handleAppInstalled)

    void registerAppServiceWorker({
      onError: () => setServiceWorkerError(true),
      onUpdateAvailable: (registration) => {
        setWaitingRegistration(registration)
      },
    })

    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall)
      window.removeEventListener('appinstalled', handleAppInstalled)
    }
  }, [registrationAttempt])

  async function handleInstallClick() {
    if (!deferredPrompt || isInstalling) return
    setIsInstalling(true)
    try {
      await deferredPrompt.prompt()
      const choice = await deferredPrompt.userChoice
      setInstallError(false)
      if (choice.outcome === 'accepted') setDeferredPrompt(null)
    } catch {
      setInstallError(true)
    } finally {
      setIsInstalling(false)
    }
  }

  const showBar = !isOnline || Boolean(waitingRegistration) || Boolean(deferredPrompt) || serviceWorkerError || installError
  if (!showBar && !showInstallHelp) {
    return null
  }

  return (
    <div className="pwa-status-stack">
      {!isOnline && (
        <div className="pwa-banner pwa-banner-offline" role="status">
          <span>
            Offline mode — Live updates, predictions, and chat are paused.
            Cached scorecards may be outdated.
          </span>
        </div>
      )}

      {serviceWorkerError && (
        <div className="pwa-banner pwa-banner-help" role="alert">
          <span>Offline support could not start. The live app remains available while connected.</span>
          <button
            className="pwa-banner-btn"
            onClick={() => {
              setServiceWorkerError(false)
              setRegistrationAttempt((attempt) => attempt + 1)
            }}
            type="button"
          >
            Retry offline support
          </button>
        </div>
      )}
      {installError && (
        <div className="pwa-banner pwa-banner-help" role="alert">
          <span>Installation could not be started. You can keep using Krikbuzz Live in this browser.</span>
        </div>
      )}

      {waitingRegistration && (
        <div className="pwa-banner pwa-banner-update" role="status">
          <span>A new version of Krikbuzz Live is ready.</span>
          <button
            className="pwa-banner-btn"
            onClick={() => applyServiceWorkerUpdate(waitingRegistration)}
            type="button"
          >
            Update App
          </button>
        </div>
      )}

      {!isInstalled && deferredPrompt && (
        <div className="pwa-banner pwa-banner-install" role="region" aria-label="Install application">
          <span>Install Krikbuzz Live for quick match access.</span>
          <div className="pwa-banner-actions">
            <button
              className="pwa-banner-btn"
              disabled={isInstalling}
              onClick={() => void handleInstallClick()}
              type="button"
            >
              {isInstalling ? 'Opening…' : 'Install App'}
            </button>
            <button
              aria-expanded={showInstallHelp}
              className="pwa-banner-link"
              onClick={() => setShowInstallHelp((prev) => !prev)}
              type="button"
            >
              {showInstallHelp ? 'Hide guide' : 'Help'}
            </button>
          </div>
        </div>
      )}

      {showInstallHelp && !isInstalled && (
        <div className="pwa-banner pwa-banner-help" role="note">
          <span>
            If no prompt appears, open your browser menu and choose{' '}
            <strong>Install app</strong> or{' '}
            <strong>Share &rarr; Add to Home Screen</strong>.
          </span>
        </div>
      )}
    </div>
  )
}
