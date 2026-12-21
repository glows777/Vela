/**
 * Shared ~250-line Hooks + VNode JS runtime executed identically inside
 * Desktop QuickJS-NG WASM and iOS 26 Apple JavaScriptCore sandboxes.
 *
 * Key guarantees:
 * - Hot-swap preserves `dirty` `useState` slots across streaming code updates (zero snap-back).
 * - Generates deterministic structural path keys (`Stack[0]/Card[1]/Slider[0]`) for in-place DOM patching.
 * - Enforces user-gesture gate (`inUserEvent === true`) on `sendToAgent` and `copyText`.
 * - Enforces node count (400) and nesting depth (16) limits and strips arbitrary CSS/HTML props.
 * - Keeps the host control bridge off `globalThis` so guest code cannot forge user events.
 */

import { VELA_UI_ALL_TYPES, VELA_UI_LIMITS } from './types.ts'

const ALLOWED_TYPES_JSON = JSON.stringify(VELA_UI_ALL_TYPES)
const MAX_NODES = VELA_UI_LIMITS.maxNodes
const MAX_DEPTH = VELA_UI_LIMITS.maxDepth
const MAX_TIMERS = VELA_UI_LIMITS.maxTimers
const MIN_TIMER_DELAY_MS = VELA_UI_LIMITS.minTimerDelayMs
const MAX_ACTION_TEXT_BYTES = VELA_UI_LIMITS.maxActionTextBytes

/**
 * Factory expression evaluating to `function(__hostScheduleTimer, __hostClearTimer) -> hostBridge`.
 * Evaluated once per isolated VM context before any untrusted guest code runs.
 */
export const VELA_UI_RUNTIME_SOURCE = `(function(__hostScheduleTimer, __hostClearTimer) {
  "use strict";

  const ALLOWED_TYPES = new Set(${ALLOWED_TYPES_JSON});
  const FORBIDDEN_PROPS = new Set([
    "style",
    "className",
    "class",
    "dangerouslySetInnerHTML",
    "innerHTML",
    "outerHTML",
    "srcDoc",
    "srcdoc",
    "href"
  ]);
  const FRAG = Symbol("vela.frag");
  const MAX_NODES = ${MAX_NODES};
  const MAX_DEPTH = ${MAX_DEPTH};
  const MAX_TIMERS = ${MAX_TIMERS};
  const MIN_TIMER_DELAY_MS = ${MIN_TIMER_DELAY_MS};
  const MAX_ACTION_TEXT_BYTES = ${MAX_ACTION_TEXT_BYTES};
  const MAX_EFFECT_PASSES = 4;

  // Lock down dynamic code execution inside the guest VM (defense in depth).
  const blockedFn = function() {
    throw new Error("SecurityError: Dynamic function construction is disabled");
  };
  Object.defineProperty(globalThis, "eval", {
    value: undefined,
    writable: false,
    configurable: false
  });
  Object.defineProperty(globalThis, "Function", {
    value: blockedFn,
    writable: false,
    configurable: false
  });
  for (const sample of [
    function() {},
    async function() {},
    function*() {},
    async function*() {}
  ]) {
    const proto = Object.getPrototypeOf(sample);
    if (proto && Object.getOwnPropertyDescriptor(proto, "constructor")?.configurable !== false) {
      Object.defineProperty(proto, "constructor", {
        value: blockedFn,
        writable: false,
        configurable: false
      });
    }
  }

  // Lightweight Intl.NumberFormat fallback when running in QuickJS without ICU.
  if (typeof globalThis.Intl === "undefined") {
    globalThis.Intl = Object.freeze({
      NumberFormat: function(_locale, opts) {
        const o = opts || {};
        return {
          format(val) {
            const num = Number(val);
            if (!Number.isFinite(num)) return String(val);
            const digits = typeof o.maximumFractionDigits === "number" ? o.maximumFractionDigits : (o.style === "currency" ? 2 : 0);
            const fixed = num.toFixed(Math.max(0, Math.min(8, digits)));
            const parts = fixed.split(".");
            parts[0] = parts[0].replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",");
            const body = parts.join(".");
            if (o.style === "currency") {
              const sym = o.currency === "EUR" ? "\\u20ac" : o.currency === "GBP" ? "\\u00a3" : o.currency === "JPY" || o.currency === "CNY" ? "\\u00a5" : "$";
              return sym + body;
            }
            if (o.style === "percent") return Math.round(num * 100) + "%";
            return body;
          }
        };
      }
    });
  }

  const hookStates = [];
  let hookCursor = 0;
  let codeVersion = 0;
  let currentRenderFn = null;
  let inUserEvent = false;
  let stateChanged = false;
  let handlerSeq = 0;
  const handlers = new Map();
  let pendingActions = [];
  let pendingEffects = [];
  let timerSeq = 0;
  const timers = new Map();

  function depsEqual(prev, next) {
    if (!prev || !next || prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return false;
    }
    return true;
  }

  function utf8ByteLength(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }

  function useState(initialValue) {
    const idx = hookCursor++;
    let slot = hookStates[idx];
    if (!slot || slot.kind !== "state") {
      const resolved = typeof initialValue === "function" ? initialValue() : initialValue;
      slot = { kind: "state", value: resolved, dirty: false };
      hookStates[idx] = slot;
    } else if (!slot.dirty) {
      // Unmodified state smoothly follows streaming initial defaults until the user interacts.
      slot.value = typeof initialValue === "function" ? initialValue() : initialValue;
    }
    const setState = (next) => {
      const nextVal = typeof next === "function" ? next(slot.value) : next;
      slot.dirty = true;
      if (!Object.is(slot.value, nextVal)) {
        slot.value = nextVal;
        stateChanged = true;
      }
    };
    return [slot.value, setState];
  }

  function useRef(initialValue) {
    const idx = hookCursor++;
    let slot = hookStates[idx];
    if (!slot || slot.kind !== "ref") {
      slot = { kind: "ref", ref: { current: initialValue } };
      hookStates[idx] = slot;
    }
    return slot.ref;
  }

  function useMemo(factory, deps) {
    const idx = hookCursor++;
    const slot = hookStates[idx];
    if (
      slot &&
      slot.kind === "memo" &&
      slot.codeVersion === codeVersion &&
      deps !== undefined &&
      depsEqual(slot.deps, deps)
    ) {
      return slot.value;
    }
    const value = factory();
    hookStates[idx] = { kind: "memo", value, deps: deps ? deps.slice() : null, codeVersion };
    return value;
  }

  function useEffect(effectFn, deps) {
    const idx = hookCursor++;
    const prev = hookStates[idx];
    const shouldRun =
      !prev ||
      prev.kind !== "effect" ||
      deps === undefined ||
      !depsEqual(prev.deps, deps);
    if (!prev || prev.kind !== "effect") {
      hookStates[idx] = { kind: "effect", deps: deps ? deps.slice() : null, cleanup: null };
    } else {
      prev.deps = deps ? deps.slice() : null;
    }
    if (shouldRun) {
      pendingEffects.push({ idx, effectFn });
    }
  }

  function assertActionAllowed(actionName, text) {
    if (!inUserEvent) {
      throw new Error("SecurityError: " + actionName + " requires explicit user interaction");
    }
    if (typeof text !== "string") {
      throw new Error("TypeError: " + actionName + " expects a string");
    }
    if (utf8ByteLength(text) > MAX_ACTION_TEXT_BYTES) {
      throw new Error("RangeError: " + actionName + " exceeds " + MAX_ACTION_TEXT_BYTES + " bytes");
    }
  }

  function sendToAgent(text) {
    assertActionAllowed("sendToAgent", text);
    pendingActions.push({ type: "sendToAgent", text });
  }

  function copyText(text) {
    assertActionAllowed("copyText", text);
    pendingActions.push({ type: "copyText", text });
  }

  function scheduleTimer(fn, delay, repeat) {
    if (typeof fn !== "function") {
      throw new Error("TypeError: timer callback must be a function");
    }
    if (timers.size >= MAX_TIMERS) {
      throw new Error("RangeError: Maximum of " + MAX_TIMERS + " active timers exceeded");
    }
    const id = ++timerSeq;
    const clampedDelay = Math.max(MIN_TIMER_DELAY_MS, Math.floor(Number(delay) || MIN_TIMER_DELAY_MS));
    timers.set(id, { fn, repeat });
    __hostScheduleTimer(id, clampedDelay, repeat);
    return id;
  }

  function clearTimer(id) {
    const numId = Number(id);
    if (timers.delete(numId)) {
      __hostClearTimer(numId);
    }
  }

  function __h(type, props, ...children) {
    return { __vnode: true, type, props: props || null, children };
  }

  function sanitizeValue(val, depth) {
    if (depth > 8) return null;
    if (val === null || val === undefined) return null;
    const t = typeof val;
    if (t === "string" || t === "boolean") return val;
    if (t === "number") return Number.isFinite(val) ? val : null;
    if (t === "function") {
      const id = "h_" + (handlerSeq++);
      handlers.set(id, val);
      return { __velaHandler: id };
    }
    if (Array.isArray(val)) {
      const out = [];
      for (let i = 0; i < val.length; i++) {
        out.push(sanitizeValue(val[i], depth + 1));
      }
      return out;
    }
    if (t === "object") {
      const out = {};
      const keys = Object.keys(val);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        const v = val[k];
        if (v !== undefined) out[k] = sanitizeValue(v, depth + 1);
      }
      return out;
    }
    return null;
  }

  function serializeTree(rootVnode) {
    let nodeCount = 0;
    let maxDepth = 0;

    function flattenInto(items, out, parentKey, depth, typeCounts) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item === null || item === undefined || typeof item === "boolean") continue;
        if (Array.isArray(item)) {
          flattenInto(item, out, parentKey, depth, typeCounts);
          continue;
        }
        if (typeof item === "string" || typeof item === "number") {
          out.push(String(item));
          continue;
        }
        if (!item.__vnode) continue;

        if (item.type === FRAG) {
          flattenInto(item.children, out, parentKey, depth, typeCounts);
          continue;
        }
        if (typeof item.type === "function") {
          if (depth > MAX_DEPTH) {
            throw new Error("__VELA_DEPTH_LIMIT__: UI tree exceeded maximum nesting depth of " + MAX_DEPTH);
          }
          const sub = item.type(Object.assign({}, item.props || {}, { children: item.children }));
          flattenInto([sub], out, parentKey, depth + 1, typeCounts);
          continue;
        }
        if (typeof item.type !== "string" || !ALLOWED_TYPES.has(item.type)) {
          throw new Error("SecurityError: Unsupported UI component <" + String(item.type) + ">");
        }
        if (depth > MAX_DEPTH) {
          throw new Error("__VELA_DEPTH_LIMIT__: UI tree exceeded maximum nesting depth of " + MAX_DEPTH);
        }
        nodeCount++;
        if (nodeCount > MAX_NODES) {
          throw new Error("__VELA_NODE_LIMIT__: UI tree exceeded maximum of " + MAX_NODES + " nodes");
        }
        if (depth > maxDepth) maxDepth = depth;

        const rawProps = item.props || {};
        let segment;
        if (rawProps.key !== undefined && rawProps.key !== null) {
          segment = item.type + "[k:" + String(rawProps.key) + "]";
        } else {
          const count = typeCounts[item.type] || 0;
          typeCounts[item.type] = count + 1;
          segment = item.type + "[" + count + "]";
        }
        const nodeKey = parentKey ? parentKey + "/" + segment : segment;

        const cleanProps = {};
        const propKeys = Object.keys(rawProps);
        for (let p = 0; p < propKeys.length; p++) {
          const k = propKeys[p];
          if (k === "key" || k === "children" || FORBIDDEN_PROPS.has(k)) continue;
          const v = rawProps[k];
          if (v === undefined) continue;
          if (/^on[A-Z]/.test(k) && typeof v !== "function") continue;
          cleanProps[k] = sanitizeValue(v, 0);
        }

        const childList = [];
        const childCounts = Object.create(null);
        flattenInto(item.children, childList, nodeKey, depth + 1, childCounts);
        out.push({ key: nodeKey, type: item.type, props: cleanProps, children: childList });
      }
    }

    const roots = [];
    const rootCounts = Object.create(null);
    flattenInto([rootVnode], roots, "", 1, rootCounts);
    let root = null;
    if (roots.length === 1 && typeof roots[0] === "object") {
      root = roots[0];
    } else if (roots.length > 0) {
      nodeCount++;
      if (nodeCount > MAX_NODES) {
        throw new Error("__VELA_NODE_LIMIT__: UI tree exceeded maximum of " + MAX_NODES + " nodes");
      }
      root = { key: "Stack[root]", type: "Stack", props: { gap: "md" }, children: roots };
      maxDepth = Math.max(maxDepth + 1, 1);
    }
    return { version: 1, root, nodeCount, maxDepth };
  }

  function flushEffects() {
    const queue = pendingEffects;
    pendingEffects = [];
    const savedGesture = inUserEvent;
    inUserEvent = false;
    try {
      for (let i = 0; i < queue.length; i++) {
        const entry = queue[i];
        const slot = hookStates[entry.idx];
        if (slot && typeof slot.cleanup === "function") {
          slot.cleanup();
          slot.cleanup = null;
        }
        const cleanup = entry.effectFn();
        if (slot) {
          slot.cleanup = typeof cleanup === "function" ? cleanup : null;
        }
      }
    } finally {
      inUserEvent = savedGesture;
    }
  }

  function renderTree() {
    if (typeof currentRenderFn !== "function") {
      throw new Error("Component did not export a render function");
    }
    let tree = null;
    for (let pass = 0; pass < MAX_EFFECT_PASSES; pass++) {
      stateChanged = false;
      hookCursor = 0;
      handlers.clear();
      handlerSeq = 0;
      pendingEffects = [];
      const savedGesture = inUserEvent;
      inUserEvent = false;
      let vnode;
      try {
        vnode = currentRenderFn({});
      } finally {
        inUserEvent = savedGesture;
      }
      tree = serializeTree(vnode);
      flushEffects();
      if (!stateChanged) break;
    }
    return tree;
  }

  // Expose frozen allowlisted globals to guest code.
  function expose(name, value) {
    Object.defineProperty(globalThis, name, {
      value,
      writable: false,
      configurable: false,
      enumerable: true
    });
  }

  expose("__h", __h);
  expose("__Frag", FRAG);
  expose("useState", useState);
  expose("useRef", useRef);
  expose("useMemo", useMemo);
  expose("useEffect", useEffect);
  expose("sendToAgent", sendToAgent);
  expose("copyText", copyText);
  expose("setTimeout", (fn, delay) => scheduleTimer(fn, delay, false));
  expose("clearTimeout", clearTimer);
  expose("setInterval", (fn, delay) => scheduleTimer(fn, delay, true));
  expose("clearInterval", clearTimer);
  for (const name of ALLOWED_TYPES) {
    expose(name, name);
  }

  return {
    setRenderFn(fn) {
      if (typeof fn !== "function") {
        throw new Error("Intelligent UI block must evaluate to a component function");
      }
      const prevRenderFn = currentRenderFn;
      const prevCodeVersion = codeVersion;
      const prevHandlers = new Map(handlers);
      currentRenderFn = fn;
      codeVersion++;
      try {
        return JSON.stringify({ tree: renderTree() });
      } catch (err) {
        currentRenderFn = prevRenderFn;
        codeVersion = prevCodeVersion;
        handlers.clear();
        for (const [k, v] of prevHandlers) handlers.set(k, v);
        throw err;
      }
    },
    dispatch(handlerId, argsJson) {
      const fn = handlers.get(handlerId);
      if (typeof fn !== "function") {
        throw new Error("Handler not found: " + String(handlerId));
      }
      const args = argsJson ? JSON.parse(argsJson) : [];
      pendingActions = [];
      stateChanged = false;
      inUserEvent = true;
      try {
        fn.apply(null, Array.isArray(args) ? args : []);
      } finally {
        inUserEvent = false;
      }
      const actions = pendingActions;
      pendingActions = [];
      const tree = renderTree();
      return JSON.stringify({ tree, actions });
    },
    runTimer(timerId) {
      const entry = timers.get(timerId);
      if (!entry) return JSON.stringify({ changed: false, tree: null });
      if (!entry.repeat) timers.delete(timerId);
      stateChanged = false;
      inUserEvent = false;
      entry.fn();
      if (!stateChanged) return JSON.stringify({ changed: false, tree: null });
      return JSON.stringify({ changed: true, tree: renderTree() });
    },
    dispose() {
      for (const id of Array.from(timers.keys())) {
        clearTimer(id);
      }
      for (let i = 0; i < hookStates.length; i++) {
        const slot = hookStates[i];
        if (slot && slot.kind === "effect" && typeof slot.cleanup === "function") {
          try { slot.cleanup(); } catch {}
          slot.cleanup = null;
        }
      }
      handlers.clear();
      hookStates.length = 0;
      currentRenderFn = null;
    }
  };
})
`
