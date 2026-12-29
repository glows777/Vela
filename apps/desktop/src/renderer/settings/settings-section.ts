import type { MessageKey } from '../../shared/i18n/index.ts'

/** Canonical top-level sections in Vela Desktop Settings (3 clusters, 7 tabs). */
export type CanonicalSettingsSection =
  | 'general'
  | 'appearance'
  | 'notifications'
  | 'agents'
  | 'devices'
  | 'integrations'
  | 'about'

/** Legacy Settings section IDs mapped transparently to canonical sections. */
type LegacySettingsSection =
  | 'herdr'
  | 'models'
  | 'mobile'
  | 'artifacts'
  | 'logs'

/** Valid top-level and legacy alias sections accepted by Settings routing. */
export type SettingsSection = CanonicalSettingsSection | LegacySettingsSection

type SettingsClusterId = 'preferences' | 'workspace' | 'system'

interface SettingsNavItem {
  readonly id: CanonicalSettingsSection
  readonly labelKey: Extract<MessageKey, `settings.sections.${string}`>
}

interface SettingsNavCluster {
  readonly id: SettingsClusterId
  readonly labelKey: Extract<MessageKey, `settings.clusters.${string}`>
  readonly items: readonly SettingsNavItem[]
}

export const SETTINGS_CLUSTERS: readonly SettingsNavCluster[] = [
  {
    id: 'preferences',
    labelKey: 'settings.clusters.preferences',
    items: [
      { id: 'general', labelKey: 'settings.sections.general' },
      { id: 'appearance', labelKey: 'settings.sections.appearance' },
      { id: 'notifications', labelKey: 'settings.sections.notifications' },
    ],
  },
  {
    id: 'workspace',
    labelKey: 'settings.clusters.workspace',
    items: [
      { id: 'agents', labelKey: 'settings.sections.agents' },
      { id: 'devices', labelKey: 'settings.sections.devices' },
      { id: 'integrations', labelKey: 'settings.sections.integrations' },
    ],
  },
  {
    id: 'system',
    labelKey: 'settings.clusters.system',
    items: [{ id: 'about', labelKey: 'settings.sections.about' }],
  },
] as const

export const SETTINGS_SECTION_ORDER: readonly CanonicalSettingsSection[] =
  SETTINGS_CLUSTERS.flatMap((cluster) => cluster.items.map((item) => item.id))

/** Normalizes canonical and legacy Settings section identifiers to a canonical tab ID. */
export function normalizeSettingsSection(
  section: SettingsSection | string | undefined,
): CanonicalSettingsSection {
  switch (section) {
    case 'general':
    case 'appearance':
    case 'notifications':
    case 'agents':
    case 'devices':
    case 'integrations':
    case 'about':
      return section
    case 'herdr':
    case 'models':
      return 'agents'
    case 'mobile':
      return 'devices'
    case 'artifacts':
      return 'integrations'
    case 'logs':
      return 'about'
    default:
      return 'general'
  }
}
