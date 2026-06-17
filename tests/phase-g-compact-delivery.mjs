/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP (MIT) tests/unit/tools/rebuild.test.ts.
 *
 * Phase G smoke test — no browser required.
 * Validates the compact-delivery status surface added by slice
 * noone-compact-delivery-status:
 *   - ArtifactStore.persistCompactDeliveryStatus writes a
 *     `compact_delivery_ready` timeline event and stamps the task meta
 *     with a `compactDelivery` field.
 *   - exportPortableBundle invokes persistCompactDeliveryStatus on success.
 *   - list_tasks surfaces compactDelivery.portableJs in its response so
 *     downstream agents can discover the portable bundle without walking
 *     the task directory.
 *
 * Run: node tests/phase-g-compact-delivery.mjs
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

const tmp = mkdtempSync(path.join(tmpdir(), 'jrmcp-compact-'));
const root = path.join(tmp, 'tasks');

try {
  console.log('--- compact delivery: ArtifactStore wiring ---');
  setArtifactStoreRoot(root);
  const store = getArtifactStore();
  const meta = await store.create({title: 'compact smoke', target: 'https://demo.test'});

  await store.append(meta.id, {
    kind: 'pure_main_source',
    payload: 'export function runFixture(fixture) { return {ok: true}; }',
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
    kind: 'entry_code',
    payload: 'export function entry(input) { return input; }',
  });
  await store.append(meta.id, {
    kind: 'capture',
    payload: {url: 'https://api.test/x', request: {a: 1}, response: {sig: 'beef'}},
  });

  const result = await store.exportPortableBundle({taskId: meta.id, artifactMode: 'both'});
  assert(result.generatedFiles.includes('run/portable.js'), 'portable.js generated');
  assert(result.generatedFiles.includes('run/replay.js'), 'replay.js generated');

  const timeline = await store.readTimeline(meta.id);
  const readyEvent = timeline.find(ev => ev.kind === 'compact_delivery_ready');
  assert(!!readyEvent, 'compact_delivery_ready event written to timeline');
  assert(
    readyEvent && readyEvent.payload && readyEvent.payload.portableJs === 'run/portable.js',
    'compact_delivery_ready payload references portable.js',
  );
  assert(
    readyEvent && readyEvent.payload && readyEvent.payload.replayJs === 'run/replay.js',
    'compact_delivery_ready payload references replay.js',
  );

  const taskJsonPath = path.join(store.taskDir(meta.id), 'task.json');
  const persisted = JSON.parse(readFileSync(taskJsonPath, 'utf8'));
  assert(
    persisted.compactDelivery && persisted.compactDelivery.portableJs === 'run/portable.js',
    'task.json persists compactDelivery.portableJs',
  );
  assert(
    persisted.compactDelivery.generatedFiles.includes('run/replay.js'),
    'task.json persists compactDelivery.generatedFiles',
  );

  console.log('\n--- compact delivery: list_tasks surface ---');
  const lines = [];
  await artifactsTools.listTasks.handler(
    {params: {}},
    {appendResponseLine: line => lines.push(line)},
    {},
  );
  const joined = lines.join('\n');
  assert(
    joined.includes('compactDelivery.portableJs: run/portable.js'),
    'list_tasks surfaces compactDelivery.portableJs',
  );
  assert(
    joined.includes('compactDelivery.replayJs: run/replay.js'),
    'list_tasks surfaces compactDelivery.replayJs',
  );

  console.log('\n--- compact delivery: getMeta round-trip ---');
  const reread = await store.getMeta(meta.id);
  assert(
    reread.compactDelivery && reread.compactDelivery.portableJs === 'run/portable.js',
    'getMeta returns compactDelivery on the TaskMeta type',
  );

  console.log('\n--- compact delivery: skip when no portable output ---');
  const emptyMeta = await store.create({title: 'no bundle'});
  await store.exportPortableBundle({taskId: emptyMeta.id, artifactMode: 'both'});
  const emptyTimeline = await store.readTimeline(emptyMeta.id);
  assert(
    !emptyTimeline.some(ev => ev.kind === 'compact_delivery_ready'),
    'no compact_delivery_ready event when nothing was generated',
  );
  const emptyMetaJson = JSON.parse(
    readFileSync(path.join(store.taskDir(emptyMeta.id), 'task.json'), 'utf8'),
  );
  assert(
    !emptyMetaJson.compactDelivery,
    'task meta carries no compactDelivery when nothing was generated',
  );

  console.log(`\n${pass} passed, ${fail} failed`);
} finally {
  rmSync(tmp, {recursive: true, force: true});
}

process.exit(fail === 0 ? 0 : 1);
