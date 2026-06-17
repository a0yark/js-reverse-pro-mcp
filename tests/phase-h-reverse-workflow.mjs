/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP (MIT)
 *   tests/unit/concurrency/ToolExecutionScheduler.test.ts
 *   tests/unit/reverse/ReverseTaskAutoProgress.test.ts
 *
 * Phase H smoke test — no browser required.
 * Validates the reverse-workflow hardening slice:
 *   - ToolExecutionScheduler serializes writes, allows concurrent reads,
 *     respects per-call priority, and honors per-call timeout.
 *   - ArtifactStore.calculateStageConfidence applies NoOne weights, and
 *     appendAutoProgress writes an auto_progress timeline event carrying the
 *     derived score (clamped to [0,1]).
 *
 * Run: node tests/phase-h-reverse-workflow.mjs
 */

import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {
  ArtifactStore,
  calculateStageConfidence,
} from '../build/src/services/ArtifactStore.js';
import {
  ToolExecutionScheduler,
  getToolExecutionScheduler,
} from '../build/src/utils/ToolExecutionScheduler.js';
import {resolveTraceOutputMode} from '../build/src/utils/trace-output.js';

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

const tmp = mkdtempSync(path.join(tmpdir(), 'jrmcp-phase-h-'));

try {
  console.log('--- ToolExecutionScheduler ---');

  // (1) serialize writes
  {
    const scheduler = new ToolExecutionScheduler();
    const order = [];
    await Promise.all([
      scheduler.execute(false, async () => {
        await new Promise(r => setTimeout(r, 30));
        order.push('a');
      }),
      scheduler.execute(false, async () => {
        order.push('b');
      }),
    ]);
    assert(
      order[0] === 'a' && order[1] === 'b',
      `serialize writes order=${JSON.stringify(order)}`,
    );
  }

  // (2) concurrent reads
  {
    const scheduler = new ToolExecutionScheduler();
    const start = Date.now();
    await Promise.all([
      scheduler.execute(true, () => new Promise(r => setTimeout(r, 40))),
      scheduler.execute(true, () => new Promise(r => setTimeout(r, 40))),
    ]);
    const elapsed = Date.now() - start;
    assert(elapsed < 90, `concurrent reads elapsed=${elapsed}ms (<90)`);
  }

  // (3) priority ordering on queued writes
  {
    const scheduler = new ToolExecutionScheduler();
    const order = [];
    await Promise.all([
      scheduler.execute(false, async () => {
        await new Promise(r => setTimeout(r, 20));
        order.push('first');
      }),
      scheduler.execute(
        false,
        async () => {
          order.push('low');
        },
        {priority: 1},
      ),
      scheduler.execute(
        false,
        async () => {
          order.push('high');
        },
        {priority: 10},
      ),
    ]);
    assert(
      JSON.stringify(order) === JSON.stringify(['first', 'high', 'low']),
      `priority order=${JSON.stringify(order)}`,
    );
  }

  // (4) timeout
  {
    const scheduler = new ToolExecutionScheduler();
    let threw = false;
    try {
      await scheduler.execute(
        true,
        () => new Promise(r => setTimeout(r, 30)),
        {timeoutMs: 5},
      );
    } catch (e) {
      threw = /timed out after 5ms/.test(String(e?.message ?? e));
    }
    assert(threw, 'timeoutMs=5 rejects with timed-out error');
  }

  // (5) singleton accessor
  {
    const a = getToolExecutionScheduler();
    const b = getToolExecutionScheduler();
    assert(a === b, 'getToolExecutionScheduler returns a shared instance');
  }

  console.log('--- trace-output ---');

  // (6) resolveTraceOutputMode precedence
  {
    assert(
      resolveTraceOutputMode(undefined, undefined) === 'errors',
      'default mode is errors',
    );
    assert(
      resolveTraceOutputMode('all', undefined) === 'all',
      'global=all without request override stays all',
    );
    assert(
      resolveTraceOutputMode('all', 'errors') === 'errors',
      'request override beats global',
    );
    assert(
      resolveTraceOutputMode('errors', 'all') === 'all',
      'request=all beats global=errors',
    );
    assert(
      resolveTraceOutputMode('garbage', 'nope') === 'errors',
      'invalid inputs fall back to errors',
    );
  }

  console.log('--- ArtifactStore.calculateStageConfidence ---');

  // (7) full-pass scores 1
  {
    const c = calculateStageConfidence({
      hasTargetRequest: true,
      hasHookEvidence: true,
      hasRebuildBundle: true,
      hasPassingRebuild: true,
      browserAlignment: 'pass',
      serverAcceptance: 'pass',
      firstDivergenceKnown: true,
    });
    assert(c === 1, `all-pass score=${c} (expected 1)`);
  }

  // (8) baseline is 0.35 when nothing observed
  {
    const c = calculateStageConfidence({
      hasTargetRequest: false,
      hasHookEvidence: false,
      hasRebuildBundle: false,
      hasPassingRebuild: false,
      browserAlignment: '',
      serverAcceptance: '',
      firstDivergenceKnown: false,
    });
    assert(c === 0.35, `baseline score=${c} (expected 0.35)`);
  }

  // (9) partial signals stay <1 and clamp at 1
  {
    const c = calculateStageConfidence({
      hasTargetRequest: true,
      hasHookEvidence: true,
      hasRebuildBundle: true,
      hasPassingRebuild: false,
      browserAlignment: '',
      serverAcceptance: '',
      firstDivergenceKnown: true,
    });
    // 0.35 + 0.15 + 0.2 + 0.15 + 0.05 = 0.90
    assert(c === 0.9, `partial score=${c} (expected 0.90)`);
  }

  console.log('--- ArtifactStore.appendAutoProgress ---');

  // (10) timeline event written with derived score
  {
    const store = new ArtifactStore(path.join(tmp, 'tasks'));
    const meta = await store.create({title: 'phase-h', target: 'https://demo'});
    const {payload} = await store.appendAutoProgress(meta.id, {
      hasTargetRequest: true,
      hasHookEvidence: false,
      hasRebuildBundle: false,
      hasPassingRebuild: false,
      browserAlignment: '',
      serverAcceptance: '',
      firstDivergenceKnown: false,
    }, {stage: 'Capture', status: 'active'});
    assert(payload.stageConfidence === 0.5, `derived score=${payload.stageConfidence}`);
    const timeline = await store.readTimeline(meta.id);
    const evt = timeline.find(e => e.kind === 'auto_progress');
    assert(Boolean(evt), 'auto_progress event written to timeline');
    assert(
      evt?.payload?.stageConfidence === 0.5 &&
        evt?.payload?.stage === 'Capture',
      `timeline payload=${JSON.stringify(evt?.payload)}`,
    );
  }

  // (11) explicit override is clamped
  {
    const store = new ArtifactStore(path.join(tmp, 'tasks-2'));
    const meta = await store.create({title: 'phase-h-clamp'});
    const {payload: high} = await store.appendAutoProgress(
      meta.id,
      {
        hasTargetRequest: false,
        hasHookEvidence: false,
        hasRebuildBundle: false,
        hasPassingRebuild: false,
        browserAlignment: '',
        serverAcceptance: '',
        firstDivergenceKnown: false,
      },
      {stageConfidence: 5},
    );
    assert(high.stageConfidence === 1, `clamped high=${high.stageConfidence}`);
    const {payload: low} = await store.appendAutoProgress(
      meta.id,
      {
        hasTargetRequest: false,
        hasHookEvidence: false,
        hasRebuildBundle: false,
        hasPassingRebuild: false,
        browserAlignment: '',
        serverAcceptance: '',
        firstDivergenceKnown: false,
      },
      {stageConfidence: -1},
    );
    assert(low.stageConfidence === 0, `clamped low=${low.stageConfidence}`);
  }
} finally {
  rmSync(tmp, {recursive: true, force: true});
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
