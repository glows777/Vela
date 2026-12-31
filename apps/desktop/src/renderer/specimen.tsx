import { MotionConfig } from 'motion/react'
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import tokens from '../../design/tokens.json'
import { THEME_PREFERENCES, type ThemePreference } from '../shared/bridge.ts'
import { applyTheme, installSystemThemeSync } from './theme.ts'
import { Button } from './ui/button.tsx'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from './ui/dialog.tsx'
import { MacCheckboxTile } from './ui/mac-checkbox-tile.tsx'
import { MacSegmented } from './ui/mac-segmented.tsx'
import { Select } from './ui/select.tsx'
import { Switch } from './ui/switch.tsx'
import '../styles/base.css'
import '../styles/specimen.css'

const themeChoices = THEME_PREFERENCES

function Specimen() {
  const [theme, setTheme] = useState<ThemePreference>('system')
  const [pressed, setPressed] = useState(false)
  const [sourceKind, setSourceKind] = useState<'local' | 'lark'>('local')
  const [envChoice, setEnvChoice] = useState<'local' | 'docker'>('local')
  const [panelTab, setPanelTab] = useState<'overview' | 'preferences'>(
    'overview',
  )
  const [skillChecked, setSkillChecked] = useState(true)

  useEffect(() => installSystemThemeSync(), [])

  return (
    <main className="specimen">
      <header className="specimen-header">
        <div>
          <p className="eyebrow">VELA FOUNDATION</p>
          <h1>Vela design foundation</h1>
        </div>
        <fieldset>
          <legend>Theme</legend>
          <div className="themes">
            {themeChoices.map((choice) => (
              <Button
                size="sm"
                variant={theme === choice ? 'primary' : 'secondary'}
                key={choice}
                aria-pressed={theme === choice}
                onClick={() => {
                  setTheme(choice)
                  applyTheme(choice, false, true)
                }}
              >
                {choice.replace('-', ' ')}
              </Button>
            ))}
          </div>
        </fieldset>
      </header>
      <p className="specimen-intro">
        Vela brand, native controls and motion. Development samples keep no
        product data.
      </p>
      <section aria-labelledby="type-heading" className="type-specimen">
        <div>
          <p className="eyebrow">01 / TYPE</p>
          <h2 id="type-heading">Typography</h2>
          <p>A clear thought deserves a little space.</p>
          <p className="muted" lang="zh">
            留一点空间，让想法清晰。
          </p>
          <p className="muted" lang="ja">
            考えるための、余白。
          </p>
          <code>Barlow Condensed / Geist / Geist Mono / native CJK</code>
        </div>
        <div className="seal" lang="ja" aria-hidden="true">
          試作
        </div>
      </section>
      <section aria-labelledby="controls-heading">
        <p className="eyebrow">02 / CONTROLS</p>
        <h2 id="controls-heading">Button and dialog</h2>
        <div className="control-row">
          <Button
            id="sample-button"
            aria-pressed={pressed}
            onClick={() => setPressed(!pressed)}
          >
            {pressed ? 'Selected' : 'Select sample'}
          </Button>
          <Button variant="secondary" disabled>
            Disabled sample
          </Button>
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="secondary">Open sample dialog</Button>
            </DialogTrigger>
            <DialogContent
              title="Sample dialog"
              description="A development sample with Vela motion and keyboard focus."
            >
              <p>The dialog inherits the document theme through its portal.</p>
              <DialogClose asChild>
                <Button>Done</Button>
              </DialogClose>
            </DialogContent>
          </Dialog>
          <Select
            label="Sample environment"
            value={envChoice}
            options={[
              { value: 'local', label: 'Local host' },
              { value: 'docker', label: 'Docker sandbox' },
            ]}
            onChange={setEnvChoice}
            compact
          />
          <MacSegmented
            label="Project source"
            value={sourceKind}
            options={[
              { value: 'local', label: 'Local folder' },
              { value: 'lark', label: 'Lark group' },
            ]}
            onChange={setSourceKind}
          />
        </div>
        <div style={{ marginTop: 12, maxWidth: 360 }}>
          <MacCheckboxTile
            title="Allowed Skills (:ro)"
            meta="v0.10"
            description="Mount read-only workspace skills inside the environment."
            checked={skillChecked}
            onChange={setSkillChecked}
          />
        </div>
        <p className="muted">
          Use Tab, Enter, and Escape to inspect focus and dismissal.
        </p>
      </section>
      <section aria-labelledby="tabs-heading">
        <p className="eyebrow">03 / NAVIGATION</p>
        <h2 id="tabs-heading">Segmented panels and switch</h2>
        <MacSegmented
          label="Sample panels"
          value={panelTab}
          options={[
            { value: 'overview', label: 'Overview' },
            { value: 'preferences', label: 'Preferences' },
          ]}
          onChange={setPanelTab}
        />
        <div style={{ marginTop: 12 }}>
          {panelTab === 'overview' ? (
            <p className="muted">
              Vela segmented controls switch panels directly.
            </p>
          ) : (
            <Switch label="Sample preference" defaultChecked />
          )}
        </div>
      </section>
      <section aria-labelledby="palette-heading">
        <p className="eyebrow">04 / COLOUR</p>
        <h2 id="palette-heading">Vela palette</h2>
        <div className="swatches">
          {[
            'white',
            'paper',
            'ink',
            'teal',
            'mint',
            'accent',
            'muted',
            'border-strong',
          ].map((name) => (
            <div className="swatch" key={name}>
              <div style={{ background: `var(--vela-${name})` }} />
              <code>vela-{name}</code>
            </div>
          ))}
        </div>
      </section>
      <footer>
        <span>
          {tokens.themes.length} themes · local assets · native Vela controls
        </span>
        <span>Development only</span>
      </footer>
    </main>
  )
}
const root = document.getElementById('root')
if (!root) throw new Error('Missing specimen root')
createRoot(root).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <Specimen />
    </MotionConfig>
  </StrictMode>,
)
