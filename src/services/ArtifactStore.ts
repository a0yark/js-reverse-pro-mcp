/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP (MIT):
 *   - src/reverseTask.ts          (task / timeline / evidence layout)
 *   - src/tools/rebuild.ts        (portable bundle assembly helpers)
 */

import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {appendFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_ROOT = path.join(process.cwd(), '.jrmcp', 'tasks');
const EVIDENCE_INLINE_LIMIT = 64 * 1024;

export type PortableArtifactMode = 'pure' | 'rebuild' | 'both';

export interface PortableBundleResult {
  taskId: string;
  taskDir: string;
  generatedFiles: string[];
  modes: PortableArtifactMode[];
}

export interface CompactDeliveryStatus {
  portableJs?: string;
  replayJs?: string;
  generatedFiles: string[];
  updatedAt: string;
}

/**
 * Inputs to {@link calculateStageConfidence}. Mirrors the NoOne-hub
 * ReverseTaskAutoProgress signal bag so that fork wrappers building an
 * `autoProgress` payload can score the current task stage without each
 * caller hand-coding the weights.
 */
export interface StageConfidenceSignals {
  hasTargetRequest: boolean;
  hasHookEvidence: boolean;
  hasRebuildBundle: boolean;
  hasPassingRebuild: boolean;
  browserAlignment: string;
  serverAcceptance: string;
  firstDivergenceKnown: boolean;
}

/**
 * Payload shape emitted by {@link ArtifactStore.appendAutoProgress}. Mirrors
 * the NoOne autoProgress event so downstream consumers can keep parity.
 */
export interface AutoProgressPayload {
  stage?: string;
  status?: string;
  stageConfidence: number;
  signals?: Partial<StageConfidenceSignals>;
  note?: string;
}

export interface TaskMeta {
  id: string;
  title: string;
  target?: string;
  hypothesis?: string;
  createdAt: string;
  updatedAt: string;
  compactDelivery?: CompactDeliveryStatus;
}

export interface TimelineEvent {
  ts: string;
  kind: string;
  payload?: unknown;
  ref?: string;
  source?: string;
}

let storeSingleton: ArtifactStore | undefined;

export class ArtifactStore {
  readonly rootDir: string;

  constructor(rootDir: string = DEFAULT_ROOT) {
    this.rootDir = rootDir;
    if (!existsSync(this.rootDir)) {
      mkdirSync(this.rootDir, {recursive: true});
    }
  }

  async create(meta: Omit<TaskMeta, 'id' | 'createdAt' | 'updatedAt'>): Promise<TaskMeta> {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    const full: TaskMeta = {id, createdAt: now, updatedAt: now, ...meta};
    const dir = this.taskDir(id);
    await mkdir(path.join(dir, 'evidence'), {recursive: true});
    await writeFile(path.join(dir, 'task.json'), JSON.stringify(full, null, 2), 'utf8');
    await writeFile(path.join(dir, 'timeline.jsonl'), '', 'utf8');
    return full;
  }

  async append(taskId: string, event: Omit<TimelineEvent, 'ts'>): Promise<TimelineEvent> {
    const dir = this.taskDir(taskId);
    if (!existsSync(dir)) {
      throw new Error(`Task ${taskId} not found at ${dir}`);
    }
    const full: TimelineEvent = {ts: new Date().toISOString(), ...event};
    await appendFile(path.join(dir, 'timeline.jsonl'), JSON.stringify(full) + '\n', 'utf8');
    await this.touch(taskId);
    return full;
  }

  /**
   * Spec-facing alias used by NoOne-style call sites. Delegates to {@link append}.
   */
  appendTimeline(taskId: string, event: Omit<TimelineEvent, 'ts'>): Promise<TimelineEvent> {
    return this.append(taskId, event);
  }

  async putEvidence(taskId: string, name: string, data: Buffer | string): Promise<string> {
    const dir = this.taskDir(taskId);
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const sha = createHash('sha1').update(buf).digest('hex').slice(0, 12);
    const safe = name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    const filename = `${sha}-${safe}`;
    await writeFile(path.join(dir, 'evidence', filename), buf);
    return `evidence/${filename}`;
  }

  list(): TaskMeta[] {
    if (!existsSync(this.rootDir)) {
      return [];
    }
    return readdirSync(this.rootDir)
      .filter(name => {
        const meta = path.join(this.rootDir, name, 'task.json');
        return existsSync(meta);
      })
      .map(name => {
        const meta = path.join(this.rootDir, name, 'task.json');
        return JSON.parse(readFileSync(meta, 'utf8')) as TaskMeta;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getMeta(taskId: string): Promise<TaskMeta> {
    const meta = path.join(this.taskDir(taskId), 'task.json');
    if (!existsSync(meta)) {
      throw new Error(`Task ${taskId} not found`);
    }
    return JSON.parse(await readFile(meta, 'utf8')) as TaskMeta;
  }

  async readTimeline(taskId: string): Promise<TimelineEvent[]> {
    const file = path.join(this.taskDir(taskId), 'timeline.jsonl');
    if (!existsSync(file)) return [];
    const text = await readFile(file, 'utf8');
    return text
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as TimelineEvent);
  }

  async exportZip(taskId: string, outPath: string): Promise<string> {
    const dir = this.taskDir(taskId);
    if (!existsSync(dir)) {
      throw new Error(`Task ${taskId} not found`);
    }
    // Plain tar.gz fallback to avoid extra deps.
    // We write a deterministic .jrmcp.tgz using node's built-in zlib + a minimal tar.
    // Simpler: pack into a single self-describing JSON bundle (one file, easy to ship).
    const meta = await this.getMeta(taskId);
    const timeline = await this.readTimeline(taskId);
    const evidenceDir = path.join(dir, 'evidence');
    const evidence: Record<string, string> = {};
    if (existsSync(evidenceDir)) {
      for (const f of readdirSync(evidenceDir)) {
        const p = path.join(evidenceDir, f);
        const stat = statSync(p);
        if (stat.size <= 8 * 1024 * 1024) {
          evidence[f] = readFileSync(p).toString('base64');
        }
      }
    }
    const bundle = {
      version: 1,
      meta,
      timeline,
      evidence,
      exportedAt: new Date().toISOString(),
    };
    const text = JSON.stringify(bundle, null, 2);
    await writeFile(outPath, text, 'utf8');
    return outPath;
  }

  /**
   * Emit one or both portable single-file bundles for a task:
   *
   *   - `run/portable.js`  — pure extraction wrapped with PORTABLE_FIXTURES /
   *     PORTABLE_METADATA + a `runPortableFixture()` runner.
   *   - `run/replay.js`    — rebuild replay: inlined env + polyfills + entry
   *     plus an embedded `CAPTURE` constant.
   *
   * Inputs come from existing timeline events and evidence files keyed by
   * conventional `kind` values:
   *
   *   pure_main_source / fixtures / pure_extraction
   *   env_code / polyfills_code / entry_code / capture
   *
   * The newest event of each kind wins. Strings or evidence-file refs are
   * both accepted. If a mode has zero usable inputs, that file is skipped.
   */
  async exportPortableBundle(args: {
    taskId: string;
    artifactMode?: PortableArtifactMode;
  }): Promise<PortableBundleResult> {
    const {taskId} = args;
    const mode: PortableArtifactMode = args.artifactMode ?? 'both';
    const dir = this.taskDir(taskId);
    if (!existsSync(dir)) {
      throw new Error(`Task ${taskId} not found at ${dir}`);
    }
    const timeline = await this.readTimeline(taskId);
    const meta = await this.getMeta(taskId);
    const runDir = path.join(dir, 'run');
    await mkdir(runDir, {recursive: true});

    const generated: string[] = [];
    const usedModes: PortableArtifactMode[] = [];

    if (mode === 'pure' || mode === 'both') {
      const pureMainSource = await this.resolveTextEvent(taskId, timeline, 'pure_main_source');
      const fixtures = await this.resolveJsonEvent(taskId, timeline, 'fixtures');
      if (pureMainSource && fixtures) {
        const pureExtraction = (await this.resolveJsonEvent(
          taskId,
          timeline,
          'pure_extraction',
        )) ?? undefined;
        const source = buildPortablePureSource({
          taskId,
          title: meta.title,
          pureMainSource,
          fixtures,
          pureExtraction,
        });
        const outFile = path.join(runDir, 'portable.js');
        await writeFile(outFile, source, 'utf8');
        generated.push(path.relative(dir, outFile).split(path.sep).join('/'));
        usedModes.push('pure');
      }
    }

    if (mode === 'rebuild' || mode === 'both') {
      const envCode = await this.resolveTextEvent(taskId, timeline, 'env_code');
      const entryCode = await this.resolveTextEvent(taskId, timeline, 'entry_code');
      const capture = await this.resolveJsonEvent(taskId, timeline, 'capture');
      const polyfillsCode =
        (await this.resolveTextEvent(taskId, timeline, 'polyfills_code')) ?? '';
      if (envCode && entryCode && capture) {
        const source = buildPortableReplaySource({
          taskId,
          envCode,
          polyfillsCode,
          entryCode,
          capture,
        });
        const outFile = path.join(runDir, 'replay.js');
        await writeFile(outFile, source, 'utf8');
        generated.push(path.relative(dir, outFile).split(path.sep).join('/'));
        usedModes.push('rebuild');
      }
    }

    if (generated.length > 0) {
      const portableJs = generated.find(f => f.endsWith('portable.js'));
      const replayJs = generated.find(f => f.endsWith('replay.js'));
      await this.persistCompactDeliveryStatus({
        taskId,
        portableJs,
        replayJs,
        generatedFiles: generated,
      });
    }

    return {taskId, taskDir: dir, generatedFiles: generated, modes: usedModes};
  }

  /**
   * Record the compact delivery status for a task after a portable bundle
   * export. Writes a `compact_delivery_ready` timeline event and stamps the
   * persisted task summary's `compactDelivery` field so downstream agents can
   * discover the latest portable.js / replay.js paths via list_tasks without
   * walking the task directory.
   */
  async persistCompactDeliveryStatus(args: {
    taskId: string;
    portableJs?: string;
    replayJs?: string;
    generatedFiles: string[];
  }): Promise<CompactDeliveryStatus> {
    const {taskId, portableJs, replayJs, generatedFiles} = args;
    const status: CompactDeliveryStatus = {
      portableJs,
      replayJs,
      generatedFiles,
      updatedAt: new Date().toISOString(),
    };
    await this.appendTimeline(taskId, {
      kind: 'compact_delivery_ready',
      payload: status,
      source: 'persistCompactDeliveryStatus',
    });
    const metaPath = path.join(this.taskDir(taskId), 'task.json');
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(await readFile(metaPath, 'utf8')) as TaskMeta;
        meta.compactDelivery = status;
        meta.updatedAt = status.updatedAt;
        await writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
      } catch {
        // Best-effort; do not fail the export on metadata write error.
      }
    }
    return status;
  }

  /**
   * Append an `auto_progress` timeline event with a derived `stageConfidence`
   * score (0..1) computed from the supplied signal bag. The score uses the
   * same weights as NoOne-hub's ReverseTaskAutoProgress so the fork's
   * confidence numbers stay comparable across deployments. The caller may
   * override the derived score by passing an explicit `payload.stageConfidence`.
   */
  async appendAutoProgress(
    taskId: string,
    signals: StageConfidenceSignals,
    payload: Omit<AutoProgressPayload, 'stageConfidence'> & {
      stageConfidence?: number;
    } = {},
  ): Promise<{event: TimelineEvent; payload: AutoProgressPayload}> {
    const stageConfidence =
      typeof payload.stageConfidence === 'number'
        ? Math.min(1, Math.max(0, payload.stageConfidence))
        : calculateStageConfidence(signals);
    const full: AutoProgressPayload = {
      ...payload,
      stageConfidence,
      signals: payload.signals ?? signals,
    };
    const event = await this.append(taskId, {
      kind: 'auto_progress',
      payload: full,
      source: 'appendAutoProgress',
    });
    return {event, payload: full};
  }

  /**
   * Heuristic used by auto-emit code paths: returns true if the timeline
   * carries at least one event that looks like rebuild-capture material
   * (capture / hook_data / request / network_export). Lets callers decide
   * whether to spend cycles assembling a portable replay bundle.
   */
  async hasCaptureStyleFixtures(taskId: string): Promise<boolean> {
    const events = await this.readTimeline(taskId);
    return events.some(e => CAPTURE_STYLE_KIND.test(e.kind));
  }

  taskDir(taskId: string): string {
    return path.join(this.rootDir, taskId);
  }

  private async resolveTextEvent(
    taskId: string,
    timeline: TimelineEvent[],
    kind: string,
  ): Promise<string | undefined> {
    const ev = lastEventOfKind(timeline, kind);
    if (!ev) return undefined;
    if (typeof ev.payload === 'string') return ev.payload;
    if (ev.ref) {
      const file = path.join(this.taskDir(taskId), ev.ref);
      if (existsSync(file)) {
        return readFile(file, 'utf8');
      }
    }
    if (ev.payload !== undefined) return JSON.stringify(ev.payload);
    return undefined;
  }

  private async resolveJsonEvent(
    taskId: string,
    timeline: TimelineEvent[],
    kind: string,
  ): Promise<Record<string, unknown> | undefined> {
    const ev = lastEventOfKind(timeline, kind);
    if (!ev) return undefined;
    if (ev.payload && typeof ev.payload === 'object') {
      return ev.payload as Record<string, unknown>;
    }
    if (typeof ev.payload === 'string') {
      try {
        return JSON.parse(ev.payload) as Record<string, unknown>;
      } catch {
        return {value: ev.payload};
      }
    }
    if (ev.ref) {
      const file = path.join(this.taskDir(taskId), ev.ref);
      if (existsSync(file)) {
        try {
          return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  isInline(size: number): boolean {
    return size <= EVIDENCE_INLINE_LIMIT;
  }

  private async touch(taskId: string): Promise<void> {
    const metaPath = path.join(this.taskDir(taskId), 'task.json');
    if (!existsSync(metaPath)) return;
    try {
      const meta = JSON.parse(await readFile(metaPath, 'utf8')) as TaskMeta;
      meta.updatedAt = new Date().toISOString();
      await writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
    } catch {
      // Best-effort; do not fail evidence append on metadata write error.
    }
  }
}

const CAPTURE_STYLE_KIND = /(^|_)(capture|hook_data|request|network_export)(_|$)/i;

/**
 * Score the current reverse-task stage on a 0..1 confidence axis. The weights
 * are ported verbatim from NoOne-hub/JSReverser-MCP's
 * src/reverse/ReverseTaskAutoProgress.ts so emitted numbers stay comparable
 * between deployments. Returns 1 only when local rebuild, browser alignment,
 * and server acceptance are all `'pass'`.
 */
export function calculateStageConfidence(
  signals: StageConfidenceSignals,
): number {
  if (
    signals.hasPassingRebuild &&
    signals.browserAlignment === 'pass' &&
    signals.serverAcceptance === 'pass'
  ) {
    return 1;
  }
  let score = 0.35;
  if (signals.hasTargetRequest) score += 0.15;
  if (signals.hasHookEvidence) score += 0.2;
  if (signals.hasRebuildBundle) score += 0.15;
  if (signals.firstDivergenceKnown) score += 0.05;
  if (signals.hasPassingRebuild) score += 0.1;
  if (signals.browserAlignment === 'pass') score += 0.1;
  if (signals.serverAcceptance === 'pass') score += 0.1;
  return Math.min(1, Number(score.toFixed(2)));
}

function lastEventOfKind(
  timeline: TimelineEvent[],
  kind: string,
): TimelineEvent | undefined {
  for (let i = timeline.length - 1; i >= 0; i--) {
    if (timeline[i].kind === kind) return timeline[i];
  }
  return undefined;
}

function stripRelativeImports(source: string): string {
  return source
    .split('\n')
    .filter(line => !line.trim().startsWith('import "./'))
    .join('\n')
    .trim();
}

function buildPortablePureSource(args: {
  taskId: string;
  title: string;
  pureMainSource: string;
  fixtures: Record<string, unknown>;
  pureExtraction?: Record<string, unknown>;
}): string {
  const samples = (args.fixtures.samples as Array<Record<string, unknown>> | undefined) ?? [];
  const firstCaseId = samples[0] ? (samples[0].caseId as string | undefined) : undefined;
  const fallbackCase = firstCaseId ?? 'fixture-001';
  const metadata = {
    taskId: args.taskId,
    title: args.title,
    stage: args.pureExtraction?.stage ?? 'PureExtraction',
    goalMode:
      args.pureExtraction?.goalMode ??
      args.fixtures.goalMode ??
      'pure-draft',
    mainFunction:
      args.pureExtraction?.mainFunction ??
      args.fixtures.mainFunction ??
      'main',
  };
  return `/**
 * Portable pure bundle generated by export_portable_bundle.
 * Task: ${args.taskId}
 */

${args.pureMainSource.trim()}

export const PORTABLE_FIXTURES = ${JSON.stringify(args.fixtures, null, 2)};
export const PORTABLE_METADATA = ${JSON.stringify(metadata, null, 2)};

export function runPortableFixture(caseId = ${JSON.stringify(fallbackCase)}) {
  const fixture = PORTABLE_FIXTURES.samples?.find?.((item) => item.caseId === caseId) ?? PORTABLE_FIXTURES.samples?.[0];
  if (!fixture) {
    throw new Error('No fixture sample available in portable bundle');
  }
  if (typeof runFixture !== 'function') {
    throw new Error('Pure bundle does not expose a runFixture() entry point');
  }
  return runFixture(fixture);
}

if (import.meta.url === \`file://\${process.argv[1]}\`) {
  const caseId = process.argv[2];
  const result = runPortableFixture(caseId);
  console.log(JSON.stringify({ok: true, portable: true, result}, null, 2));
}
`;
}

function buildPortableReplaySource(args: {
  taskId: string;
  envCode: string;
  polyfillsCode: string;
  entryCode: string;
  capture: Record<string, unknown>;
}): string {
  return `/**
 * Portable rebuild replay generated by export_portable_bundle.
 * Task: ${args.taskId}
 */

export const CAPTURE = ${JSON.stringify(args.capture, null, 2)};

// ===== env.js =====
${args.envCode.trim()}

// ===== polyfills.js =====
${args.polyfillsCode.trim()}

// ===== entry.js =====
${stripRelativeImports(args.entryCode)}
`;
}

export function getArtifactStore(rootDir?: string): ArtifactStore {
  if (!storeSingleton || (rootDir && rootDir !== storeSingleton.rootDir)) {
    storeSingleton = new ArtifactStore(rootDir);
  }
  return storeSingleton;
}

export function setArtifactStoreRoot(rootDir: string): void {
  storeSingleton = new ArtifactStore(rootDir);
}
