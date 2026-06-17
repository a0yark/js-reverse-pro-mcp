/**
 * Phase A smoke test — no browser required.
 * Validates ArtifactStore (create/append/evidence/exportZip/list) and
 * SessionStateStore (dump/loadFromFile encryption round-trip).
 *
 * Run: node tests/phase-a-smoke.mjs
 */

import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {ArtifactStore} from '../build/src/services/ArtifactStore.js';
import {SessionStateStore} from '../build/src/services/SessionStateStore.js';

const tmp = mkdtempSync(path.join(tmpdir(), 'jrmcp-smoke-'));
const artifactsRoot = path.join(tmp, 'artifacts');
let pass = 0;
let fail = 0;

function assert(cond, msg) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${msg}`);
  } else {
    fail++;
    console.log(`  FAIL  ${msg}`);
  }
}

console.log('--- ArtifactStore ---');
const store = new ArtifactStore(artifactsRoot);
const meta = await store.create({title: 'smoke task', target: 'http://example.com'});
assert(typeof meta.id === 'string' && meta.id.length > 4, 'create returns id');
assert(existsSync(path.join(store.taskDir(meta.id), 'task.json')), 'task.json written');
assert(existsSync(path.join(store.taskDir(meta.id), 'timeline.jsonl')), 'timeline.jsonl created');

const ev = await store.append(meta.id, {kind: 'observation', payload: {url: 'http://x'}});
assert(typeof ev.ts === 'string', 'append returns timestamp');

const ref = await store.putEvidence(meta.id, 'big.txt', 'a'.repeat(1024));
assert(ref.startsWith('evidence/') && ref.endsWith('-big.txt'), `evidence ref ok: ${ref}`);

const tasks = store.list();
assert(tasks.length === 1 && tasks[0].id === meta.id, 'list returns 1 task');

const bundlePath = path.join(tmp, 'replay.jrmcp.json');
await store.exportZip(meta.id, bundlePath);
assert(existsSync(bundlePath), 'bundle file exists');
const bundle = JSON.parse((await import('node:fs')).readFileSync(bundlePath, 'utf8'));
assert(bundle.meta.id === meta.id, 'bundle meta matches');
assert(bundle.timeline.length === 1, 'bundle has 1 timeline event');
assert(Object.keys(bundle.evidence).length === 1, 'bundle has 1 evidence file');

console.log('\n--- SessionStateStore (encrypt round-trip) ---');
const sessionStore = new SessionStateStore();
// Simulate save by directly poking the entries map via a dumped file round-trip.
// We bypass the browser-dependent save() and test the disk-encryption path.
const fakeSnapshot = {
  cookies: [{name: 'sid', value: 'abc', domain: 'example.com', path: '/'}],
  origins: [{origin: 'https://example.com', localStorage: [{name: 'k', value: 'v'}]}],
  capturedAt: new Date().toISOString(),
};
sessionStore['entries'].set('test', {snapshot: fakeSnapshot, expiresAt: Date.now() + 60000});

const enc = path.join(tmp, 'session.enc.json');
await sessionStore.dump('test', enc, 'correct horse battery staple');
assert(existsSync(enc), 'encrypted dump file exists');

const sessionStore2 = new SessionStateStore();
const loaded = await sessionStore2.loadFromFile(enc, 'restored', 'correct horse battery staple');
assert(loaded.cookies[0].value === 'abc', 'cookie round-trip ok');
assert(loaded.origins[0].localStorage[0].value === 'v', 'localStorage round-trip ok');

let wrongPassFailed = false;
try {
  await new SessionStateStore().loadFromFile(enc, 'x', 'wrong key');
} catch {
  wrongPassFailed = true;
}
assert(wrongPassFailed, 'wrong key rejected');

const plain = path.join(tmp, 'session.plain.json');
await sessionStore.dump('test', plain);
const loadedPlain = await new SessionStateStore().loadFromFile(plain, 'p');
assert(loadedPlain.cookies[0].value === 'abc', 'plain (base64) dump round-trip ok');

console.log(`\n${pass} passed, ${fail} failed`);
rmSync(tmp, {recursive: true, force: true});
process.exit(fail === 0 ? 0 : 1);
