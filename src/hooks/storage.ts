/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Hooks localStorage / sessionStorage write paths and document.cookie setter.
 *
 * Params:
 *   - localStorage?: bool   default true
 *   - sessionStorage?: bool default true
 *   - cookie?: bool         default false (uses defineProperty on document — opt-in for stealth-sensitive targets)
 *   - includeReads?: bool   default false (getItem is too noisy by default)
 *   - argLimit?: number     default 2048
 *
 * Stealth note: Storage.prototype patching is generally safe (anti-bot
 * systems rarely inspect Storage.prototype). The cookie hook uses
 * Object.defineProperty on `document.cookie` and SHOULD be opt-in only —
 * fingerprinters that read getOwnPropertyDescriptor(document, 'cookie')
 * will see a non-native descriptor.
 */

import type {Renderer} from './_types.js';

export const storageTemplate: Renderer = (_hookId, params) => {
  const local = params.localStorage !== false;
  const session = params.sessionStorage !== false;
  const cookie = params.cookie === true;
  const reads = params.includeReads === true;
  const argLimit = typeof params.argLimit === 'number' ? params.argLimit : 2048;

  function storageBlock(kind: 'localStorage' | 'sessionStorage'): string {
    return `
    if (typeof ${kind} !== 'undefined' && Storage && Storage.prototype) {
      var __setItem_${kind} = Storage.prototype.setItem;
      var __removeItem_${kind} = Storage.prototype.removeItem;
      var __clear_${kind} = Storage.prototype.clear;
      // Wrapping Storage.prototype is ONE wrap shared by both local & session.
      // We guard by checking the receiver to label events correctly.
      var __setW = function(k, v) {
        try {
          var label = (this === window.localStorage) ? 'localStorage' : (this === window.sessionStorage ? 'sessionStorage' : 'storage');
          __jr_emit({event:'storage_set', store: label, key: String(k).slice(0, ${argLimit}), value: String(v).slice(0, ${argLimit}), stack: ((new Error()).stack || '').split('\\n').slice(2, 6).join('\\n')});
        } catch (e) {}
        return __setItem_${kind}.apply(this, arguments);
      };
      __jr_pasteToString(__setW, __setItem_${kind});
      try { Storage.prototype.setItem = __setW; } catch (e) {}
      var __rmW = function(k) {
        try {
          var label = (this === window.localStorage) ? 'localStorage' : (this === window.sessionStorage ? 'sessionStorage' : 'storage');
          __jr_emit({event:'storage_remove', store: label, key: String(k).slice(0, ${argLimit})});
        } catch (e) {}
        return __removeItem_${kind}.apply(this, arguments);
      };
      __jr_pasteToString(__rmW, __removeItem_${kind});
      try { Storage.prototype.removeItem = __rmW; } catch (e) {}
      var __clrW = function() {
        try {
          var label = (this === window.localStorage) ? 'localStorage' : (this === window.sessionStorage ? 'sessionStorage' : 'storage');
          __jr_emit({event:'storage_clear', store: label});
        } catch (e) {}
        return __clear_${kind}.apply(this, arguments);
      };
      __jr_pasteToString(__clrW, __clear_${kind});
      try { Storage.prototype.clear = __clrW; } catch (e) {}
      ${
        reads
          ? `var __getItem_${kind} = Storage.prototype.getItem;
      var __getW = function(k) {
        try {
          var label = (this === window.localStorage) ? 'localStorage' : (this === window.sessionStorage ? 'sessionStorage' : 'storage');
          __jr_emit({event:'storage_get', store: label, key: String(k).slice(0, ${argLimit})});
        } catch (e) {}
        return __getItem_${kind}.apply(this, arguments);
      };
      __jr_pasteToString(__getW, __getItem_${kind});
      try { Storage.prototype.getItem = __getW; } catch (e) {}`
          : ''
      }
      __jr_emit({event:'installed', target:'${kind}'});
      // Storage.prototype wrap is shared; only do it once by breaking outer loop.
      return;
    }
    `;
  }

  // Both local and session share Storage.prototype; only emit once.
  const blocks: string[] = [];
  if (local || session) {
    // We pick localStorage first if available, otherwise sessionStorage.
    blocks.push(`(function(){ ${local ? storageBlock('localStorage') : ''} ${session ? storageBlock('sessionStorage') : ''} })();`);
  }

  if (cookie) {
    blocks.push(`
    try {
      var __cookieDesc;
      // Walk prototype chain to find the original setter (Document.prototype on most browsers).
      var __proto = Document.prototype;
      while (__proto) {
        var d = Object.getOwnPropertyDescriptor(__proto, 'cookie');
        if (d) { __cookieDesc = d; break; }
        __proto = Object.getPrototypeOf(__proto);
      }
      if (__cookieDesc && __cookieDesc.set) {
        var __origSet = __cookieDesc.set;
        var __origGet = __cookieDesc.get;
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          enumerable: __cookieDesc.enumerable,
          get: function() { try { return __origGet && __origGet.call(this); } catch (e) { return ''; } },
          set: function(v) {
            try {
              __jr_emit({event:'cookie_set', raw: String(v).slice(0, ${argLimit}), stack: ((new Error()).stack || '').split('\\n').slice(2, 6).join('\\n')});
            } catch (e) {}
            return __origSet.call(this, v);
          },
        });
        __jr_emit({event:'installed', target:'document.cookie'});
      }
    } catch (e) {
      __jr_emit({event:'install_failed', target:'document.cookie', error: String(e && e.message || e)});
    }
    `);
  }

  return blocks.join('\n');
};
