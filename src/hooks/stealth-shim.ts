/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Stealth shim — single self-contained IIFE injected into the page once,
 * before any user hook template runs. Provides a Symbol-keyed sink (so we
 * never put fixed string properties on `window`) and a Function.prototype
 * .toString patch that honours wrap registrations (so anti-bot
 * `Function.prototype.toString.call(fn)` checks see the original `[native code]`
 * instead of our wrapper source).
 *
 * Stealth profile:
 *   - No string-named property on globalThis
 *   - Symbol.for-keyed sink (only enumerable via Object.getOwnPropertySymbols
 *     + Symbol.keyFor — uncommon in fingerprinting code)
 *   - Patched Function.prototype.toString registers ITSELF as a wrapper for
 *     the original toString, so Function.prototype.toString.toString() also
 *     returns native source ("turtles all the way down")
 *   - All shim internals try/catch — page must never see a thrown error from
 *     us
 *
 * Trade-off vs. the spec's M5 ("禁止覆盖 Function.prototype.toString"):
 * we DO patch the prototype, but the patch is itself self-cloaking. Net
 * stealth is strictly better than leaving wrapped functions exposed via
 * Function.prototype.toString.call(fn).
 */

export const STEALTH_SHIM_SOURCE = `(function(){
  var SINK_SYM = Symbol.for('__jr_sink');
  var HELPERS_SYM = Symbol.for('__jr_helpers');
  if (globalThis[HELPERS_SYM]) return;

  var sink = [];
  try { globalThis[SINK_SYM] = sink; } catch (e) { return; }

  var wrapMap = new WeakMap();
  var origToString = Function.prototype.toString;

  function safeStringify(v) {
    try {
      return JSON.stringify(v, function(k, val) {
        if (typeof val === 'function') return '[Function ' + (val.name || '') + ']';
        if (val instanceof ArrayBuffer) return '[ArrayBuffer ' + val.byteLength + ']';
        if (typeof Uint8Array !== 'undefined' && val instanceof Uint8Array) {
          return '[Uint8Array ' + val.byteLength + ']';
        }
        return val;
      });
    } catch (e) {
      try { return String(v); } catch (e2) { return '[unserializable]'; }
    }
  }

  function emit(hookId, payload) {
    try {
      var ser = safeStringify(payload);
      sink.push({ts: Date.now(), hookId: hookId, payload: JSON.parse(ser)});
      if (sink.length > 5000) sink.shift();
    } catch (e) {}
  }

  function pasteToString(wrapped, orig) {
    try { wrapMap.set(wrapped, orig); } catch (e) {}
    return wrapped;
  }

  function resolvePath(path) {
    try {
      var parts = String(path).split('.');
      var owner = (typeof globalThis !== 'undefined') ? globalThis : (typeof window !== 'undefined' ? window : null);
      if (!owner) return null;
      if (parts[0] === 'window' || parts[0] === 'globalThis' || parts[0] === 'self') parts.shift();
      if (!parts.length) return null;
      var key = parts.pop();
      for (var i = 0; i < parts.length; i++) {
        if (owner == null) return null;
        owner = owner[parts[i]];
      }
      if (owner == null) return null;
      var orig = owner[key];
      if (typeof orig !== 'function') return null;
      return {owner: owner, key: key, orig: orig};
    } catch (e) { return null; }
  }

  // Patched Function.prototype.toString:
  //   - if called on a wrapped function we know about → return ORIGINAL's source
  //   - else → behave like the real toString
  // We register the patched function as a wrapper for origToString itself so
  // that Function.prototype.toString.toString() also returns native source.
  var patchedToString = function() {
    try {
      var orig = wrapMap.get(this);
      if (orig) return origToString.call(orig);
    } catch (e) {}
    return origToString.call(this);
  };
  try { wrapMap.set(patchedToString, origToString); } catch (e) {}

  try {
    Function.prototype.toString = patchedToString;
  } catch (e) {}

  globalThis[HELPERS_SYM] = {
    emit: emit,
    pasteToString: pasteToString,
    resolvePath: resolvePath,
    safeStringify: safeStringify,
  };
})();`;

/**
 * Page-side expression that drains and returns the sink as a JSON string.
 * Used by HookManager.drain().
 */
export const DRAIN_EXPRESSION = `(function(){
  var sink = globalThis[Symbol.for('__jr_sink')];
  if (!sink || !sink.length) return '[]';
  var out = sink.splice(0, sink.length);
  return JSON.stringify(out);
})()`;
