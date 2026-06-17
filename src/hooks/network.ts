/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Hooks XHR / fetch / WebSocket. Captures URL, method, headers, body, and
 * response when feasible, with optional URL pattern filtering to cut noise.
 *
 * Params:
 *   - xhr?: bool          default true
 *   - fetch?: bool        default true
 *   - websocket?: bool    default true
 *   - urlPattern?: string default '' (regex source; empty = match all)
 *   - bodyLimit?: number  default 4096 chars
 *   - captureStack?: bool default true (records call stack for parameter origin tracing)
 */

import type {Renderer} from './_types.js';

export const networkTemplate: Renderer = (_hookId, params) => {
  const xhr = params.xhr !== false;
  const fetchOn = params.fetch !== false;
  const ws = params.websocket !== false;
  const urlPatternSrc = String(params.urlPattern ?? '');
  const bodyLimit = typeof params.bodyLimit === 'number' ? params.bodyLimit : 4096;
  const captureStack = params.captureStack !== false;

  const matchExpr = urlPatternSrc
    ? `(function(u){ try { return new RegExp(${JSON.stringify(urlPatternSrc)}).test(String(u)); } catch (e) { return true; } })`
    : `function(){ return true; }`;

  const blocks: string[] = [
    `var __jr_match = ${matchExpr};`,
    `var __jr_bodyLimit = ${bodyLimit};`,
    `var __jr_captureStack = ${captureStack};`,
    `function __jr_truncate(s){ if (typeof s !== 'string') return s; return s.length > __jr_bodyLimit ? s.slice(0, __jr_bodyLimit) + '…[+' + (s.length - __jr_bodyLimit) + ']' : s; }`,
    `function __jr_serializeBody(b){ try { if (b == null) return null; if (typeof b === 'string') return __jr_truncate(b); if (b instanceof ArrayBuffer) return '[ArrayBuffer ' + b.byteLength + ']'; if (typeof Uint8Array !== 'undefined' && b instanceof Uint8Array) return '[Uint8Array ' + b.byteLength + ']'; if (typeof FormData !== 'undefined' && b instanceof FormData) { var out = []; b.forEach(function(v,k){ out.push([k, typeof v === 'string' ? v : '[Blob]']); }); return {form: out}; } if (typeof URLSearchParams !== 'undefined' && b instanceof URLSearchParams) return __jr_truncate(b.toString()); return __jr_truncate(__jr_safeStringify(b)); } catch (e) { return '[unserializable]'; } }`,
    `function __jr_stack(){ if (!__jr_captureStack) return undefined; try { return ((new Error()).stack || '').split('\\n').slice(2, 8).join('\\n'); } catch (e) { return undefined; } }`,
  ];

  if (xhr) {
    blocks.push(`
    if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
      var __XHRopen = XMLHttpRequest.prototype.open;
      var __XHRsend = XMLHttpRequest.prototype.send;
      var __XHRsetH = XMLHttpRequest.prototype.setRequestHeader;
      var __openWrap = function(method, url) {
        try { this.__jr_meta = {method: method, url: url, headers: {}}; } catch (e) {}
        return __XHRopen.apply(this, arguments);
      };
      __jr_pasteToString(__openWrap, __XHRopen);
      try { XMLHttpRequest.prototype.open = __openWrap; } catch (e) {}
      var __setHWrap = function(name, value) {
        try { if (this.__jr_meta) this.__jr_meta.headers[name] = String(value).slice(0, 512); } catch (e) {}
        return __XHRsetH.apply(this, arguments);
      };
      __jr_pasteToString(__setHWrap, __XHRsetH);
      try { XMLHttpRequest.prototype.setRequestHeader = __setHWrap; } catch (e) {}
      var __sendWrap = function(body) {
        var meta = this.__jr_meta || {};
        var matched = __jr_match(meta.url || '');
        var stack = __jr_stack();
        if (matched) {
          try {
            __jr_emit({event:'xhr_send', method: meta.method, url: meta.url, headers: meta.headers, body: __jr_serializeBody(body), stack: stack});
          } catch (e) {}
          var self = this;
          this.addEventListener('loadend', function() {
            try {
              var contentType = '';
              try { contentType = self.getResponseHeader('content-type') || ''; } catch (e) {}
              var preview;
              try {
                if (self.responseType === '' || self.responseType === 'text') {
                  preview = __jr_truncate(self.responseText || '');
                } else if (self.responseType === 'json') {
                  preview = __jr_truncate(__jr_safeStringify(self.response));
                } else {
                  preview = '[' + self.responseType + ' ' + (self.response && self.response.byteLength) + ']';
                }
              } catch (e) {}
              __jr_emit({event:'xhr_done', method: meta.method, url: meta.url, status: self.status, contentType: contentType, response: preview});
            } catch (e) {}
          });
        }
        return __XHRsend.apply(this, arguments);
      };
      __jr_pasteToString(__sendWrap, __XHRsend);
      try { XMLHttpRequest.prototype.send = __sendWrap; } catch (e) {}
      __jr_emit({event:'installed', target:'XMLHttpRequest'});
    }
    `);
  }

  if (fetchOn) {
    blocks.push(`
    if (typeof fetch === 'function') {
      var __origFetch = fetch;
      var __fetchOwner = (typeof globalThis !== 'undefined') ? globalThis : window;
      var __fetchWrap = function(input, init) {
        var url, method = 'GET', headers, body;
        try {
          if (typeof input === 'string') { url = input; }
          else if (input && input.url) { url = input.url; method = input.method || 'GET'; }
          if (init) {
            method = init.method || method;
            headers = init.headers;
            body = init.body;
          }
        } catch (e) {}
        var matched = __jr_match(url || '');
        var stack = __jr_stack();
        var hOut = {};
        try {
          if (headers) {
            if (typeof headers.forEach === 'function') headers.forEach(function(v, k){ hOut[k] = String(v).slice(0, 512); });
            else if (Array.isArray(headers)) headers.forEach(function(p){ hOut[p[0]] = String(p[1]).slice(0, 512); });
            else for (var k in headers) hOut[k] = String(headers[k]).slice(0, 512);
          }
        } catch (e) {}
        if (matched) {
          try { __jr_emit({event:'fetch_send', method: method, url: url, headers: hOut, body: __jr_serializeBody(body), stack: stack}); } catch (e) {}
        }
        var p = __origFetch.apply(this, arguments);
        if (matched) {
          p.then(function(resp) {
            try {
              var ct = resp.headers && resp.headers.get && resp.headers.get('content-type') || '';
              var clone;
              try { clone = resp.clone(); } catch (e) {}
              if (clone && clone.text) {
                clone.text().then(function(t) {
                  try { __jr_emit({event:'fetch_done', method: method, url: url, status: resp.status, contentType: ct, response: __jr_truncate(t)}); } catch (e) {}
                }, function() {});
              } else {
                __jr_emit({event:'fetch_done', method: method, url: url, status: resp.status, contentType: ct, response: '[unreadable]'});
              }
            } catch (e) {}
          }, function(err) {
            try { __jr_emit({event:'fetch_reject', method: method, url: url, error: String(err && err.message || err)}); } catch (e) {}
          });
        }
        return p;
      };
      __jr_pasteToString(__fetchWrap, __origFetch);
      try { __fetchOwner.fetch = __fetchWrap; } catch (e) {}
      __jr_emit({event:'installed', target:'fetch'});
    }
    `);
  }

  if (ws) {
    blocks.push(`
    if (typeof WebSocket !== 'undefined' && WebSocket.prototype) {
      var __wsSend = WebSocket.prototype.send;
      var __sendWrap2 = function(data) {
        try {
          if (__jr_match(this.url || '')) {
            __jr_emit({event:'ws_send', url: this.url, data: __jr_serializeBody(data), stack: __jr_stack()});
          }
        } catch (e) {}
        return __wsSend.apply(this, arguments);
      };
      __jr_pasteToString(__sendWrap2, __wsSend);
      try { WebSocket.prototype.send = __sendWrap2; } catch (e) {}
      __jr_emit({event:'installed', target:'WebSocket'});
    }
    `);
  }

  return blocks.join('\n');
};
