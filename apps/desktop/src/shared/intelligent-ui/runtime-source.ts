/**
 * Shared Hooks + VNode JS runtime executed identically inside Desktop
 * QuickJS-NG WASM and iOS 26 Apple JavaScriptCore sandboxes.
 *
 * Key guarantees:
 * - Captures primordials and serializes via a prototype-independent JSON encoder
 *   so guest tampering with `Set.prototype`, `Object.prototype.toJSON`, or `JSON`
 *   cannot bypass allowlists or forge host actions.
 * - Hot-swap preserves `dirty` `useState` slots across streaming code updates (zero snap-back)
 *   and atomically rolls back `hookStates` + `currentRenderFn` + `handlers` on failed renders.
 * - Commits `useEffect` deps only inside `flushEffects()` after a successful render.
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

  // Capture primordials before any untrusted guest code runs.
  const _ObjectCreate = Object.create;
  const _ObjectKeys = Object.keys;
  const _ObjectAssign = Object.assign;
  const _ObjectDefineProperty = Object.defineProperty;
  const _ObjectGetPrototypeOf = Object.getPrototypeOf;
  const _ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const _ObjectFreeze = Object.freeze;
  const _ObjectIs = Object.is;
  const _ArrayIsArray = Array.isArray;
  const _ArrayPush = Array.prototype.push;
  const _ArraySlice = Array.prototype.slice;
  const _JSONParse = JSON.parse;
  const _SetHas = Set.prototype.has;
  const _MapGet = Map.prototype.get;
  const _MapSet = Map.prototype.set;
  const _MapDelete = Map.prototype.delete;
  const _MapClear = Map.prototype.clear;
  const _MapEntries = Map.prototype.entries;
  const _MapKeys = Map.prototype.keys;
  const _MapSizeGet = _ObjectGetOwnPropertyDescriptor(Map.prototype, "size").get;
  const _RegExpTest = RegExp.prototype.test;
  const _FnApply = Function.prototype.apply;
  const _String = String;
  const _StringCharCodeAt = String.prototype.charCodeAt;
  const _StringFromCharCode = String.fromCharCode;
  const _StringIndexOf = String.prototype.indexOf;
  const _NumberIsFinite = Number.isFinite;
  const _NumberToString = Number.prototype.toString;
  const _MathMax = Math.max;
  const _MathFloor = Math.floor;
  const _Error = Error;
  const _ReferenceErrorProto = ReferenceError.prototype;
  const _TypeErrorProto = TypeError.prototype;
  const _EVENT_PROP_RE = /^on[A-Z]/;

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
    "href",
    "__proto__",
    "constructor",
    "prototype"
  ]);
  const FRAG = Symbol("vela.frag");
  const EMPTY_ARR = _ObjectFreeze([]);
  const MAX_NODES = ${MAX_NODES};
  const MAX_DEPTH = ${MAX_DEPTH};
  const MAX_TIMERS = ${MAX_TIMERS};
  const MIN_TIMER_DELAY_MS = ${MIN_TIMER_DELAY_MS};
  const MAX_ACTION_TEXT_BYTES = ${MAX_ACTION_TEXT_BYTES};
  const MAX_EFFECT_PASSES = 4;

  // Prototype-independent JSON serializer immune to Object/Array/String.prototype.toJSON tampering.
  function escapeJsonString(str) {
    let out = '"';
    for (let i = 0; i < str.length; i++) {
      const code = _StringCharCodeAt.call(str, i);
      if (code === 0x22) out += '\\\\"';
      else if (code === 0x5c) out += '\\\\\\\\';
      else if (code === 0x08) out += '\\\\b';
      else if (code === 0x0c) out += '\\\\f';
      else if (code === 0x0a) out += '\\\\n';
      else if (code === 0x0d) out += '\\\\r';
      else if (code === 0x09) out += '\\\\t';
      else if (code < 0x20) {
        const hex = _NumberToString.call(code, 16);
        out += "\\\\u" + (hex.length === 1 ? "000" : "00") + hex;
      } else {
        out += _StringFromCharCode(code);
      }
    }
    return out + '"';
  }

  function safeStringify(val, depth, seen, maxDepth, strictAction) {
    if (val === null || val === undefined) return "null";
    const t = typeof val;
    if (t === "boolean") return val ? "true" : "false";
    if (t === "number") return _NumberIsFinite(val) ? "" + val : "null";
    if (t === "string") return escapeJsonString(val);
    if (t !== "object") return "null";
    const d = depth || 0;
    if (maxDepth !== undefined && d > maxDepth) return "null";
    if (seen) {
      for (let i = 0; i < seen.length; i++) {
        if (seen[i] === val) {
          throw new _Error("TypeError: sendToAgent payload contains a circular reference");
        }
      }
      _ArrayPush.call(seen, val);
    }
    try {
      if (_ArrayIsArray(val)) {
        let out = "[";
        for (let i = 0; i < val.length; i++) {
          if (i > 0) out += ",";
          out += safeStringify(val[i], d + 1, seen, maxDepth, strictAction);
        }
        return out + "]";
      }
      const keys = _ObjectKeys(val);
      let out = "{";
      let first = true;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (strictAction && (k === "__proto__" || k === "constructor" || k === "prototype")) continue;
        const v = val[k];
        if (v === undefined || (strictAction && (typeof v === "function" || typeof v === "symbol"))) continue;
        if (!first) out += ",";
        first = false;
        out += escapeJsonString(k) + ":" + safeStringify(v, d + 1, seen, maxDepth, strictAction);
      }
      return out + "}";
    } finally {
      if (seen) seen.length--;
    }
  }

  // Lock down dynamic code execution inside the guest VM (defense in depth).
  const blockedFn = function() {
    throw new _Error("SecurityError: Dynamic function construction is disabled");
  };
  _ObjectDefineProperty(globalThis, "eval", {
    value: blockedFn,
    writable: false,
    configurable: false
  });
  _ObjectDefineProperty(globalThis, "Function", {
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
    const proto = _ObjectGetPrototypeOf(sample);
    if (proto && _ObjectGetOwnPropertyDescriptor(proto, "constructor")?.configurable !== false) {
      _ObjectDefineProperty(proto, "constructor", {
        value: blockedFn,
        writable: false,
        configurable: false
      });
    }
  }

  // Lightweight Intl.NumberFormat fallback when running in QuickJS without ICU.
  if (typeof globalThis.Intl === "undefined") {
    globalThis.Intl = _ObjectFreeze({
      NumberFormat: function(_locale, opts) {
        const o = opts || {};
        return {
          format(val) {
            const num = Number(val);
            if (!_NumberIsFinite(num)) return String(val);
            const digits = typeof o.maximumFractionDigits === "number" ? o.maximumFractionDigits : (o.style === "currency" ? 2 : 0);
            const fixed = num.toFixed(_MathMax(0, Math.min(8, digits)));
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
      if (!_ObjectIs(prev[i], next[i])) return false;
    }
    return true;
  }

  function utf8ByteLength(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = _StringCharCodeAt.call(str, i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }

  function snapshotHookStates() {
    const snap = [];
    for (let i = 0; i < hookStates.length; i++) {
      const slot = hookStates[i];
      if (!slot) {
        _ArrayPush.call(snap, slot);
      } else if (slot.kind === "state") {
        _ArrayPush.call(snap, { kind: "state", value: slot.value, dirty: slot.dirty });
      } else if (slot.kind === "ref") {
        _ArrayPush.call(snap, { kind: "ref", ref: slot.ref });
      } else if (slot.kind === "memo") {
        _ArrayPush.call(snap, {
          kind: "memo",
          value: slot.value,
          deps: slot.deps ? _ArraySlice.call(slot.deps) : null,
          codeVersion: slot.codeVersion
        });
      } else if (slot.kind === "effect") {
        _ArrayPush.call(snap, {
          kind: "effect",
          deps: slot.deps ? _ArraySlice.call(slot.deps) : null,
          cleanup: slot.cleanup
        });
      }
    }
    return snap;
  }

  function restoreHookStates(snap) {
    hookStates.length = 0;
    for (let i = 0; i < snap.length; i++) {
      _ArrayPush.call(hookStates, snap[i]);
    }
  }

  function useState(initialValue) {
    const idx = hookCursor++;
    let slot = hookStates[idx];
    if (!slot || slot.kind !== "state") {
      const resolved = typeof initialValue === "function" ? initialValue() : initialValue;
      slot = { kind: "state", value: resolved, dirty: false };
      hookStates[idx] = slot;
    } else if (!slot.dirty) {
      slot.value = typeof initialValue === "function" ? initialValue() : initialValue;
    }
    const setState = (next) => {
      const current = hookStates[idx] || slot;
      const nextVal = typeof next === "function" ? next(current.value) : next;
      current.dirty = true;
      if (!_ObjectIs(current.value, nextVal)) {
        current.value = nextVal;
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
    hookStates[idx] = {
      kind: "memo",
      value,
      deps: deps ? _ArraySlice.call(deps) : null,
      codeVersion
    };
    return value;
  }

  function useEffect(effectFn, deps) {
    const idx = hookCursor++;
    const prev = hookStates[idx];
    const nextDeps = deps ? _ArraySlice.call(deps) : null;
    const shouldRun =
      !prev ||
      prev.kind !== "effect" ||
      deps === undefined ||
      !depsEqual(prev.deps, nextDeps);
    // Defer committing effect deps until flushEffects() runs after a successful render.
    if (shouldRun) {
      _ArrayPush.call(pendingEffects, { idx, effectFn, nextDeps });
    }
  }

  function assertActionAllowed(actionName, text) {
    if (!inUserEvent) {
      throw new _Error("SecurityError: " + actionName + " requires explicit user interaction");
    }
    if (typeof text !== "string") {
      throw new _Error("TypeError: " + actionName + " expects a string");
    }
    if (utf8ByteLength(text) > MAX_ACTION_TEXT_BYTES) {
      throw new _Error("RangeError: " + actionName + " exceeds " + MAX_ACTION_TEXT_BYTES + " bytes");
    }
  }

  function sendToAgent(input) {
    if (!inUserEvent) {
      throw new _Error("SecurityError: sendToAgent requires explicit user interaction");
    }
    let text;
    if (typeof input === "string") {
      text = input;
    } else if (input !== null && typeof input === "object") {
      text = safeStringify(input, 0, [], 8, true);
    } else {
      throw new _Error("TypeError: sendToAgent expects a string or plain object");
    }
    if (utf8ByteLength(text) > MAX_ACTION_TEXT_BYTES) {
      throw new _Error("RangeError: sendToAgent exceeds " + MAX_ACTION_TEXT_BYTES + " bytes");
    }
    const action = _ObjectCreate(null);
    action.type = "sendToAgent";
    action.text = text;
    _ArrayPush.call(pendingActions, action);
  }

  function copyText(text) {
    assertActionAllowed("copyText", text);
    const action = _ObjectCreate(null);
    action.type = "copyText";
    action.text = text;
    _ArrayPush.call(pendingActions, action);
  }

  function scheduleTimer(fn, delay, repeat) {
    if (typeof fn !== "function") {
      throw new _Error("TypeError: timer callback must be a function");
    }
    if (_MapSizeGet.call(timers) >= MAX_TIMERS) {
      throw new _Error("RangeError: Maximum of " + MAX_TIMERS + " active timers exceeded");
    }
    const id = ++timerSeq;
    const clampedDelay = _MathMax(MIN_TIMER_DELAY_MS, _MathFloor(Number(delay) || MIN_TIMER_DELAY_MS));
    _MapSet.call(timers, id, { fn, repeat });
    __hostScheduleTimer(id, clampedDelay, repeat);
    return id;
  }

  function clearTimer(id) {
    const numId = Number(id);
    if (_MapDelete.call(timers, numId)) {
      __hostClearTimer(numId);
    }
  }

  function isCatchableRenderFault(err) {
    if (!err || typeof err !== "object") return false;
    let isRefOrType = false;
    let proto = _ObjectGetPrototypeOf(err);
    for (let hops = 0; proto && hops < 4; hops++) {
      if (proto === _ReferenceErrorProto || proto === _TypeErrorProto) {
        isRefOrType = true;
        break;
      }
      proto = _ObjectGetPrototypeOf(proto);
    }
    if (!isRefOrType) return false;
    const desc = _ObjectGetOwnPropertyDescriptor(err, "message");
    const msg = desc && typeof desc.value === "string" ? desc.value : "";
    if (
      _StringIndexOf.call(msg, "SecurityError:") >= 0 ||
      _StringIndexOf.call(msg, "__VELA_NODE_LIMIT__:") >= 0 ||
      _StringIndexOf.call(msg, "__VELA_DEPTH_LIMIT__:") >= 0 ||
      _StringIndexOf.call(msg, "interrupted") >= 0 ||
      _StringIndexOf.call(msg, "out of memory") >= 0
    ) {
      return false;
    }
    return true;
  }

  function __velaSafe(fn, fallback) {
    try {
      return fn();
    } catch (err) {
      if (isCatchableRenderFault(err)) {
        return fallback;
      }
      throw err;
    }
  }

  function __velaText() {
    let out = "";
    for (let i = 0; i < arguments.length; i++) {
      const part = arguments[i];
      if (typeof part === "function") {
        out += __velaSafe(function() {
          const val = part();
          return val === null || val === undefined || typeof val === "boolean" ? "" : _String(val);
        }, "\\u2026");
      } else if (part !== null && part !== undefined) {
        out += _String(part);
      }
    }
    return out;
  }

  function __h(type, props) {
    const argLen = arguments.length;
    let children;
    if (argLen <= 2) children = EMPTY_ARR;
    else if (argLen === 3) children = [arguments[2]];
    else children = _ArraySlice.call(arguments, 2);
    return { __vnode: true, type, props: props || null, children };
  }

  function sanitizeValue(val, depth) {
    if (val === null || val === undefined) return null;
    const t = typeof val;
    if (t === "string" || t === "boolean") return val;
    if (t === "number") return _NumberIsFinite(val) ? val : null;
    if (depth > 8) return null;
    if (t === "function") {
      const id = "h_" + (handlerSeq++);
      _MapSet.call(handlers, id, val);
      const ref = _ObjectCreate(null);
      ref.__velaHandler = id;
      return ref;
    }
    if (_ArrayIsArray(val)) {
      const out = [];
      for (let i = 0; i < val.length; i++) {
        _ArrayPush.call(out, sanitizeValue(val[i], depth + 1));
      }
      return out;
    }
    if (t === "object") {
      const out = _ObjectCreate(null);
      const keys = _ObjectKeys(val);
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
        if (_ArrayIsArray(item)) {
          flattenInto(item, out, parentKey, depth, typeCounts);
          continue;
        }
        if (typeof item === "string" || typeof item === "number") {
          _ArrayPush.call(out, String(item));
          continue;
        }
        if (!item.__vnode) continue;

        if (item.type === FRAG) {
          flattenInto(item.children, out, parentKey, depth, typeCounts);
          continue;
        }
        if (typeof item.type === "function") {
          if (depth > MAX_DEPTH) {
            throw new _Error("__VELA_DEPTH_LIMIT__: UI tree exceeded maximum nesting depth of " + MAX_DEPTH);
          }
          const sub = item.type(_ObjectAssign({}, item.props || {}, { children: item.children }));
          flattenInto([sub], out, parentKey, depth + 1, typeCounts);
          continue;
        }
        if (typeof item.type !== "string" || !_SetHas.call(ALLOWED_TYPES, item.type)) {
          throw new _Error("SecurityError: Unsupported UI component <" + String(item.type) + ">");
        }
        if (depth > MAX_DEPTH) {
          throw new _Error("__VELA_DEPTH_LIMIT__: UI tree exceeded maximum nesting depth of " + MAX_DEPTH);
        }
        nodeCount++;
        if (nodeCount > MAX_NODES) {
          throw new _Error("__VELA_NODE_LIMIT__: UI tree exceeded maximum of " + MAX_NODES + " nodes");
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

        const cleanProps = _ObjectCreate(null);
        const propKeys = _ObjectKeys(rawProps);
        for (let p = 0; p < propKeys.length; p++) {
          const k = propKeys[p];
          if (k === "key" || k === "children" || _SetHas.call(FORBIDDEN_PROPS, k)) continue;
          const v = rawProps[k];
          if (v === undefined) continue;
          if (_RegExpTest.call(_EVENT_PROP_RE, k) && typeof v !== "function") continue;
          cleanProps[k] = sanitizeValue(v, 0);
        }

        let childList;
        if (item.children.length === 0) {
          childList = EMPTY_ARR;
        } else {
          childList = [];
          const childCounts = _ObjectCreate(null);
          flattenInto(item.children, childList, nodeKey, depth + 1, childCounts);
        }
        const nodeObj = _ObjectCreate(null);
        nodeObj.key = nodeKey;
        nodeObj.type = item.type;
        nodeObj.props = cleanProps;
        nodeObj.children = childList;
        _ArrayPush.call(out, nodeObj);
      }
    }

    const roots = [];
    const rootCounts = _ObjectCreate(null);
    flattenInto([rootVnode], roots, "", 1, rootCounts);
    let root = null;
    if (roots.length === 1 && typeof roots[0] === "object") {
      root = roots[0];
    } else if (roots.length > 0) {
      nodeCount++;
      if (nodeCount > MAX_NODES) {
        throw new _Error("__VELA_NODE_LIMIT__: UI tree exceeded maximum of " + MAX_NODES + " nodes");
      }
      const wrapProps = _ObjectCreate(null);
      wrapProps.gap = "md";
      root = _ObjectCreate(null);
      root.key = "Stack[root]";
      root.type = "Stack";
      root.props = wrapProps;
      root.children = roots;
      maxDepth = _MathMax(maxDepth + 1, 1);
    }
    const tree = _ObjectCreate(null);
    tree.version = 1;
    tree.root = root;
    tree.nodeCount = nodeCount;
    tree.maxDepth = maxDepth;
    return tree;
  }

  function flushEffects() {
    const queue = pendingEffects;
    pendingEffects = [];
    const savedGesture = inUserEvent;
    inUserEvent = false;
    try {
      for (let i = 0; i < queue.length; i++) {
        const entry = queue[i];
        const prev = hookStates[entry.idx];
        let slot;
        if (!prev || prev.kind !== "effect") {
          slot = { kind: "effect", deps: entry.nextDeps, cleanup: null };
          hookStates[entry.idx] = slot;
        } else {
          if (typeof prev.cleanup === "function") {
            prev.cleanup();
            prev.cleanup = null;
          }
          prev.deps = entry.nextDeps;
          slot = prev;
        }
        const cleanup = entry.effectFn();
        slot.cleanup = typeof cleanup === "function" ? cleanup : null;
      }
    } finally {
      inUserEvent = savedGesture;
    }
  }

  function renderTree() {
    if (typeof currentRenderFn !== "function") {
      throw new _Error("Component did not export a render function");
    }
    let tree = null;
    for (let pass = 0; pass < MAX_EFFECT_PASSES; pass++) {
      stateChanged = false;
      hookCursor = 0;
      _MapClear.call(handlers);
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

  function expose(name, value) {
    _ObjectDefineProperty(globalThis, name, {
      value,
      writable: false,
      configurable: false,
      enumerable: true
    });
  }

  expose("__h", __h);
  expose("__Frag", FRAG);
  expose("__velaSafe", __velaSafe);
  expose("__velaText", __velaText);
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
        throw new _Error("Intelligent UI block must evaluate to a component function");
      }
      const prevRenderFn = currentRenderFn;
      const prevCodeVersion = codeVersion;
      const prevHookSnap = snapshotHookStates();
      const prevHandlers = [];
      for (const pair of _MapEntries.call(handlers)) {
        _ArrayPush.call(prevHandlers, pair);
      }
      currentRenderFn = fn;
      codeVersion++;
      try {
        const res = _ObjectCreate(null);
        res.tree = renderTree();
        return safeStringify(res);
      } catch (err) {
        currentRenderFn = prevRenderFn;
        codeVersion = prevCodeVersion;
        restoreHookStates(prevHookSnap);
        _MapClear.call(handlers);
        for (let i = 0; i < prevHandlers.length; i++) {
          _MapSet.call(handlers, prevHandlers[i][0], prevHandlers[i][1]);
        }
        throw err;
      }
    },
    dispatch(handlerId, argsJson) {
      const fn = _MapGet.call(handlers, handlerId);
      if (typeof fn !== "function") {
        throw new _Error("Handler not found: " + String(handlerId));
      }
      const args = argsJson ? _JSONParse(argsJson) : [];
      pendingActions = [];
      stateChanged = false;
      inUserEvent = true;
      try {
        _FnApply.call(fn, null, _ArrayIsArray(args) ? args : []);
      } finally {
        inUserEvent = false;
      }
      const actions = pendingActions;
      pendingActions = [];
      const res = _ObjectCreate(null);
      res.tree = renderTree();
      res.actions = actions;
      return safeStringify(res);
    },
    runTimer(timerId) {
      const entry = _MapGet.call(timers, timerId);
      if (!entry) {
        const noop = _ObjectCreate(null);
        noop.changed = false;
        noop.tree = null;
        return safeStringify(noop);
      }
      if (!entry.repeat) _MapDelete.call(timers, timerId);
      stateChanged = false;
      inUserEvent = false;
      entry.fn();
      const res = _ObjectCreate(null);
      if (!stateChanged) {
        res.changed = false;
        res.tree = null;
        return safeStringify(res);
      }
      res.changed = true;
      res.tree = renderTree();
      return safeStringify(res);
    },
    dispose() {
      const ids = [];
      for (const id of _MapKeys.call(timers)) {
        _ArrayPush.call(ids, id);
      }
      for (let i = 0; i < ids.length; i++) {
        clearTimer(ids[i]);
      }
      for (let i = 0; i < hookStates.length; i++) {
        const slot = hookStates[i];
        if (slot && slot.kind === "effect" && typeof slot.cleanup === "function") {
          try { slot.cleanup(); } catch {}
          slot.cleanup = null;
        }
      }
      _MapClear.call(handlers);
      hookStates.length = 0;
      currentRenderFn = null;
    }
  };
})
`
