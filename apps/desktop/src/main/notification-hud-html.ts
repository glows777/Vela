/**
 * Self-contained HTML/CSS/DOM renderer payload and offline asset loader for the
 * floating Desktop Alert HUD overlay window.
 *
 * Security invariants:
 * - Strict nonce-based CSP (`default-src 'none'; img-src data:; style-src 'nonce-...'; script-src 'nonce-...'`).
 * - Zero `innerHTML` assignments; every title, body, subtitle, and status label is set via `textContent`.
 * - Zero network requests; brand icons are loaded from bundled local assets as `data:` URIs.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createTranslator,
  DEFAULT_LOCALE,
  LOCALE_SPECS,
  type SupportedLocale,
} from '../shared/i18n/index.ts'
import type {
  NotificationHudEngine,
  NotificationHudIcons,
} from '../shared/notification-hud.ts'
import {
  HUD_CARD_GAP,
  HUD_CARD_WIDTH,
  HUD_WINDOW_PAD_BOTTOM,
  HUD_WINDOW_PAD_TOP,
  HUD_WINDOW_PAD_X,
} from './notification-hud-model.ts'

const ICON_ASSET_SPECS: Readonly<
  Record<
    Exclude<NotificationHudEngine, 'shell'>,
    { builtFile: string; srcRelPath: string; mime: string }
  >
> = {
  agy: {
    builtFile: 'antigravity.svg',
    srcRelPath: 'agents/antigravity.svg',
    mime: 'image/svg+xml',
  },
  claude: {
    builtFile: 'claude.svg',
    srcRelPath: 'agents/claude.svg',
    mime: 'image/svg+xml',
  },
  codex: {
    builtFile: 'codex.svg',
    srcRelPath: 'agents/codex.svg',
    mime: 'image/svg+xml',
  },
  pi: {
    builtFile: 'pi.svg',
    srcRelPath: 'agents/pi.svg',
    mime: 'image/svg+xml',
  },
  vela: {
    builtFile: 'vela-icon-180.png',
    srcRelPath: 'vela-icon-180.png',
    mime: 'image/png',
  },
}

const iconCacheByDir = new Map<string, NotificationHudIcons>()

function resolveAssetFile(
  baseDir: string,
  builtFile: string,
  srcRelPath: string,
): string | undefined {
  const candidates = [
    path.join(baseDir, 'hud-icons', builtFile),
    path.resolve(baseDir, '../assets', srcRelPath),
    path.resolve(baseDir, '../../src/assets', srcRelPath),
    path.resolve(baseDir, '../../../src/assets', srcRelPath),
  ]
  return candidates.find((candidate) => existsSync(candidate))
}

/** Loads the 5 brand icon assets from disk/ASAR as cached offline `data:` URIs. */
export function loadHudIcons(
  mainDir: string = path.dirname(fileURLToPath(import.meta.url)),
): NotificationHudIcons {
  const cached = iconCacheByDir.get(mainDir)
  if (cached) return cached

  const resolved: Record<Exclude<NotificationHudEngine, 'shell'>, string> = {
    agy: '',
    claude: '',
    codex: '',
    pi: '',
    vela: '',
  }

  for (const [engine, spec] of Object.entries(ICON_ASSET_SPECS) as [
    Exclude<NotificationHudEngine, 'shell'>,
    (typeof ICON_ASSET_SPECS)[Exclude<NotificationHudEngine, 'shell'>],
  ][]) {
    const filePath = resolveAssetFile(mainDir, spec.builtFile, spec.srcRelPath)
    if (!filePath) continue
    try {
      const base64 = readFileSync(filePath).toString('base64')
      resolved[engine] = `data:${spec.mime};base64,${base64}`
    } catch {
      // Fall back to empty string so a missing icon never blocks alert rendering.
    }
  }

  iconCacheByDir.set(mainDir, resolved)
  return resolved
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function serializeScriptString(text: string): string {
  return JSON.stringify(text)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

/** Builds the complete self-contained HTML document for the transparent HUD window. */
export function buildNotificationHudHtml(
  nonce: string,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  const safeNonce = nonce.replace(/[^A-Za-z0-9+/=_-]/g, '')
  const t = createTranslator(locale)
  const htmlLang = LOCALE_SPECS[locale].htmlLang
  const windowTitle = escapeHtml(t('main.hud.windowTitle'))
  const dismissAriaLiteral = serializeScriptString(t('main.hud.dismissAria'))
  const dismissTitleLiteral = serializeScriptString(t('main.hud.dismissTitle'))
  const css = `
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
  color: var(--vela-ink, #122f30);
  user-select: none;
  -webkit-font-smoothing: antialiased;
}
.hud-stage {
  padding: ${HUD_WINDOW_PAD_TOP}px ${HUD_WINDOW_PAD_X}px ${HUD_WINDOW_PAD_BOTTOM}px ${HUD_WINDOW_PAD_X}px;
  width: 100%;
}
.hud-stack {
  width: min(${HUD_CARD_WIDTH}px, 100%);
  display: flex;
  flex-direction: column;
  gap: ${HUD_CARD_GAP}px;
}
.hud-card {
  position: relative;
  overflow: hidden;
  border-radius: 16px;
  background: var(--hud-bg, rgba(255, 255, 255, 0.94));
  border: 1px solid var(--hud-border, rgba(18, 47, 48, 0.11));
  box-shadow: var(--hud-shadow, 0 18px 44px -10px rgba(12, 30, 30, 0.22));
  backdrop-filter: blur(28px) saturate(1.8);
  -webkit-backdrop-filter: blur(28px) saturate(1.8);
  padding: 13px 14px 15px 13px;
  display: flex;
  align-items: flex-start;
  gap: 11px;
  cursor: pointer;
  transition: transform 180ms cubic-bezier(0.16, 1, 0.3, 1), opacity 160ms ease, box-shadow 140ms ease;
}
.hud-card.entering {
  animation: hud-in 240ms cubic-bezier(0.16, 1, 0.3, 1);
}
.hud-card.exiting {
  opacity: 0;
  transform: translateX(18px) scale(0.97);
  pointer-events: none;
  transition: transform 160ms cubic-bezier(0.32, 0.72, 0, 1), opacity 160ms ease;
}
@keyframes hud-in {
  from { opacity: 0; transform: translateX(22px) scale(0.97); }
  to { opacity: 1; transform: translateX(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .hud-card,
  .hud-card.entering,
  .hud-card.exiting,
  .hud-state,
  .hud-close {
    animation: none !important;
    transition: none !important;
  }
}
.hud-card:hover {
  box-shadow: var(--hud-shadow-hover, var(--hud-shadow));
}
.hud-avatar-wrap {
  position: relative;
  width: 32px;
  height: 32px;
  flex: none;
  margin-top: 1px;
}
.hud-avatar-box {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--vela-sidebar, #f1f4f2);
  border: 0.5px solid var(--vela-hairline, rgba(18, 47, 48, 0.10));
  display: grid;
  place-items: center;
  overflow: hidden;
  color: var(--vela-muted, #4e6260);
}
.hud-avatar-box.round {
  border-radius: 50%;
}
.hud-avatar-box img {
  width: 20px;
  height: 20px;
  object-fit: contain;
  display: block;
  pointer-events: none;
}
.hud-avatar-box.full img {
  width: 32px;
  height: 32px;
  object-fit: cover;
}
.hud-content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.hud-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.hud-title {
  flex: 1;
  min-width: 0;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--vela-ink, #122f30);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hud-state {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--vela-subtle, #5d716e);
  transition: opacity 120ms ease;
}
.hud-state.blocked,
.hud-state.error {
  color: var(--vela-accent-ink, #b93f25);
}
.hud-state-dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  background: var(--vela-live-dot, #1f7a53);
  box-shadow: 0 0 0 2px var(--vela-live-soft, rgba(31, 122, 83, 0.14));
}
.hud-state.blocked .hud-state-dot,
.hud-state.error .hud-state-dot {
  background: var(--vela-accent, #e05a3e);
  box-shadow: 0 0 0 2px var(--vela-accent-soft, rgba(224, 90, 62, 0.13));
}
.hud-body {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--vela-muted, #425654);
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.hud-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  font-size: 11px;
  color: var(--vela-subtle, #5d716e);
  min-width: 0;
}
.hud-space {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hud-close {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 99px;
  background: var(--vela-paper, #ffffff);
  color: var(--vela-muted, #425654);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.14), 0 0 0 0.5px var(--vela-hairline, rgba(18, 47, 48, 0.10));
  display: grid;
  place-items: center;
  cursor: pointer;
  opacity: 0;
  transform: scale(0.9);
  transition: opacity 120ms ease, transform 120ms ease, color 120ms ease;
}
.hud-card:hover .hud-close {
  opacity: 1;
  transform: scale(1);
}
.hud-card:hover .hud-state {
  opacity: 0;
}
.hud-close:hover {
  color: var(--vela-ink, #122f30);
}
.hud-progress-track {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2.5px;
  background: var(--hud-bar-track, rgba(18, 47, 48, 0.06));
}
.hud-progress-fill {
  height: 100%;
  width: 100%;
  background: var(--hud-bar, rgba(18, 47, 48, 0.24));
  transform-origin: left center;
}
.hud-card.state-blocked .hud-progress-fill,
.hud-card.state-error .hud-progress-fill {
  background: var(--vela-accent, #e05a3e);
  opacity: 0.65;
}
`

  const script = `
(() => {
  const hud = window.velaHud;
  if (!hud) return;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const stackEl = document.getElementById('hud-stack');
  if (!stackEl) return;

  const EXIT_FALLBACK_MS = 220;
  const nodesById = new Map();
  const exitingById = new Map();
  const cardsById = new Map();
  const hoveredIds = new Set();
  let icons = {};
  let rafId = 0;
  let lastFrameMs = 0;
  let lastReportedHeight = 0;

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function makeSvgIcon(paths, size) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of paths) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function applyTheme(state) {
    const root = document.documentElement;
    root.dataset.theme = state.themeMode || 'light';
    const vars = state.themeVars || {};
    for (const [k, v] of Object.entries(vars)) {
      root.style.setProperty(k, v);
    }
  }

  function createCardNode(card) {
    const el = document.createElement('div');
    el.className = 'hud-card state-' + card.state + ' entering';
    el.dataset.cardId = card.id;
    el.setAttribute('role', 'status');
    el.addEventListener('animationend', () => el.classList.remove('entering'), { once: true });

    const avatarWrap = document.createElement('div');
    avatarWrap.className = 'hud-avatar-wrap';
    const avatarBox = document.createElement('div');
    const isVela = card.engine === 'vela';
    avatarBox.className = isVela ? 'hud-avatar-box round full' : 'hud-avatar-box';

    const iconSrc = card.engine !== 'shell' ? icons[card.engine] : '';
    if (iconSrc) {
      const img = document.createElement('img');
      img.src = iconSrc;
      img.alt = '';
      img.draggable = false;
      avatarBox.appendChild(img);
    } else {
      avatarBox.appendChild(makeSvgIcon(['M4 17l6-5-6-5', 'M12 19h8'], 16));
    }
    avatarWrap.appendChild(avatarBox);
    el.appendChild(avatarWrap);

    const content = document.createElement('div');
    content.className = 'hud-content';

    const head = document.createElement('div');
    head.className = 'hud-head';
    const titleEl = document.createElement('span');
    titleEl.className = 'hud-title';
    titleEl.textContent = card.title;
    head.appendChild(titleEl);

    const stateEl = document.createElement('span');
    stateEl.className = 'hud-state ' + card.state;
    const dotEl = document.createElement('span');
    dotEl.className = 'hud-state-dot';
    const labelEl = document.createElement('span');
    labelEl.textContent = card.stateLabel;
    stateEl.appendChild(dotEl);
    stateEl.appendChild(labelEl);
    head.appendChild(stateEl);
    content.appendChild(head);

    const bodyEl = document.createElement('p');
    bodyEl.className = 'hud-body';
    bodyEl.textContent = card.body;
    content.appendChild(bodyEl);

    if (card.subtitle) {
      const metaEl = document.createElement('div');
      metaEl.className = 'hud-meta';
      const spaceEl = document.createElement('span');
      spaceEl.className = 'hud-space';
      spaceEl.textContent = card.subtitle;
      metaEl.appendChild(spaceEl);
      content.appendChild(metaEl);
    }
    el.appendChild(content);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'hud-close';
    closeBtn.setAttribute('aria-label', ${dismissAriaLiteral});
    closeBtn.title = ${dismissTitleLiteral};
    closeBtn.appendChild(makeSvgIcon(['M18 6 6 18', 'm6 6 12 12'], 11));
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hud.dismissCard(card.id);
    });
    el.appendChild(closeBtn);

    const track = document.createElement('div');
    track.className = 'hud-progress-track';
    const fill = document.createElement('div');
    fill.className = 'hud-progress-fill';
    const ratio = card.durationMs > 0 ? Math.max(0, Math.min(1, card.remainingMs / card.durationMs)) : 0;
    fill.style.transform = 'scaleX(' + ratio + ')';
    track.appendChild(fill);
    el.appendChild(track);

    el.addEventListener('pointerenter', () => {
      hoveredIds.add(card.id);
      const entry = cardsById.get(card.id);
      if (entry) entry.paused = true;
      hud.setHovered(card.id, true);
    });
    el.addEventListener('pointerleave', () => {
      hoveredIds.delete(card.id);
      const entry = cardsById.get(card.id);
      if (entry) entry.paused = false;
      hud.setHovered(card.id, false);
      ensureAnimation();
    });
    el.addEventListener('click', () => {
      hud.clickCard(card.id);
    });

    return { el, fill };
  }

  function reportMeasuredHeight() {
    const height = Math.ceil(stackEl.getBoundingClientRect().height);
    if (height !== lastReportedHeight) {
      lastReportedHeight = height;
      hud.reportHeight(height);
    }
  }

  function stepAnimation(now) {
    rafId = 0;
    const dt = lastFrameMs ? Math.max(0, now - lastFrameMs) : 0;
    lastFrameMs = now;
    let hasRunning = false;
    for (const [id, entry] of cardsById.entries()) {
      if (!entry.paused && entry.remainingMs > 0) {
        entry.remainingMs = Math.max(0, entry.remainingMs - dt);
        if (entry.remainingMs > 0) hasRunning = true;
      }
      const node = nodesById.get(id);
      if (node && entry.durationMs > 0) {
        const ratio = Math.max(0, Math.min(1, entry.remainingMs / entry.durationMs));
        node.fill.style.transform = 'scaleX(' + ratio + ')';
      }
    }
    if (hasRunning) {
      rafId = requestAnimationFrame(stepAnimation);
    } else {
      lastFrameMs = 0;
    }
  }

  function ensureAnimation() {
    if (rafId) return;
    let anyRunning = false;
    for (const entry of cardsById.values()) {
      if (!entry.paused && entry.remainingMs > 0) {
        anyRunning = true;
        break;
      }
    }
    if (anyRunning) {
      lastFrameMs = performance.now();
      rafId = requestAnimationFrame(stepAnimation);
    }
  }

  function removeCardWithExit(id, node) {
    nodesById.delete(id);
    cardsById.delete(id);
    hoveredIds.delete(id);

    if (prefersReducedMotion() || !node.el.isConnected) {
      node.el.remove();
      if (nodesById.size === 0 && exitingById.size === 0) {
        lastReportedHeight = 0;
        hud.reportHeight(0);
      } else {
        lastReportedHeight = -1;
        requestAnimationFrame(reportMeasuredHeight);
      }
      return;
    }

    let finished = false;
    const onEnd = (event) => {
      if (event.target !== node.el) return;
      if (event.propertyName !== 'opacity' && event.propertyName !== 'transform') return;
      finish();
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timerId);
      node.el.removeEventListener('transitionend', onEnd);
      exitingById.delete(id);
      node.el.remove();
      if (nodesById.size === 0 && exitingById.size === 0) {
        lastReportedHeight = 0;
        hud.reportHeight(0);
      } else {
        lastReportedHeight = -1;
        requestAnimationFrame(reportMeasuredHeight);
      }
    };
    const timerId = setTimeout(finish, EXIT_FALLBACK_MS);
    exitingById.set(id, {
      node,
      cancel: () => {
        if (finished) return;
        finished = true;
        clearTimeout(timerId);
        node.el.removeEventListener('transitionend', onEnd);
        exitingById.delete(id);
        node.el.classList.remove('exiting');
      },
    });
    node.el.classList.remove('entering');
    void node.el.offsetWidth;
    node.el.addEventListener('transitionend', onEnd);
    node.el.classList.add('exiting');
  }

  function renderState(state) {
    applyTheme(state);
    if (state.icons) icons = state.icons;
    const incoming = Array.isArray(state.cards) ? state.cards : [];
    const nextIds = new Set(incoming.map((c) => c.id));

    for (const [id, node] of [...nodesById.entries()]) {
      if (!nextIds.has(id)) {
        removeCardWithExit(id, node);
      }
    }

    for (let i = 0; i < incoming.length; i += 1) {
      const card = incoming[i];
      let node = nodesById.get(card.id);
      if (!node) {
        const exiting = exitingById.get(card.id);
        if (exiting) {
          exiting.cancel();
          node = exiting.node;
        } else {
          node = createCardNode(card);
        }
        nodesById.set(card.id, node);
      }
      cardsById.set(card.id, {
        durationMs: card.durationMs,
        remainingMs: card.remainingMs,
        paused: card.paused,
      });
      const ratio = card.durationMs > 0 ? Math.max(0, Math.min(1, card.remainingMs / card.durationMs)) : 0;
      node.fill.style.transform = 'scaleX(' + ratio + ')';

      const currentChild = stackEl.children[i];
      if (currentChild !== node.el) {
        stackEl.insertBefore(node.el, currentChild || null);
      }
    }

    if (incoming.length === 0) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
        lastFrameMs = 0;
      }
      if (exitingById.size === 0) {
        lastReportedHeight = 0;
        hud.reportHeight(0);
      }
      return;
    }

    ensureAnimation();
    lastReportedHeight = -1;
    requestAnimationFrame(reportMeasuredHeight);
  }

  function clearAllHover() {
    if (hoveredIds.size === 0) return;
    for (const id of [...hoveredIds]) {
      hoveredIds.delete(id);
      const entry = cardsById.get(id);
      if (entry) entry.paused = false;
      hud.setHovered(id, false);
    }
    ensureAnimation();
  }

  document.documentElement.addEventListener('pointerleave', clearAllHover);
  window.addEventListener('blur', clearAllHover);

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(reportMeasuredHeight).observe(stackEl);
  }

  hud.onState(renderState);
  hud.notifyReady();
})();
`

  return [
    '<!doctype html>',
    `<html lang="${htmlLang}" data-theme="light">`,
    '<head>',
    '<meta charset="utf-8" />',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${safeNonce}'; script-src 'nonce-${safeNonce}';" />`,
    `<title>${windowTitle}</title>`,
    `<style nonce="${safeNonce}">${css}</style>`,
    '</head>',
    '<body>',
    '<div class="hud-stage"><div class="hud-stack" id="hud-stack"></div></div>',
    `<script nonce="${safeNonce}">${script}</script>`,
    '</body>',
    '</html>',
  ].join('')
}
