/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Generic function hook: wraps any global function or method by dotted path.
 *
 * Params:
 *   - path: string         e.g. "JSON.parse", "window.app.sign", "_0xabcd['encrypt']"
 *   - captureArgs?: bool   default true
 *   - captureReturn?: bool default true
 *   - captureStack?: bool  default false (cheap stack trace at call site)
 *   - argLimit?: number    default 4096 chars per arg after JSON
 *   - alias?: string       optional human-readable label in events
 */

import type {Renderer} from './_types.js';

export const functionTemplate: Renderer = (_hookId, params) => {
  const path = String(params.path ?? '');
  if (!path) {
    return `__jr_emit({event:'config_error',error:'function template requires path param'});`;
  }
  const captureArgs = params.captureArgs !== false;
  const captureReturn = params.captureReturn !== false;
  const captureStack = params.captureStack === true;
  const argLimit = typeof params.argLimit === 'number' ? params.argLimit : 4096;
  const alias = String(params.alias ?? path);

  return `
  var __resolved = __jr_resolvePath(${JSON.stringify(path)});
  if (!__resolved) {
    __jr_emit({event:'resolve_failed', path:${JSON.stringify(path)}});
  } else {
    var __owner = __resolved.owner;
    var __key = __resolved.key;
    var __orig = __resolved.orig;
    var __captureArgs = ${JSON.stringify(captureArgs)};
    var __captureReturn = ${JSON.stringify(captureReturn)};
    var __captureStack = ${JSON.stringify(captureStack)};
    var __argLimit = ${JSON.stringify(argLimit)};
    var __alias = ${JSON.stringify(alias)};

    function __truncate(s) {
      if (typeof s !== 'string') return s;
      return s.length > __argLimit ? s.slice(0, __argLimit) + '…[+' + (s.length - __argLimit) + ']' : s;
    }
    function __serializeArg(a) {
      try {
        if (a == null) return a;
        if (typeof a === 'string') return __truncate(a);
        if (typeof a === 'number' || typeof a === 'boolean') return a;
        return __truncate(__jr_safeStringify(a));
      } catch (e) { return '[unserializable]'; }
    }

    var __wrapped = function() {
      var args = arguments;
      var startedAt = Date.now();
      var stack = '';
      if (__captureStack) {
        try { stack = (new Error()).stack || ''; } catch (e) {}
      }
      var argsOut = null;
      if (__captureArgs) {
        try {
          argsOut = [];
          for (var i = 0; i < args.length; i++) argsOut.push(__serializeArg(args[i]));
        } catch (e) { argsOut = '[args_error]'; }
      }
      var ret;
      try {
        ret = __orig.apply(this, args);
      } catch (err) {
        try {
          __jr_emit({
            event: 'throw', alias: __alias, path: ${JSON.stringify(path)},
            args: argsOut, error: String(err && err.message || err),
            stack: stack || undefined, durMs: Date.now() - startedAt,
          });
        } catch (e2) {}
        throw err;
      }

      // Detect Promise return for async observation.
      if (ret && typeof ret.then === 'function') {
        ret.then(function(v) {
          try {
            __jr_emit({
              event: 'resolve', alias: __alias, path: ${JSON.stringify(path)},
              args: argsOut,
              ret: __captureReturn ? __serializeArg(v) : undefined,
              stack: stack || undefined, durMs: Date.now() - startedAt,
            });
          } catch (e) {}
        }, function(err) {
          try {
            __jr_emit({
              event: 'reject', alias: __alias, path: ${JSON.stringify(path)},
              args: argsOut, error: String(err && err.message || err),
              stack: stack || undefined, durMs: Date.now() - startedAt,
            });
          } catch (e) {}
        });
      } else {
        try {
          __jr_emit({
            event: 'call', alias: __alias, path: ${JSON.stringify(path)},
            args: argsOut,
            ret: __captureReturn ? __serializeArg(ret) : undefined,
            stack: stack || undefined, durMs: Date.now() - startedAt,
          });
        } catch (e) {}
      }
      return ret;
    };

    __jr_pasteToString(__wrapped, __orig);
    try {
      __owner[__key] = __wrapped;
      __jr_emit({event:'installed', path:${JSON.stringify(path)}, alias:__alias});
    } catch (e) {
      __jr_emit({event:'install_failed', path:${JSON.stringify(path)}, error:String(e && e.message || e)});
    }
  }
`;
};
