/**
 * Phase B smoke test — no browser required.
 * - HookManager registration / listing / buffer pagination
 * - Every built-in template renders to syntactically valid JS
 *   (so we never inject a SyntaxError into a target page)
 * - Stealth shim source itself parses
 * - Forbidden-pattern scan on TEMPLATES (not the shim — the shim
 *   intentionally patches Function.prototype.toString as a stealth
 *   trade-off documented in stealth-shim.ts)
 *
 * Run: node tests/phase-b-smoke.mjs
 */

import vm from 'node:vm';

import {HookManager} from '../build/src/services/HookManager.js';
import {functionTemplate} from '../build/src/hooks/function.js';
import {cryptoTemplate} from '../build/src/hooks/crypto.js';
import {networkTemplate} from '../build/src/hooks/network.js';
import {encodingTemplate} from '../build/src/hooks/encoding.js';
import {storageTemplate} from '../build/src/hooks/storage.js';
import {STEALTH_SHIM_SOURCE, DRAIN_EXPRESSION} from '../build/src/hooks/stealth-shim.js';

let pass = 0;
let fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  PASS  ${msg}`); }
  else { fail++; console.log(`  FAIL  ${msg}`); }
}

console.log('--- HookManager basics ---');
const mgr = new HookManager(100);
mgr.registerTemplate('function', functionTemplate);
mgr.registerTemplate('crypto', cryptoTemplate);
mgr.registerTemplate('network', networkTemplate);
mgr.registerTemplate('encoding', encodingTemplate);
mgr.registerTemplate('storage', storageTemplate);

assert(mgr.listTemplates().length === 5, 'all 5 templates registered');

const rec = mgr.create({template: 'function', params: {path: 'JSON.parse'}});
assert(typeof rec.hookId === 'string', 'create returns hookId');
assert(rec.source.includes("Symbol.for('__jr_helpers')"), 'rendered source pulls helpers via Symbol.for');

const list = mgr.list();
assert(list.length === 1 && list[0].hookId === rec.hookId, 'list returns the hook');

console.log('\n--- Template syntax (every template + parameter combo compiles) ---');
const cases = [
  ['function', {path: 'JSON.parse', captureStack: true}],
  ['function', {path: 'window.someFn'}],
  ['crypto', {}],
  ['crypto', {cryptojs: false, webcrypto: true, jsencrypt: false}],
  ['network', {}],
  ['network', {urlPattern: 'api\\\\.', xhr: true, fetch: true, websocket: false}],
  ['encoding', {}],
  ['encoding', {json: true}],
  ['storage', {}],
  ['storage', {cookie: true, includeReads: true}],
];

for (const [tpl, params] of cases) {
  const r = mgr.create({template: tpl, params});
  let parseOk = false, err = '';
  try { new vm.Script(r.source); parseOk = true; }
  catch (e) { err = e.message; }
  assert(parseOk, `template "${tpl}" with params=${JSON.stringify(params)} parses (${err || 'ok'})`);
}

console.log('\n--- Stealth shim parses + drain expression parses ---');
let shimOk = false, drainOk = false;
try { new vm.Script(STEALTH_SHIM_SOURCE); shimOk = true; } catch {}
try { new vm.Script(DRAIN_EXPRESSION); drainOk = true; } catch {}
assert(shimOk, 'stealth shim source parses');
assert(drainOk, 'drain expression parses');
assert(STEALTH_SHIM_SOURCE.includes("Symbol.for('__jr_sink')"), 'shim defines sink symbol');
assert(STEALTH_SHIM_SOURCE.includes("Symbol.for('__jr_helpers')"), 'shim publishes helpers symbol');
assert(STEALTH_SHIM_SOURCE.includes('Function.prototype.toString = patchedToString'), 'shim patches Function.prototype.toString (stealth trade-off, documented)');

console.log('\n--- Stealth checklist on TEMPLATES (not shim) ---');
const allTemplates = cases.map(([tpl, params]) => mgr.create({template: tpl, params}).source).join('\n');
const forbidden = [
  /defineProperty\s*\(\s*navigator/,
  /defineProperty\s*\(\s*screen/,
  /defineProperty\s*\(\s*window\s*,/,
  /Function\.prototype\.toString\s*=/,    // only OK in shim, not in templates
  /exposeBinding/,
  /addInitScript/,
  /console\.debug\s*\(\s*['"]?\[__JR_HOOK/, // sink no longer rides console
];
for (const re of forbidden) {
  assert(!re.test(allTemplates), `templates contain no forbidden pattern ${re}`);
}
assert(allTemplates.includes("Symbol.for('__jr_helpers')"), 'templates pull helpers via shim');

console.log('\n--- Buffer pagination (in-Node, no page) ---');
const rec2 = mgr.create({template: 'function', params: {path: 'X.y'}});
const buf = mgr['buffers'].get(rec2.hookId);
buf.push({ts: 100, hookId: rec2.hookId, payload: {n: 1}});
buf.push({ts: 200, hookId: rec2.hookId, payload: {n: 2}});
buf.push({ts: 300, hookId: rec2.hookId, payload: {n: 3}});

// getData is now async and takes a Context. Provide a stub that returns a
// fake CDP client whose Runtime.evaluate yields an empty drain.
const stubContext = {
  debuggerContext: {
    getClient() {
      return {
        async send(method) {
          if (method === 'Runtime.evaluate') {
            return {result: {value: '[]'}};
          }
          return {};
        },
      };
    },
  },
};

const all3 = await mgr.getData(rec2.hookId, stubContext);
assert(all3.length === 3, `getData returns all 3 (got ${all3.length})`);
const since = await mgr.getData(rec2.hookId, stubContext, {sinceTs: 150});
assert(since.length === 2, `sinceTs filters (got ${since.length})`);
const lim1 = await mgr.getData(rec2.hookId, stubContext, {limit: 1});
assert(lim1[0].ts === 300, `limit takes most recent (got ts=${lim1[0]?.ts})`);

console.log('\n--- drain dispatches into correct per-hook buffer ---');
const recA = mgr.create({template: 'function', params: {path: 'A.x'}});
const recB = mgr.create({template: 'function', params: {path: 'B.y'}});
// Real sink semantics: drain consumes; subsequent drain yields []
let drainCalls = 0;
const dispatchContext = {
  debuggerContext: {
    getClient() {
      return {
        async send(method) {
          if (method === 'Runtime.evaluate') {
            drainCalls++;
            if (drainCalls === 1) {
              return {result: {value: JSON.stringify([
                {ts: 1000, hookId: recA.hookId, payload: {kind: 'a1'}},
                {ts: 1001, hookId: recB.hookId, payload: {kind: 'b1'}},
                {ts: 1002, hookId: recA.hookId, payload: {kind: 'a2'}},
              ])}};
            }
            return {result: {value: '[]'}};
          }
          return {};
        },
      };
    },
  },
};
const aData = await mgr.getData(recA.hookId, dispatchContext);
const bData = await mgr.getData(recB.hookId, dispatchContext);
assert(aData.length === 2 && aData.every(e => e.payload.kind?.startsWith('a')), 'A buffer got 2 events');
assert(bData.length === 1 && bData[0].payload.kind === 'b1', 'B buffer got 1 event');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
