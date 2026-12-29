import { useEffect, useState } from 'react'
import {
  type SettingsState,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../shared/bridge.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import {
  type DirectModelsConfigState,
  mergeDirectModelsConfig,
} from '../../shared/models-config.ts'
import { applyDirectModelsConfig, savePreferences } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { providerOf } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { ModelForm } from './model-form.tsx'
import { styles } from './settings-page-styles.ts'
import { UtilityModelRow } from './utility-model-section.tsx'

function formatThinkingLevel(level: string, t: TranslateFn): string {
  if ((THINKING_LEVELS as readonly string[]).includes(level)) {
    return t(`settings.models.thinking.${level as ThinkingLevel}`)
  }
  return level
}

export function ModelsActiveSection({
  loadError,
  onRetry,
  effectiveSettings,
  provider,
  customProviders,
  keySource,
  hasDirectBridge,
  removingProvider,
  onRemoveProvider,
  onEdit,
  highlighted = false,
}: {
  loadError: string
  onRetry: () => void
  effectiveSettings: SettingsState
  provider: SettingsState['providers'][number] | undefined
  customProviders: SettingsState['providers']
  keySource: string | undefined
  hasDirectBridge: boolean
  removingProvider: string | undefined
  onRemoveProvider: (name: string) => void
  onEdit?: () => void
  highlighted?: boolean
}) {
  const { t } = useI18n()
  if (loadError) {
    return (
      <div className={styles.cardRow} data-models-load-error="true">
        <div className={styles.cardMain}>
          <span className={styles.error} role="alert">
            {loadError}
          </span>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
          {t('common.action.retry')}
        </Button>
      </div>
    )
  }

  return (
    <>
      <div
        id="row-vela-model"
        data-search-hit={highlighted ? 'true' : undefined}
        className={styles.cardRow}
      >
        <div className={styles.cardMain}>
          <div className={styles.cardTitle}>
            <span>{t('settings.agents.velaModelLabel')}</span>
            <span className={cn(styles.badge, 'font-mono')}>
              {effectiveSettings.model ?? t('settings.models.notSet')}
            </span>
            {effectiveSettings.thinkingLevel ? (
              <span className={styles.badge}>
                {formatThinkingLevel(effectiveSettings.thinkingLevel, t)}
              </span>
            ) : null}
            <span
              className={cn(
                styles.badge,
                keySource ? styles.badgeDefault : undefined,
              )}
              title={keySource ?? 'auth.json'}
            >
              {keySource
                ? t('settings.models.apiKeySaved')
                : t('settings.models.apiKeyNotSaved')}
            </span>
          </div>
          <span className={styles.cardSub}>
            {t('settings.agents.velaModelDesc')}
          </span>
          {provider?.custom ? (
            <span className={cn(styles.cardSub, 'font-mono text-[11px]')}>
              {provider.name} ·{' '}
              {provider.models.map((item) => item.id).join(', ')}
            </span>
          ) : null}
        </div>
        {onEdit ? (
          <div className={styles.rowActions}>
            <Button variant="secondary" size="sm" onClick={onEdit}>
              {t('settings.models.changeButton')}
            </Button>
          </div>
        ) : null}
      </div>

      {customProviders.length > 0 && hasDirectBridge
        ? customProviders.map((item) => (
            <div
              key={item.name}
              className={styles.cardRow}
              data-custom-provider={item.name}
            >
              <div className={styles.cardMain}>
                <div className={styles.cardTitle}>
                  <span>{item.name}</span>
                  <span className={styles.badge}>
                    {t('settings.models.customProvider')}
                  </span>
                </div>
                <div className={styles.cardSub}>
                  {item.models.map((model) => model.id).join(', ')}
                </div>
              </div>
              <div className={styles.rowActions}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={removingProvider !== undefined}
                  onClick={() => onRemoveProvider(item.name)}
                >
                  {t('common.action.remove')}
                </Button>
              </div>
            </div>
          ))
        : null}
    </>
  )
}

/** Honestly scoped Vela CLI & background utility model card backed directly by `~/.vela`. */
export function VelaModelsSection({
  settings,
  highlightRowId,
}: {
  settings: SettingsState
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const [directState, setDirectState] = useState<DirectModelsConfigState>()
  const [directLoadError, setDirectLoadError] = useState('')
  const [directLoadSeq, setDirectLoadSeq] = useState(0)
  const [editing, setEditing] = useState(false)
  const [savingUtilityModel, setSavingUtilityModel] = useState(false)
  const [removingProvider, setRemovingProvider] = useState<string>()
  const [saveError, setSaveError] = useState('')

  useEffect(() => {
    void directLoadSeq
    const directBridge = vela?.modelsConfig
    if (!directBridge) return
    let active = true
    setDirectLoadError('')
    void directBridge
      .getState()
      .then((next) => {
        if (!active) return
        setDirectLoadError('')
        setDirectState(next)
        applyDirectModelsConfig(next)
      })
      .catch((cause) => {
        if (!active) return
        setDirectState(undefined)
        setDirectLoadError(errorMessage(cause))
      })
    return () => {
      active = false
    }
  }, [directLoadSeq])

  const effectiveSettings = mergeDirectModelsConfig(settings, directState)
  const provider = effectiveSettings.providers.find(
    (item) => item.name === providerOf(effectiveSettings.model),
  )
  const customProviders = effectiveSettings.providers.filter(
    (item) => item.custom,
  )
  const keySource = provider?.credential

  const selectUtilityModel = async (utilityModel: string | null) => {
    if (savingUtilityModel) return
    setSavingUtilityModel(true)
    setSaveError('')
    try {
      if (vela?.modelsConfig?.setUtilityModel) {
        const next = await vela.modelsConfig.setUtilityModel(utilityModel)
        setDirectState(next)
        applyDirectModelsConfig(next)
      } else {
        await savePreferences({ utilityModel })
      }
    } catch (cause) {
      setSaveError(errorMessage(cause))
    } finally {
      setSavingUtilityModel(false)
    }
  }

  const removeCustomProvider = async (name: string) => {
    if (!vela?.modelsConfig || removingProvider) return
    setRemovingProvider(name)
    setSaveError('')
    try {
      const next = await vela.modelsConfig.removeProvider(name, {
        removeCredential: true,
      })
      setDirectState(next)
      applyDirectModelsConfig(next)
    } catch (cause) {
      setSaveError(errorMessage(cause))
    } finally {
      setRemovingProvider(undefined)
    }
  }

  return (
    <>
      <p className={styles.groupLabel}>
        {t('settings.agents.velaModelsGroup')}
      </p>
      {saveError ? (
        <p className={styles.error} role="alert">
          {saveError}
        </p>
      ) : null}
      <div className={styles.card}>
        <ModelsActiveSection
          loadError={directLoadError}
          onRetry={() => setDirectLoadSeq((seq) => seq + 1)}
          effectiveSettings={effectiveSettings}
          provider={provider}
          customProviders={customProviders}
          keySource={keySource}
          hasDirectBridge={Boolean(vela?.modelsConfig)}
          removingProvider={removingProvider}
          onRemoveProvider={(name) => void removeCustomProvider(name)}
          onEdit={() => setEditing(true)}
          highlighted={highlightRowId === 'row-vela-model'}
        />
        <UtilityModelRow
          settings={effectiveSettings}
          saving={savingUtilityModel}
          onSelect={(next) => void selectUtilityModel(next)}
          highlighted={highlightRowId === 'row-utility-model'}
        />
      </div>

      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent
          title={t('settings.models.changeDialogTitle')}
          description={t('settings.models.changeDialogDesc')}
        >
          <ModelForm
            settings={effectiveSettings}
            submitLabel={t('projects.setup.submitVerifySave')}
            onSaved={(next) => {
              setDirectLoadError('')
              setDirectState(next)
              applyDirectModelsConfig(next)
            }}
            done={() => setEditing(false)}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
