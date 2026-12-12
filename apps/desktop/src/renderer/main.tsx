import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles/base.css'
import styles from './app.module.css'
import { App } from './app.tsx'
import { Wordmark } from './frame/wordmark.tsx'
import { UpdateProvider } from './settings/updates.tsx'
import { applyStoredTheme, installSystemThemeSync } from './theme.ts'
import { restoreDrafts } from './update-drafts.ts'
import { vela } from './vela.ts'

// macOS paints the window material behind the page; styles opt into it with this flag.
document.documentElement.dataset.platform = navigator.platform.startsWith('Mac')
  ? 'mac'
  : 'other'
applyStoredTheme()
installSystemThemeSync(vela?.onEvent)

function HostError() {
  return (
    <main className={styles.hostError}>
      <Wordmark heading />
      <p role="alert">Vela could not start. Check your settings and restart.</p>
    </main>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing renderer root')
void vela
  .restoreUpdate()
  .then((data) => {
    const resume = data ? restoreDrafts(data) : undefined
    createRoot(root).render(
      <StrictMode>
        <UpdateProvider>
          {new URLSearchParams(location.search).has('hostError') ? (
            <HostError />
          ) : (
            <App resume={resume} />
          )}
        </UpdateProvider>
      </StrictMode>,
    )
  })
  .catch((error) => {
    console.error(error)
    root.textContent =
      'Unable to restore Desktop drafts. Keep your user data and restart Vela.'
  })
