/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Hooks common crypto entry points.
 *
 * Params:
 *   - cryptojs?: bool       default true   (CryptoJS.AES, HmacSHA256, MD5, SHA1, SHA256, enc.Utf8/Hex/Base64)
 *   - webcrypto?: bool      default true   (window.crypto.subtle.{encrypt,decrypt,sign,digest,deriveKey})
 *   - jsencrypt?: bool      default true   (JSEncrypt.prototype.{encrypt,decrypt})
 *   - argLimit?: number     default 4096
 */

import type {Renderer} from './_types.js';

export const cryptoTemplate: Renderer = (_hookId, params) => {
  const cryptojs = params.cryptojs !== false;
  const webcrypto = params.webcrypto !== false;
  const jsencrypt = params.jsencrypt !== false;
  const argLimit = typeof params.argLimit === 'number' ? params.argLimit : 4096;

  const blocks: string[] = [];

  if (cryptojs) {
    blocks.push(`
    if (typeof CryptoJS !== 'undefined' && CryptoJS) {
      var __targets = [
        ['CryptoJS.AES.encrypt'], ['CryptoJS.AES.decrypt'],
        ['CryptoJS.DES.encrypt'], ['CryptoJS.DES.decrypt'],
        ['CryptoJS.TripleDES.encrypt'], ['CryptoJS.TripleDES.decrypt'],
        ['CryptoJS.Rabbit.encrypt'], ['CryptoJS.RC4.encrypt'],
        ['CryptoJS.HmacMD5'], ['CryptoJS.HmacSHA1'],
        ['CryptoJS.HmacSHA256'], ['CryptoJS.HmacSHA512'],
        ['CryptoJS.MD5'], ['CryptoJS.SHA1'], ['CryptoJS.SHA256'], ['CryptoJS.SHA512'], ['CryptoJS.SHA3'],
        ['CryptoJS.PBKDF2'], ['CryptoJS.EvpKDF'],
      ];
      for (var ti = 0; ti < __targets.length; ti++) {
        (function(path) {
          var r = __jr_resolvePath(path);
          if (!r) return;
          var orig = r.orig;
          var w = function() {
            var args = arguments;
            var argsOut;
            try {
              argsOut = [];
              for (var i = 0; i < args.length; i++) {
                var a = args[i];
                if (a && typeof a.toString === 'function' && a.words) {
                  argsOut.push('[WordArray ' + (a.toString() || '').slice(0, ${argLimit}) + ']');
                } else if (typeof a === 'string') {
                  argsOut.push(a.length > ${argLimit} ? a.slice(0, ${argLimit}) + '…' : a);
                } else {
                  argsOut.push(__jr_safeStringify(a).slice(0, ${argLimit}));
                }
              }
            } catch (e) { argsOut = '[args_error]'; }
            var ret;
            try { ret = orig.apply(this, args); } catch (err) {
              __jr_emit({event:'cryptojs_throw', path: path, args: argsOut, error: String(err && err.message || err)});
              throw err;
            }
            var retStr;
            try {
              if (ret && typeof ret.toString === 'function') retStr = ret.toString();
              else retStr = __jr_safeStringify(ret);
              if (typeof retStr === 'string' && retStr.length > ${argLimit}) {
                retStr = retStr.slice(0, ${argLimit}) + '…';
              }
            } catch (e) {}
            __jr_emit({event:'cryptojs', path: path, args: argsOut, ret: retStr});
            return ret;
          };
          __jr_pasteToString(w, orig);
          try { r.owner[r.key] = w; } catch (e) {}
        })(__targets[ti][0]);
      }
      __jr_emit({event:'installed', target:'CryptoJS'});
    }
    `);
  }

  if (webcrypto) {
    blocks.push(`
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      var __wcMethods = ['encrypt','decrypt','sign','verify','digest','deriveKey','deriveBits','generateKey','importKey','exportKey','wrapKey','unwrapKey'];
      for (var mi = 0; mi < __wcMethods.length; mi++) {
        (function(method) {
          var orig = crypto.subtle[method];
          if (typeof orig !== 'function') return;
          var w = function() {
            var args = arguments;
            var argsOut;
            try {
              argsOut = [];
              for (var i = 0; i < args.length; i++) {
                var a = args[i];
                if (a instanceof ArrayBuffer) argsOut.push('[ArrayBuffer ' + a.byteLength + ']');
                else if (typeof Uint8Array !== 'undefined' && a instanceof Uint8Array) argsOut.push('[Uint8Array ' + a.byteLength + ']');
                else if (a && a.algorithm) argsOut.push({algorithm: a.algorithm, type: a.type, extractable: a.extractable, usages: a.usages});
                else argsOut.push(__jr_safeStringify(a).slice(0, ${argLimit}));
              }
            } catch (e) { argsOut = '[args_error]'; }
            var p;
            try { p = orig.apply(crypto.subtle, args); } catch (err) {
              __jr_emit({event:'webcrypto_throw', method: method, args: argsOut, error: String(err && err.message || err)});
              throw err;
            }
            if (p && typeof p.then === 'function') {
              p.then(function(v) {
                var size;
                if (v instanceof ArrayBuffer) size = v.byteLength;
                else if (typeof Uint8Array !== 'undefined' && v && v.buffer instanceof ArrayBuffer) size = v.byteLength;
                __jr_emit({event:'webcrypto', method: method, args: argsOut, retType: v && v.constructor && v.constructor.name, retSize: size});
              }, function(err) {
                __jr_emit({event:'webcrypto_reject', method: method, args: argsOut, error: String(err && err.message || err)});
              });
            }
            return p;
          };
          __jr_pasteToString(w, orig);
          try { crypto.subtle[method] = w; } catch (e) {}
        })(__wcMethods[mi]);
      }
      __jr_emit({event:'installed', target:'crypto.subtle'});
    }
    `);
  }

  if (jsencrypt) {
    blocks.push(`
    if (typeof JSEncrypt !== 'undefined' && JSEncrypt && JSEncrypt.prototype) {
      var __jeMethods = ['encrypt','decrypt','encryptLong','decryptLong','sign','verify'];
      for (var ji = 0; ji < __jeMethods.length; ji++) {
        (function(method) {
          var orig = JSEncrypt.prototype[method];
          if (typeof orig !== 'function') return;
          var w = function() {
            var args = arguments;
            var argsOut;
            try {
              argsOut = [];
              for (var i = 0; i < args.length; i++) {
                var a = args[i];
                if (typeof a === 'string') argsOut.push(a.length > ${argLimit} ? a.slice(0, ${argLimit}) + '…' : a);
                else argsOut.push(__jr_safeStringify(a).slice(0, ${argLimit}));
              }
            } catch (e) { argsOut = '[args_error]'; }
            var ret;
            try { ret = orig.apply(this, args); } catch (err) {
              __jr_emit({event:'jsencrypt_throw', method: method, args: argsOut, error: String(err && err.message || err)});
              throw err;
            }
            var retStr;
            try {
              if (typeof ret === 'string') retStr = ret.length > ${argLimit} ? ret.slice(0, ${argLimit}) + '…' : ret;
              else retStr = __jr_safeStringify(ret).slice(0, ${argLimit});
            } catch (e) {}
            __jr_emit({event:'jsencrypt', method: method, args: argsOut, ret: retStr});
            return ret;
          };
          __jr_pasteToString(w, orig);
          try { JSEncrypt.prototype[method] = w; } catch (e) {}
        })(__jeMethods[ji]);
      }
      __jr_emit({event:'installed', target:'JSEncrypt'});
    }
    `);
  }

  return blocks.join('\n');
};
