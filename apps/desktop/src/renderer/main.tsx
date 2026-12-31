import { MotionConfig } from 'motion/react'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import '../styles/base.css'
import { createTranslator } from '../shared/i18n/index.ts'
import { isMacPlatform } from '../shared/platform.ts'
import { App } from './app.tsx'
import { styles } from './app-styles.ts'
import { installCloseLayerSync } from './frame/close-layer.ts'
import { Wordmark } from './frame/wordmark.tsx'
import {
  applyStoredLocale,
  getLocaleState,
  I18nProvider,
  installLocaleSync,
  useI18n,
} from './i18n.tsx'
import { warmCommonShikiLanguages } from './inspector/shiki-highlighter.ts'
import { UpdateProvider } from './settings/updates.tsx'
import { ensureTerminalProfile } from './terminal-profile-store.ts'
import { applyStoredAppearance, installSystemThemeSync } from './theme.ts'
import { restoreDrafts } from './update-drafts.ts'
import { vela } from './vela.ts'
import { installWindowFocusSync } from './window-focus.ts'

// macOS paints the window material behind the page; styles opt into it with this flag.
document.documentElement.dataset.platform = isMacPlatform() ? 'mac' : 'other'
applyStoredAppearance()
installSystemThemeSync(vela?.onEvent)
applyStoredLocale()
installLocaleSync(vela?.onEvent)
installWindowFocusSync(vela?.onEvent)
installCloseLayerSync(vela?.onEvent, vela?.respondCloseLayer)
void ensureTerminalProfile().catch(() => {})
void warmCommonShikiLanguages().catch(() => {})

function HostError() {
  const { t } = useI18n()
  return (
    <main className={styles.hostError}>
      <Wordmark heading />
      <p role="alert">{t('nav.boot.hostError')}</p>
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
        <I18nProvider>
          <MotionConfig reducedMotion="user">
            <UpdateProvider>
              {new URLSearchParams(location.search).has('hostError') ? (
                <HostError />
              ) : (
                <App resume={resume} />
              )}
            </UpdateProvider>
          </MotionConfig>
        </I18nProvider>
      </StrictMode>,
    )
  })
  .catch(() => {
    root.textContent = createTranslator(getLocaleState().locale)(
      'nav.boot.restoreError',
    )
  })
