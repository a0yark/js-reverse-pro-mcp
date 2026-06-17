/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Hooks btoa/atob/TextEncoder/TextDecoder. JSON.* hooking opt-in only because
 * it is extremely noisy on most pages.
 *
 * Params:
 *   - btoa?: bool         default true
 *   - atob?: bool         default true
 *   - textEncoder?: bool  default true
 *   - textDecoder?: bool  default true
 *   - json?: bool         default false
 *   - argLimit?: number   default 4096
 */

import type {Renderer} from './_types.js';

export const encodingTemplate: Renderer = (_hookId, params) => {
  const btoaOn = params.btoa !== false;
  const atobOn = params.atob !== false;
  const teOn = params.textEncoder !== false;
  const tdOn = params.textDecoder !== false;
  const jsonOn = params.json === true;
  const argLimit = typeof params.argLimit === 'number' ? params.argLimit : 4096;

  const blocks: string[] = [
    `var __enc_argLimit = ${argLimit};`,
    `function __enc_trunc(s){ if (typeof s !== 'string') return s; return s.length > __enc_argLimit ? s.slice(0, __enc_argLimit) + '…[+' + (s.length - __enc_argLimit) + ']' : s; }`,
  ];

  function wrapStandalone(path: string, eventName: string): string {
    return `
    {
      var __r = __jr_resolvePath(${JSON.stringify(path)});
      if (__r) {
        var __o = __r.orig;
        var __w = function() {
          var args = arguments;
          var ret;
          try { ret = __o.apply(this, args); }
          catch (e) {
            try { __jr_emit({event:'${eventName}_throw', error: String(e && e.message || e)}); } catch (e2) {}
            throw e;
          }
          try {
            __jr_emit({event:'${eventName}', input: typeof args[0] === 'string' ? __enc_trunc(args[0]) : __jr_safeStringify(args[0]).slice(0, __enc_argLimit), output: typeof ret === 'string' ? __enc_trunc(ret) : __jr_safeStringify(ret).slice(0, __enc_argLimit)});
          } catch (e) {}
          return ret;
        };
        __jr_pasteToString(__w, __o);
        try { __r.owner[__r.key] = __w; } catch (e) {}
      }
    }
    `;
  }

  if (btoaOn) blocks.push(wrapStandalone('window.btoa', 'btoa'));
  if (atobOn) blocks.push(wrapStandalone('window.atob', 'atob'));

  if (teOn) {
    blocks.push(`
    if (typeof TextEncoder !== 'undefined' && TextEncoder.prototype) {
      var __teEnc = TextEncoder.prototype.encode;
      var __teW = function(input) {
        var ret;
        try { ret = __teEnc.apply(this, arguments); } catch (e) { throw e; }
        try { __jr_emit({event:'TextEncoder.encode', input: __enc_trunc(String(input)), outputLen: ret && ret.byteLength}); } catch (e) {}
        return ret;
      };
      __jr_pasteToString(__teW, __teEnc);
      try { TextEncoder.prototype.encode = __teW; } catch (e) {}
    }
    `);
  }

  if (tdOn) {
    blocks.push(`
    if (typeof TextDecoder !== 'undefined' && TextDecoder.prototype) {
      var __tdDec = TextDecoder.prototype.decode;
      var __tdW = function(input) {
        var ret;
        try { ret = __tdDec.apply(this, arguments); } catch (e) { throw e; }
        try { __jr_emit({event:'TextDecoder.decode', inputType: input && input.constructor && input.constructor.name, output: typeof ret === 'string' ? __enc_trunc(ret) : ret}); } catch (e) {}
        return ret;
      };
      __jr_pasteToString(__tdW, __tdDec);
      try { TextDecoder.prototype.decode = __tdW; } catch (e) {}
    }
    `);
  }

  if (jsonOn) {
    blocks.push(wrapStandalone('JSON.stringify', 'JSON.stringify'));
    blocks.push(wrapStandalone('JSON.parse', 'JSON.parse'));
  }

  blocks.push(`__jr_emit({event:'installed', target:'encoding'});`);
  return blocks.join('\n');
};
