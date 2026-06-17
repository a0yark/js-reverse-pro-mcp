/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP (MIT):
 *   - src/reverseTask.ts          (task / timeline / evidence layout)
 *   - src/tools/rebuild.ts        (export_portable_bundle + auto-emit)
 */

import path from 'node:path';

import {getArtifactStore} from '../services/ArtifactStore.js';
import {zod} from '../third_party/index.js';

import {ToolCategory} from './categories.js';
import {defineTool} from './ToolDefinition.js';

export const startReverseTask = defineTool({
  name: 'start_reverse_task',
  description:
    'Start a new reverse engineering task. Creates a task directory under .jrmcp/tasks/<id> with task.json + timeline.jsonl. Returns the task ID. Use record_evidence to log findings during the task.',
  annotations: {
    title: 'Start Reverse Task',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    title: zod.string().describe('Short task title, e.g. "JD h5st parameter chain".'),
    target: zod
      .string()
      .optional()
      .describe('Target URL or service for this reverse task.'),
    hypothesis: zod
      .string()
      .optional()
      .describe('Initial hypothesis or what you expect to find.'),
  },
  handler: async (request, response) => {
    const store = getArtifactStore();
    const meta = await store.create({
      title: request.params.title,
      target: request.params.target,
      hypothesis: request.params.hypothesis,
    });
    response.appendResponseLine(`Task created: ${meta.id}`);
    response.appendResponseLine(`Title: ${meta.title}`);
    if (meta.target) response.appendResponseLine(`Target: ${meta.target}`);
    response.appendResponseLine(`Directory: ${store.taskDir(meta.id)}`);
    response.appendResponseLine(
      'Use record_evidence to append observations to this task.',
    );
  },
});

export const recordEvidence = defineTool({
  name: 'record_evidence',
  description:
    'Append an evidence entry (observation, hook record, request, decompiled snippet, etc.) to a reverse task timeline. Large payloads (>64KB) are saved as separate evidence files.',
  annotations: {
    title: 'Record Evidence',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    taskId: zod.string().describe('Target task ID returned by start_reverse_task.'),
    kind: zod
      .string()
      .describe(
        'Evidence kind, e.g. "observation", "hook_data", "request", "decompiled", "param_chain".',
      ),
    payload: zod
      .unknown()
      .describe('JSON-serializable payload. Strings >64KB are stored as evidence files.'),
    source: zod
      .string()
      .optional()
      .describe('Optional source label (tool/file/url) for traceability.'),
    saveAs: zod
      .string()
      .optional()
      .describe(
        'Force save payload as an evidence file with this name (regardless of size).',
      ),
  },
  handler: async (request, response) => {
    const store = getArtifactStore();
    const {taskId, kind, payload, source, saveAs} = request.params;

    let toStore: Omit<Parameters<typeof store.append>[1], 'ts'> = {
      kind,
      payload,
      source,
    };

    if (saveAs || (typeof payload === 'string' && payload.length > 64 * 1024)) {
      const buf = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const ref = await store.putEvidence(
        taskId,
        saveAs ?? `${kind}-${Date.now()}.txt`,
        buf,
      );
      toStore = {kind, source, ref};
    }

    const ev = await store.append(taskId, toStore);
    response.appendResponseLine(`Evidence appended to ${taskId}.`);
    response.appendResponseLine(`Timestamp: ${ev.ts}`);
    response.appendResponseLine(`Kind: ${ev.kind}`);
    if (ev.ref) response.appendResponseLine(`Stored as evidence file: ${ev.ref}`);
  },
});

export const exportReplayBundle = defineTool({
  name: 'export_replay_bundle',
  description:
    'Export a self-contained .jrmcp.json bundle for a reverse task (meta + timeline + base64-encoded evidence files). Useful for sharing or archiving findings.',
  annotations: {
    title: 'Export Replay Bundle',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    taskId: zod.string().describe('Task ID to export.'),
    outPath: zod
      .string()
      .optional()
      .describe(
        'Absolute or cwd-relative path to write the bundle. Defaults to <taskDir>/replay.jrmcp.json.',
      ),
  },
  handler: async (request, response) => {
    const store = getArtifactStore();
    const {taskId, outPath} = request.params;
    const dest = outPath
      ? path.resolve(outPath)
      : path.join(store.taskDir(taskId), 'replay.jrmcp.json');
    const written = await store.exportZip(taskId, dest);
    response.appendResponseLine(`Bundle written to: ${written}`);

    // Auto-emit portable rebuild bundle when the task has capture-style
    // evidence, mirroring NoOne c38f300 behavior so the two delivery formats
    // stay in sync without an extra round-trip from the agent.
    if (await store.hasCaptureStyleFixtures(taskId)) {
      try {
        const portable = await store.exportPortableBundle({
          taskId,
          artifactMode: 'rebuild',
        });
        if (portable.generatedFiles.length > 0) {
          await store.appendTimeline(taskId, {
            kind: 'portable_bundle_exported',
            payload: {
              trigger: 'export_replay_bundle',
              artifactMode: 'rebuild',
              files: portable.generatedFiles,
            },
            source: 'export_replay_bundle',
          });
          for (const file of portable.generatedFiles) {
            response.appendResponseLine(`Portable bundle: ${file}`);
          }
        }
      } catch (err) {
        response.appendResponseLine(
          `Portable bundle skipped: ${(err as Error).message}`,
        );
      }
    }
  },
});

export const exportPortableBundle = defineTool({
  name: 'export_portable_bundle',
  description:
    'Collapse a reverse task\'s artifacts into portable single-file outputs: run/portable.js (pure extraction) and/or run/replay.js (rebuild capture). Inputs come from timeline events with kinds pure_main_source / fixtures / pure_extraction (pure) and env_code / polyfills_code / entry_code / capture (rebuild).',
  annotations: {
    title: 'Export Portable Bundle',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    taskId: zod.string().describe('Task ID to export.'),
    artifactMode: zod
      .enum(['pure', 'rebuild', 'both'])
      .optional()
      .describe(
        'Which portable artifact to emit. Defaults to "both"; "rebuild" matches the auto-emit path triggered after export_replay_bundle.',
      ),
  },
  handler: async (request, response) => {
    const store = getArtifactStore();
    const {taskId, artifactMode} = request.params;
    const result = await store.exportPortableBundle({taskId, artifactMode});
    if (result.generatedFiles.length === 0) {
      response.appendResponseLine(
        `No portable bundle generated for ${taskId} (no matching evidence found).`,
      );
      response.appendResponseLine(
        'Record evidence with kinds pure_main_source / fixtures (pure) or env_code / entry_code / capture (rebuild) first.',
      );
      return;
    }
    await store.appendTimeline(taskId, {
      kind: 'portable_bundle_exported',
      payload: {
        trigger: 'export_portable_bundle',
        artifactMode: artifactMode ?? 'both',
        files: result.generatedFiles,
      },
      source: 'export_portable_bundle',
    });
    response.appendResponseLine(`Task: ${taskId}`);
    response.appendResponseLine(`Directory: ${result.taskDir}`);
    response.appendResponseLine(`Modes emitted: ${result.modes.join(', ') || '(none)'}`);
    for (const file of result.generatedFiles) {
      response.appendResponseLine(`Generated: ${file}`);
    }
  },
});

export const listTasks = defineTool({
  name: 'list_tasks',
  description: 'List all reverse engineering tasks under the current artifacts root.',
  annotations: {
    title: 'List Tasks',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {},
  handler: async (_request, response) => {
    const store = getArtifactStore();
    const tasks = store.list();
    if (!tasks.length) {
      response.appendResponseLine(
        `No tasks found under ${store.rootDir}. Use start_reverse_task to create one.`,
      );
      return;
    }
    response.appendResponseLine(`Tasks (${tasks.length}) at ${store.rootDir}:`);
    for (const t of tasks) {
      const target = t.target ? ` — ${t.target}` : '';
      response.appendResponseLine(`  ${t.id}  ${t.title}${target}  (${t.createdAt})`);
      const compactDelivery = t.compactDelivery;
      if (compactDelivery) {
        if (compactDelivery.portableJs) {
          response.appendResponseLine(
            `    compactDelivery.portableJs: ${compactDelivery.portableJs}`,
          );
        }
        if (compactDelivery.replayJs) {
          response.appendResponseLine(
            `    compactDelivery.replayJs: ${compactDelivery.replayJs}`,
          );
        }
      }
    }
  },
});
