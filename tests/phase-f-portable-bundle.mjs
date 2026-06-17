/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP (MIT) tests/unit/tools/rebuild.test.ts.
 *
 * Phase F smoke test — no browser required.
 * Validates the portable-bundle delivery format added by slice
 * noone-portable-bundle-export:
 *   - ArtifactStore.exportPortableBundle({taskId, artifactMode}) writes the
 *     expected run/portable.js + run/replay.js next to the task directory.
 *   - export_portable_bundle MCP tool returns generated paths and stamps a
 *     `portable_bundle_exported` event onto the timeline.
 *   - export_replay_bundle auto-emits the rebuild portable bundle when the
 *     task carries capture-style fixtures, matching NoOne c38f300 behavior.
 *
 * Run: node tests/phase-f-portable-bundle.mjs
 */

import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {ArtifactStore, setArtifactStoreRoot, getArtifactStore} from '../build/src/services/ArtifactStore.js';
import * as artifactsTools from '../build/src/tools/artifacts.js';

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

const tmp = mkdtempSync(path.join(tmpdir(), 'jrmcp-portable-'));
const root = path.join(tmp, 'tasks');

try {
  console.log('--- portable bundle: ArtifactStore method ---');
  const store = new ArtifactStore(root);
  const meta = await store.create({title: 'portable smoke', target: 'https://demo.test'});

  await store.append(meta.id, {
    kind: 'pure_main_source',
    payload: [
      'export function runFixture(fixture) {',
      '  return {ok: true, input: fixture.input};',
      '}',
    ].join('\n'),
  });
  await store.append(meta.id, {
    kind: 'fixtures',
    payload: {
      goalMode: 'pure-draft',
      mainFunction: 'runFixture',
      samples: [{caseId: 'fixture-001', input: {a: 1}}],
    },
  });
  await store.append(meta.id, {
    kind: 'env_code',
    payload: 'globalThis.window = globalThis;',
  });
  await store.append(meta.id, {
    kind: 'polyfills_code',
    payload: 'globalThis.atob ||= (s) => Buffer.from(s, "base64").toString();',
  });
  await store.append(meta.id, {
    kind: 'entry_code',
    payload: [
      'import "./env.js";',
      'import "./polyfills.js";',
      'export function entry(input) { return input; }',
    ].join('\n'),
  });
  await store.append(meta.id, {
    kind: 'capture',
    payload: {url: 'https://api.test/sign', request: {a: 1}, response: {sig: 'deadbeef'}},
  });

  const result = await store.exportPortableBundle({taskId: meta.id, artifactMode: 'both'});
  assert(result.generatedFiles.includes('run/portable.js'), 'portable.js path returned');
  assert(result.generatedFiles.includes('run/replay.js'), 'replay.js path returned');
  assert(result.modes.includes('pure') && result.modes.includes('rebuild'), 'both modes emitted');

  const portablePath = path.join(store.taskDir(meta.id), 'run', 'portable.js');
  const replayPath = path.join(store.taskDir(meta.id), 'run', 'replay.js');
  assert(existsSync(portablePath), 'run/portable.js exists on disk');
  assert(existsSync(replayPath), 'run/replay.js exists on disk');

  const portableSrc = readFileSync(portablePath, 'utf8');
  assert(portableSrc.includes('PORTABLE_FIXTURES'), 'portable.js embeds PORTABLE_FIXTURES');
  assert(portableSrc.includes('PORTABLE_METADATA'), 'portable.js embeds PORTABLE_METADATA');
  assert(portableSrc.includes('runPortableFixture'), 'portable.js exposes runPortableFixture');
  assert(portableSrc.includes('runFixture'), 'portable.js inlines the pure-main source');

  const replaySrc = readFileSync(replayPath, 'utf8');
  assert(replaySrc.includes('export const CAPTURE = '), 'replay.js embeds CAPTURE constant');
  assert(replaySrc.includes('===== env.js ====='), 'replay.js inlines env section');
  assert(replaySrc.includes('===== polyfills.js ====='), 'replay.js inlines polyfills section');
  assert(replaySrc.includes('===== entry.js ====='), 'replay.js inlines entry section');
  assert(!replaySrc.includes('import "./env.js"'), 'replay.js strips relative imports from entry');

  console.log('\n--- portable bundle: missing inputs ---');
  const emptyMeta = await store.create({title: 'empty'});
  const empty = await store.exportPortableBundle({taskId: emptyMeta.id, artifactMode: 'both'});
  assert(empty.generatedFiles.length === 0, 'no files produced when evidence missing');
  assert(empty.modes.length === 0, 'no modes claimed when evidence missing');

  console.log('\n--- portable bundle: MCP tool wiring + timeline event ---');
  setArtifactStoreRoot(root);
  const sharedStore = getArtifactStore();
  assert(sharedStore.rootDir === root, 'getArtifactStore reads from the configured root');

  const lines = [];
  const fakeResponse = {
    appendResponseLine: line => lines.push(line),
  };
  await artifactsTools.exportPortableBundle.handler(
    {params: {taskId: meta.id, artifactMode: 'both'}},
    fakeResponse,
    {},
  );
  const joined = lines.join('\n');
  assert(joined.includes('run/portable.js'), 'tool surface reports portable.js');
  assert(joined.includes('run/replay.js'), 'tool surface reports replay.js');

  const timelineAfter = await store.readTimeline(meta.id);
  assert(
    timelineAfter.some(ev => ev.kind === 'portable_bundle_exported'),
    'portable_bundle_exported event stamped onto timeline',
  );

  console.log('\n--- portable bundle: auto-emit from export_replay_bundle ---');
  // Fresh task that only carries rebuild-style evidence — no pure source.
  const autoMeta = await store.create({title: 'auto emit'});
  await store.append(autoMeta.id, {
    kind: 'env_code',
    payload: 'globalThis.location = {href:"https://demo.test"};',
  });
  await store.append(autoMeta.id, {
    kind: 'entry_code',
    payload: 'export function entry(input) { return input; }',
  });
  await store.append(autoMeta.id, {
    kind: 'capture',
    payload: {url: 'https://api.test/x', headers: {sign: 'beef'}},
  });

  const replayLines = [];
  await artifactsTools.exportReplayBundle.handler(
    {params: {taskId: autoMeta.id}},
    {appendResponseLine: line => replayLines.push(line)},
    {},
  );
  const replayJoined = replayLines.join('\n');
  assert(replayJoined.includes('replay.jrmcp.json'), 'export_replay_bundle still writes its own bundle');
  assert(replayJoined.includes('run/replay.js'), 'auto-emit logs portable replay path');
  const autoTimeline = await store.readTimeline(autoMeta.id);
  assert(
    autoTimeline.some(ev => ev.kind === 'portable_bundle_exported' && ev.payload?.trigger === 'export_replay_bundle'),
    'auto-emit stamps timeline event with trigger=export_replay_bundle',
  );
  assert(
    existsSync(path.join(store.taskDir(autoMeta.id), 'run', 'replay.js')),
    'auto-emit wrote run/replay.js to disk',
  );

  // Tasks without capture-style evidence MUST NOT trigger the portable export.
  const skipMeta = await store.create({title: 'skip auto'});
  await store.append(skipMeta.id, {kind: 'observation', payload: 'no capture here'});
  const skipLines = [];
  await artifactsTools.exportReplayBundle.handler(
    {params: {taskId: skipMeta.id}},
    {appendResponseLine: line => skipLines.push(line)},
    {},
  );
  assert(
    !skipLines.join('\n').includes('Portable bundle'),
    'auto-emit suppressed when no capture-style fixtures present',
  );

  console.log(`\n${pass} passed, ${fail} failed`);
} finally {
  rmSync(tmp, {recursive: true, force: true});
}

process.exit(fail === 0 ? 0 : 1);
