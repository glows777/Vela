/** Static domain catalog registry shared across main, preload, HUD, and renderer. */

import enArtifacts from './locales/en/artifacts.json'
import enChat from './locales/en/chat.json'
import enCommon from './locales/en/common.json'
import enHerdr from './locales/en/herdr.json'
import enInspector from './locales/en/inspector.json'
import enMain from './locales/en/main.json'
import enNav from './locales/en/nav.json'
import enProjects from './locales/en/projects.json'
import enSettings from './locales/en/settings.json'
import zhHansArtifacts from './locales/zh-Hans/artifacts.json'
import zhHansChat from './locales/zh-Hans/chat.json'
import zhHansCommon from './locales/zh-Hans/common.json'
import zhHansHerdr from './locales/zh-Hans/herdr.json'
import zhHansInspector from './locales/zh-Hans/inspector.json'
import zhHansMain from './locales/zh-Hans/main.json'
import zhHansNav from './locales/zh-Hans/nav.json'
import zhHansProjects from './locales/zh-Hans/projects.json'
import zhHansSettings from './locales/zh-Hans/settings.json'
import type { SupportedLocale } from './locales.ts'

type PluralCategory = Intl.LDMLPluralRule

type PluralMessage = Partial<Record<PluralCategory, string>> & {
  readonly other: string
}

export type MessageEntry = string | PluralMessage

export type MessageCatalog = Readonly<Record<string, MessageEntry>>

function mergeDomains(
  ...domains: readonly Record<string, unknown>[]
): MessageCatalog {
  const merged: Record<string, MessageEntry> = {}
  for (const domain of domains) {
    for (const [key, value] of Object.entries(domain)) {
      merged[key] = value as MessageEntry
    }
  }
  return merged
}

export const DESKTOP_CATALOGS: Readonly<
  Record<SupportedLocale, MessageCatalog>
> = {
  en: mergeDomains(
    enCommon,
    enNav,
    enChat,
    enHerdr,
    enInspector,
    enArtifacts,
    enProjects,
    enSettings,
    enMain,
  ),
  'zh-Hans': mergeDomains(
    zhHansCommon,
    zhHansNav,
    zhHansChat,
    zhHansHerdr,
    zhHansInspector,
    zhHansArtifacts,
    zhHansProjects,
    zhHansSettings,
    zhHansMain,
  ),
}
