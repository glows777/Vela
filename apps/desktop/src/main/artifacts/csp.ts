/**
 * Single-path strict CSP builder, uniform response headers, and minimal
 * postMessage bridge script injected only into `vela-artifact://` HTML documents.
 */

import {
  ARTIFACT_BRIDGE_SOURCE,
  ARTIFACT_SCHEME,
  type ArtifactNetworkPolicy,
  isValidArtifactToken,
  type McpUiCsp,
} from '../../shared/artifacts.ts'

const BRIDGE_MARKER_ATTR = 'data-vela-artifact-bridge="1"'
const BRIDGE_TAG_PREFIX = `<script ${BRIDGE_MARKER_ATTR}>`
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp'])
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII controls in CSP tokens
const CSP_FORBIDDEN_RE = /[\x00-\x1f\x7f\s;,'"*\\]/
const IPV4_LOOPBACK_RE = /^127(?:\.\d{1,3}){3}$/

/** Single source of truth for loopback hostname classification across MCP App CSP validation and header assembly. */
export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '')
  const unbracketed =
    lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
  return (
    unbracketed === 'localhost' ||
    unbracketed.endsWith('.localhost') ||
    unbracketed === '0.0.0.0' ||
    unbracketed === '::1' ||
    unbracketed === '::' ||
    unbracketed === '0:0:0:0:0:0:0:1' ||
    unbracketed === '0:0:0:0:0:0:0:0' ||
    unbracketed.startsWith('::ffff:7f') ||
    unbracketed.startsWith('::ffff:127.') ||
    unbracketed === '::ffff:0:0' ||
    unbracketed === '::ffff:0.0.0.0' ||
    IPV4_LOOPBACK_RE.test(unbracketed)
  )
}

function assertSafeCspOriginList(
  entries: readonly string[] | undefined,
  directive: string,
): string[] {
  if (!entries || entries.length === 0) return []
  const out: string[] = []
  for (const raw of entries) {
    if (
      typeof raw !== 'string' ||
      raw.length === 0 ||
      CSP_FORBIDDEN_RE.test(raw)
    ) {
      throw new TypeError(`Invalid CSP origin in ${directive}: ${String(raw)}`)
    }
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      throw new TypeError(`Invalid CSP origin in ${directive}: ${raw}`)
    }
    const isHttps = parsed.protocol === 'https:'
    const isExplicitLoopbackHttp =
      parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)
    if (
      (!isHttps && !isExplicitLoopbackHttp) ||
      parsed.origin !== raw ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      throw new TypeError(`Disallowed CSP origin in ${directive}: ${raw}`)
    }
    if (!out.includes(parsed.origin)) out.push(parsed.origin)
  }
  return out
}

function buildMcpAppCsp(csp: McpUiCsp): string {
  const connectDomains = assertSafeCspOriginList(
    csp.connectDomains,
    'connectDomains',
  )
  const resourceDomains = assertSafeCspOriginList(
    csp.resourceDomains,
    'resourceDomains',
  )
  const frameDomains = assertSafeCspOriginList(csp.frameDomains, 'frameDomains')
  const baseUriDomains = assertSafeCspOriginList(
    csp.baseUriDomains,
    'baseUriDomains',
  )
  const withResources = (base: string) =>
    resourceDomains.length > 0 ? `${base} ${resourceDomains.join(' ')}` : base
  return [
    "default-src 'none'",
    // Never weaken script-src beyond the artifact sandbox even when resourceDomains are declared.
    "script-src 'self' 'unsafe-inline' blob:",
    withResources("style-src 'self' 'unsafe-inline'"),
    withResources("img-src 'self' data: blob:"),
    withResources("font-src 'self' data:"),
    withResources("media-src 'self' data: blob:"),
    connectDomains.length > 0
      ? `connect-src ${connectDomains.join(' ')}`
      : "connect-src 'none'",
    frameDomains.length > 0
      ? `frame-src ${frameDomains.join(' ')}`
      : "frame-src 'none'",
    "form-action 'none'",
    baseUriDomains.length > 0
      ? `base-uri ${baseUriDomains.join(' ')}`
      : "base-uri 'none'",
    "object-src 'none'",
  ].join('; ')
}

/** Validates that `origin` is strictly `vela-artifact://<32-hex-token>` with no port or credentials. */
export function assertSafeArtifactFrameOrigin(origin: string): string {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new TypeError(`Invalid artifact frame origin: ${origin}`)
  }
  const token = parsed.hostname.toLowerCase()
  if (
    parsed.protocol !== `${ARTIFACT_SCHEME}:` ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    !isValidArtifactToken(token) ||
    `${ARTIFACT_SCHEME}://${token}` !== origin
  ) {
    throw new TypeError(`Disallowed artifact frame origin: ${origin}`)
  }
  return `${ARTIFACT_SCHEME}://${token}`
}

/**
 * Builds the strict Content-Security-Policy header applied uniformly to every
 * `vela-artifact://` response regardless of payload size or status code.
 */
export function buildArtifactCsp(policy: ArtifactNetworkPolicy): string {
  if (policy.mcpAppCsp) {
    return buildMcpAppCsp(policy.mcpAppCsp)
  }
  const imgSrc = policy.allowNetwork
    ? "img-src 'self' https: data: blob:"
    : "img-src 'self' data: blob:"
  const connectSrc = policy.allowNetwork
    ? 'connect-src https: http://127.0.0.1:*'
    : "connect-src 'none'"
  const frameSrc = policy.allowedFrameOrigin
    ? `frame-src ${assertSafeArtifactFrameOrigin(policy.allowedFrameOrigin)}`
    : null
  return [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' blob:",
    "style-src 'self' 'unsafe-inline'",
    imgSrc,
    "font-src 'self' data:",
    connectSrc,
    ...(frameSrc ? [frameSrc] : []),
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ')
}

const SVG_ARTIFACT_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  'sandbox',
].join('; ')

function isSvgContentType(contentType: string): boolean {
  return contentType.split(';')[0]?.trim().toLowerCase() === 'image/svg+xml'
}

/** Builds uniform security headers for every `vela-artifact://` response (including errors). */
export function buildArtifactHeaders(options: {
  contentType: string
  policy: ArtifactNetworkPolicy
  contentLength?: number
  extra?: Record<string, string>
}): Headers {
  const headers = new Headers()
  headers.set('Content-Type', options.contentType)
  headers.set(
    'Content-Security-Policy',
    isSvgContentType(options.contentType)
      ? SVG_ARTIFACT_CSP
      : buildArtifactCsp(options.policy),
  )
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('Cache-Control', 'no-store')
  if (options.contentLength !== undefined) {
    headers.set('Content-Length', String(options.contentLength))
  }
  if (options.extra) {
    for (const [key, value] of Object.entries(options.extra)) {
      headers.set(key, value)
    }
  }
  return headers
}

function escapeInlineJson(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function normalizeParentOrigin(parentOrigin?: string): string {
  if (!parentOrigin) return '*'
  let parsed: URL
  try {
    parsed = new URL(parentOrigin)
  } catch {
    throw new TypeError(`Invalid artifact parent origin: ${parentOrigin}`)
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.origin !== parentOrigin
  ) {
    throw new TypeError(
      `Artifact parent origin must be an http(s) origin: ${parentOrigin}`,
    )
  }
  return parsed.origin
}

/**
 * Generates the tiny self-contained bridge script injected into HTML artifacts.
 * Forwards runtime errors, applies host `--vela-*` theme tokens, and supports
 * Pick/Comment element selection strictly via `window.parent.postMessage`.
 */
export function buildArtifactBridgeScript(options: {
  token: string
  parentOrigin?: string
}): string {
  const tokenJson = escapeInlineJson(options.token)
  const sourceJson = escapeInlineJson(ARTIFACT_BRIDGE_SOURCE)
  const targetOrigin = normalizeParentOrigin(options.parentOrigin)
  const originJson = escapeInlineJson(targetOrigin)

  return `(function(){
if(window.__velaArtifactBridgeInstalled)return;
window.__velaArtifactBridgeInstalled=true;
var TOKEN=${tokenJson};
var SOURCE=${sourceJson};
var TARGET_ORIGIN=${originJson};
var pickEnabled=false;
var overlay=null;
var pickedEl=null;
function post(payload){
  try{
    if(window.parent&&window.parent!==window){
      window.parent.postMessage(Object.assign({source:SOURCE,token:TOKEN},payload),TARGET_ORIGIN);
    }
  }catch(_e){}
}
window.addEventListener('error',function(ev){
  var err=ev&&ev.error;
  post({
    type:'error',
    message:String((err&&err.message)||(ev&&ev.message)||'Script error'),
    filename:ev&&typeof ev.filename==='string'?ev.filename:undefined,
    lineno:ev&&typeof ev.lineno==='number'?ev.lineno:undefined,
    colno:ev&&typeof ev.colno==='number'?ev.colno:undefined,
    stack:err&&typeof err.stack==='string'?err.stack.slice(0,2000):undefined
  });
});
window.addEventListener('unhandledrejection',function(ev){
  var reason=ev?ev.reason:undefined;
  var msg=reason&&typeof reason==='object'&&'message' in reason?String(reason.message):String(reason||'Unhandled rejection');
  var stack=reason&&typeof reason==='object'&&typeof reason.stack==='string'?reason.stack.slice(0,2000):undefined;
  post({type:'error',message:msg,stack:stack});
});
function selectorFor(el){
  var parts=[];
  var cur=el;
  while(cur&&cur.nodeType===1&&parts.length<4){
    var tag=cur.tagName.toLowerCase();
    if(cur.id){
      parts.unshift(tag+'#'+cur.id);
      break;
    }
    var cls=typeof cur.className==='string'?cur.className.trim().split(/\\s+/).filter(Boolean).slice(0,2):[];
    var seg=cls.length?tag+'.'+cls.join('.'):tag;
    var parent=cur.parentElement;
    if(parent){
      var same=0,idx=0;
      for(var i=0;i<parent.children.length;i++){
        var sib=parent.children[i];
        if(sib.tagName===cur.tagName){
          same++;
          if(sib===cur)idx=same;
        }
      }
      if(same>1)seg+=':nth-of-type('+idx+')';
    }
    parts.unshift(seg);
    cur=parent;
  }
  return parts.join(' > ')||'body';
}
function ensureOverlay(){
  if(overlay||!document.body)return overlay;
  overlay=document.createElement('div');
  overlay.setAttribute('data-vela-pick-overlay','1');
  overlay.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #2563eb;background:rgba(37,99,235,0.08);border-radius:4px;display:none;box-sizing:border-box;';
  document.body.appendChild(overlay);
  return overlay;
}
function hideOverlay(){
  if(overlay)overlay.style.display='none';
}
function updateOverlay(target){
  if(!pickEnabled||!(target instanceof Element))return hideOverlay();
  var box=ensureOverlay();
  if(!box)return;
  var r=target.getBoundingClientRect();
  box.style.left=r.left+'px';
  box.style.top=r.top+'px';
  box.style.width=r.width+'px';
  box.style.height=r.height+'px';
  box.style.display='block';
}
document.addEventListener('mousemove',function(ev){
  if(!pickEnabled)return;
  updateOverlay(ev.target);
},true);
document.addEventListener('click',function(ev){
  if(!pickEnabled||!(ev.target instanceof Element))return;
  ev.preventDefault();
  ev.stopPropagation();
  var el=ev.target;
  pickedEl=el;
  var r=el.getBoundingClientRect();
  var text=String(el.textContent||'').replace(/\\s+/g,' ').trim().slice(0,160);
  post({
    type:'pick',
    selector:selectorFor(el),
    textExcerpt:text,
    rect:{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}
  });
},true);
window.addEventListener('resize',function(){
  if(!pickEnabled||!pickedEl||!pickedEl.isConnected)return;
  var r=pickedEl.getBoundingClientRect();
  post({
    type:'pick-rect',
    rect:{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}
  });
});
window.addEventListener('message',function(ev){
  if(ev.source!==window.parent)return;
  if(TARGET_ORIGIN!=='*'&&ev.origin!==TARGET_ORIGIN)return;
  var data=ev.data;
  if(!data||typeof data!=='object'||data.source!==SOURCE)return;
  if(data.type==='theme'){
    var root=document.documentElement;
    if(data.appearance==='light'||data.appearance==='dark'){
      root.dataset.theme=data.appearance;
      root.style.colorScheme=data.appearance;
    }
    if(data.tokens&&typeof data.tokens==='object'){
      var keys=Object.keys(data.tokens);
      for(var i=0;i<keys.length;i++){
        var k=keys[i];
        if(/^--vela-[a-z0-9-]+$/i.test(k)){
          root.style.setProperty(k,String(data.tokens[k]));
        }
      }
    }
  }else if(data.type==='pick-mode'){
    pickEnabled=data.enabled===true;
    if(document.documentElement){
      document.documentElement.style.cursor=pickEnabled?'crosshair':'';
    }
    if(!pickEnabled){
      pickedEl=null;
      hideOverlay();
    }
  }
});
})();`
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null
  for (let i = start; i < html.length; i++) {
    const ch = html[i]!
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

function scanHtmlForBridgePoint(html: string): {
  alreadyInjected: boolean
  insertAt: number
} {
  let i = 0
  let htmlTagAfter = -1
  let doctypeAfter = -1

  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt < 0) break

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      if (end < 0) break
      i = end + 3
      continue
    }

    if (/^<!doctype\b/i.test(html.slice(lt, lt + 16))) {
      const end = findTagEnd(html, lt + 9)
      if (end < 0) break
      if (doctypeAfter < 0) doctypeAfter = end + 1
      i = end + 1
      continue
    }

    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt + 2)
      if (end < 0) break
      i = end + 1
      continue
    }

    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt + 2)
      if (end < 0) break
      i = end + 1
      continue
    }

    const nameMatch = /^<([a-z][a-z0-9-]*)(?=[\s/>]|$)/i.exec(
      html.slice(lt, lt + 32),
    )
    if (!nameMatch) {
      i = lt + 1
      continue
    }
    const tagName = nameMatch[1]!.toLowerCase()
    const tagEnd = findTagEnd(html, lt + 1 + tagName.length)
    if (tagEnd < 0) break
    const rawTag = html.slice(lt, tagEnd + 1)
    const selfClosing = /\/\s*>$/.test(rawTag)

    if (tagName === 'script' && rawTag.includes(BRIDGE_MARKER_ATTR)) {
      return { alreadyInjected: true, insertAt: -1 }
    }

    if (tagName === 'head' && !selfClosing) {
      const after = tagEnd + 1
      return {
        alreadyInjected: html.startsWith(BRIDGE_TAG_PREFIX, after),
        insertAt: after,
      }
    }

    if (tagName === 'html' && !selfClosing && htmlTagAfter < 0) {
      htmlTagAfter = tagEnd + 1
    }

    if (RAW_TEXT_TAGS.has(tagName) && !selfClosing) {
      const closeRe = new RegExp(`</${tagName}\\b[^>]*>`, 'ig')
      closeRe.lastIndex = tagEnd + 1
      const closeMatch = closeRe.exec(html)
      if (!closeMatch) break
      i = closeMatch.index + closeMatch[0].length
      continue
    }

    i = tagEnd + 1
  }

  const insertAt =
    htmlTagAfter >= 0 ? htmlTagAfter : doctypeAfter >= 0 ? doctypeAfter : 0
  return {
    alreadyInjected: html.startsWith(BRIDGE_TAG_PREFIX, insertAt),
    insertAt,
  }
}

/**
 * Injects the artifact bridge `<script>` into an HTML document as early as
 * possible (right after the first real `<head>`, or `<html>`/`<!doctype>`,
 * else prepended), skipping HTML comments and raw-text elements so the bridge
 * never lands inside commented-out or literal markup.
 */
export function injectArtifactBridge(
  html: string,
  options: { token: string; parentOrigin?: string },
): string {
  const { alreadyInjected, insertAt } = scanHtmlForBridgePoint(html)
  if (alreadyInjected) return html
  const tag = `${BRIDGE_TAG_PREFIX}${buildArtifactBridgeScript(options)}</script>`
  return `${html.slice(0, insertAt)}${tag}${html.slice(insertAt)}`
}
