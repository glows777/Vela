/**
 * Single-path strict CSP builder, uniform response headers, and minimal
 * postMessage bridge script injected only into `vela-artifact://` HTML documents.
 */

import {
  ARTIFACT_BRIDGE_SOURCE,
  type ArtifactNetworkPolicy,
} from '../../shared/artifacts.ts'

const BRIDGE_MARKER_ATTR = 'data-vela-artifact-bridge="1"'

/**
 * Builds the strict Content-Security-Policy header applied uniformly to every
 * `vela-artifact://` response regardless of payload size or status code.
 */
export function buildArtifactCsp(policy: ArtifactNetworkPolicy): string {
  const imgSrc = policy.allowNetwork
    ? "img-src 'self' https: data: blob:"
    : "img-src 'self' data: blob:"
  const connectSrc = policy.allowNetwork
    ? 'connect-src https: http://127.0.0.1:*'
    : "connect-src 'none'"
  return [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' blob:",
    "style-src 'self' 'unsafe-inline'",
    imgSrc,
    "font-src 'self' data:",
    connectSrc,
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ')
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
  headers.set('Content-Security-Policy', buildArtifactCsp(options.policy))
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
  var r=el.getBoundingClientRect();
  var text=String(el.textContent||'').replace(/\\s+/g,' ').trim().slice(0,160);
  post({
    type:'pick',
    selector:selectorFor(el),
    textExcerpt:text,
    rect:{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}
  });
},true);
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
    if(!pickEnabled)hideOverlay();
  }
});
})();`
}

/**
 * Injects the artifact bridge `<script>` into an HTML document as early as
 * possible (right after `<head>`, or `<html>`/`<!doctype>`, else prepended)
 * so runtime errors from subsequent artifact scripts are captured.
 */
export function injectArtifactBridge(
  html: string,
  options: { token: string; parentOrigin?: string },
): string {
  if (html.includes(BRIDGE_MARKER_ATTR)) return html
  const tag = `<script ${BRIDGE_MARKER_ATTR}>${buildArtifactBridgeScript(options)}</script>`
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(html)
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length
    return `${html.slice(0, at)}${tag}${html.slice(at)}`
  }
  const htmlMatch = /<html(?:\s[^>]*)?>/i.exec(html)
  if (htmlMatch) {
    const at = htmlMatch.index + htmlMatch[0].length
    return `${html.slice(0, at)}${tag}${html.slice(at)}`
  }
  const doctypeMatch = /<!doctype\b[^>]*>/i.exec(html)
  if (doctypeMatch) {
    const at = doctypeMatch.index + doctypeMatch[0].length
    return `${html.slice(0, at)}${tag}${html.slice(at)}`
  }
  return `${tag}${html}`
}
