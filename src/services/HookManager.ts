/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP src/hookFramework.ts (MIT).
 *
 * Stealth-aware hook framework.
 *
 * Inject path: CDP Page.addScriptToEvaluateOnNewDocument (same channel as
 * inject_before_load — the only stealth-safe injection on Patchright).
 *
 * Data sink: Symbol-keyed `globalThis` array populated by an injected stealth
 * shim (see hooks/stealth-shim.ts). Drained via CDP Runtime.evaluate. Reasons
 * we abandoned the original console.debug sink:
 *   - Playwright `page.on('console')` is unreliable across navigations under
 *     this MCP server's ConsoleCollector lifecycle (events captured during
 *     initial load only).
 *   - console.debug as a sink also gets captured into the user-facing
 *     console feed, polluting list_console_messages.
 *
 * The shim also patches Function.prototype.toString so that anti-bot calls
 * to `Function.prototype.toString.call(fetch)` see the original native
 * source instead of our wrapper code. Patched toString is itself
 * self-cloaking via the same wrapMap (turtles all the way down).
 */

import {DRAIN_EXPRESSION, STEALTH_SHIM_SOURCE} from '../hooks/stealth-shim.js';
import type {Context} from '../tools/ToolDefinition.js';

export interface HookSpec {
  name?: string;
  template: string;
  params?: Record<string, unknown>;
}

export interface HookRecord {
  hookId: string;
  name: string;
  template: string;
  params: Record<string, unknown>;
  source: string;
  createdAt: string;
  injectedAt?: string;
  cdpScriptId?: string;
  pageUrlOnInject?: string;
}

export interface HookEvent {
  ts: number;
  hookId: string;
  payload: unknown;
}

type TemplateRenderer = (hookId: string, params: Record<string, unknown>) => string;

class RingBuffer<T> {
  private items: T[] = [];
  constructor(private cap: number) {}
  push(it: T): void {
    if (this.items.length >= this.cap) {
      this.items.shift();
    }
    this.items.push(it);
  }
  list(): T[] {
    return [...this.items];
  }
  clear(): void {
    this.items = [];
  }
  size(): number {
    return this.items.length;
  }
}

let managerSingleton: HookManager | undefined;

export class HookManager {
  private hooks = new Map<string, HookRecord>();
  private buffers = new Map<string, RingBuffer<HookEvent>>();
  private templates = new Map<string, TemplateRenderer>();
  // Whether the stealth shim has been registered as an init script for the
  // current page session (shim is idempotent on the page side, but we still
  // avoid duplicating CDP scripts).
  private shimCdpScriptId: string | undefined;

  constructor(private bufferSize: number) {}

  registerTemplate(name: string, renderer: TemplateRenderer): void {
    this.templates.set(name, renderer);
  }

  listTemplates(): string[] {
    return [...this.templates.keys()];
  }

  create(spec: HookSpec): HookRecord {
    const renderer = this.templates.get(spec.template);
    if (!renderer) {
      throw new Error(
        `Unknown template "${spec.template}". Available: ${this.listTemplates().join(', ')}`,
      );
    }
    const hookId = `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const params = spec.params ?? {};
    const source = wrapTemplateBody(hookId, renderer(hookId, params));
    const record: HookRecord = {
      hookId,
      name: spec.name ?? `${spec.template}-${hookId.slice(2, 8)}`,
      template: spec.template,
      params,
      source,
      createdAt: new Date().toISOString(),
    };
    this.hooks.set(hookId, record);
    this.buffers.set(hookId, new RingBuffer(this.bufferSize));
    return record;
  }

  get(hookId: string): HookRecord | undefined {
    return this.hooks.get(hookId);
  }

  list(): HookRecord[] {
    return [...this.hooks.values()];
  }

  /**
   * Inject the hook into the page lifecycle.
   *   1. Ensure the stealth shim is registered as an init script (once per
   *      session). The shim sets up the Symbol-keyed sink and the
   *      Function.prototype.toString patch.
   *   2. Register the hook body as an init script (so future navigations
   *      auto-apply).
   *   3. Optionally evaluate both shim+body into the current page so the
   *      hook takes effect immediately.
   */
  async inject(
    hookId: string,
    context: Context,
    opts: {alsoApplyNow?: boolean} = {},
  ): Promise<{cdpScriptId: string}> {
    const record = this.requireHook(hookId);
    const debuggerCtx = context.debuggerContext;
    const client = debuggerCtx.getClient();
    if (!client) {
      throw new Error(
        'Debugger client not available. Select a page first (the debugger is initialized on first non-navigation tool).',
      );
    }
    await client.send('Page.enable');

    // Step 1: register the stealth shim once.
    if (!this.shimCdpScriptId) {
      const shimResult = (await client.send('Page.addScriptToEvaluateOnNewDocument', {
        source: STEALTH_SHIM_SOURCE,
      })) as {identifier: string};
      this.shimCdpScriptId = shimResult.identifier;
      context.trackInjectedScript(shimResult.identifier, STEALTH_SHIM_SOURCE);
    }

    // Step 2: register the hook body.
    const result = (await client.send('Page.addScriptToEvaluateOnNewDocument', {
      source: record.source,
    })) as {identifier: string};
    context.trackInjectedScript(result.identifier, record.source);
    record.cdpScriptId = result.identifier;
    record.injectedAt = new Date().toISOString();
    record.pageUrlOnInject = context.getSelectedPage().url();

    // Step 3: apply now (shim first, then body) if requested.
    if (opts.alsoApplyNow !== false) {
      try {
        await client.send('Runtime.evaluate', {
          expression: STEALTH_SHIM_SOURCE,
          awaitPromise: false,
        });
        await client.send('Runtime.evaluate', {
          expression: record.source,
          awaitPromise: false,
        });
      } catch (err) {
        // Evaluating may fail on chrome:// or about:blank with restrictive
        // CSPs; future navigations still get the hook via init script.
        console.error(
          `[HookManager] alsoApplyNow evaluate failed for ${hookId}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    return {cdpScriptId: result.identifier};
  }

  /**
   * Drain the page-side sink and dispatch into per-hook ring buffers. Called
   * by getData and clearInjected. Idempotent — called multiple times in a
   * row will simply find the sink empty.
   */
  private async drain(context: Context): Promise<number> {
    const client = context.debuggerContext.getClient();
    if (!client) return 0;
    let raw: string;
    try {
      const r = (await client.send('Runtime.evaluate', {
        expression: DRAIN_EXPRESSION,
        returnByValue: true,
      })) as {result: {value?: string}};
      raw = (r.result?.value as string) ?? '[]';
    } catch {
      return 0;
    }
    let events: HookEvent[];
    try {
      events = JSON.parse(raw) as HookEvent[];
    } catch {
      return 0;
    }
    let dispatched = 0;
    for (const ev of events) {
      const buf = this.buffers.get(ev.hookId);
      if (!buf) continue;
      buf.push(ev);
      dispatched++;
    }
    return dispatched;
  }

  /**
   * Remove the CDP-registered init script for a hook (future navigations will
   * not re-inject). The currently loaded page's wrappers remain in place
   * until next navigation. Buffer is preserved unless `purgeBuffer` is true.
   */
  async clearInjected(
    hookId: string,
    context: Context,
    opts: {purgeBuffer?: boolean} = {},
  ): Promise<void> {
    // Drain any pending events first so the user can still call get_hook_data
    // after clear (unless purgeBuffer).
    await this.drain(context);

    const record = this.requireHook(hookId);
    if (record.cdpScriptId) {
      const client = context.debuggerContext.getClient();
      if (client) {
        try {
          await client.send('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: record.cdpScriptId,
          });
        } catch {
          // Page may already be gone; ignore.
        }
        context.untrackInjectedScript(record.cdpScriptId);
      }
      record.cdpScriptId = undefined;
      record.injectedAt = undefined;
    }
    if (opts.purgeBuffer) {
      this.buffers.get(hookId)?.clear();
    }
  }

  delete(hookId: string): void {
    this.hooks.delete(hookId);
    this.buffers.delete(hookId);
  }

  async getData(
    hookId: string,
    context: Context,
    opts: {sinceTs?: number; limit?: number} = {},
  ): Promise<HookEvent[]> {
    // Drain page-side sink before returning.
    await this.drain(context);

    const buf = this.buffers.get(hookId);
    if (!buf) return [];
    let items = buf.list();
    if (opts.sinceTs !== undefined) {
      const sinceTs = opts.sinceTs;
      items = items.filter(e => e.ts > sinceTs);
    }
    if (opts.limit !== undefined && items.length > opts.limit) {
      items = items.slice(items.length - opts.limit);
    }
    return items;
  }

  bufferSizeFor(hookId: string): number {
    return this.buffers.get(hookId)?.size() ?? 0;
  }

  /**
   * Reset shim registration state — used when the underlying browser context
   * changes (e.g. after a full restart). Page-side state resets naturally on
   * navigation; we only need to forget our CDP script identifier.
   */
  resetShimRegistration(): void {
    this.shimCdpScriptId = undefined;
  }

  private requireHook(hookId: string): HookRecord {
    const r = this.hooks.get(hookId);
    if (!r) throw new Error(`Hook ${hookId} not found`);
    return r;
  }
}

/**
 * Wrap user-template body with the standard helper-binding shell. Helpers
 * are pulled from the page-side stealth shim via Symbol.for('__jr_helpers').
 */
function wrapTemplateBody(hookId: string, body: string): string {
  return `(function(){
  var __H = globalThis[Symbol.for('__jr_helpers')];
  if (!__H) {
    // Shim not installed yet (race) — silently skip; this hook will activate
    // on the next navigation after the shim init script runs.
    return;
  }
  var __jr_hookId = ${JSON.stringify(hookId)};
  function __jr_emit(payload) { __H.emit(__jr_hookId, payload); }
  var __jr_pasteToString = __H.pasteToString;
  var __jr_resolvePath = __H.resolvePath;
  var __jr_safeStringify = __H.safeStringify;
  try {
    ${body}
  } catch (e) {
    try { __jr_emit({event: 'hook_setup_error', error: String(e && e.message || e)}); } catch (e2) {}
  }
})();`;
}

export function getHookManager(bufferSize?: number): HookManager {
  if (!managerSingleton) {
    managerSingleton = new HookManager(bufferSize ?? 1000);
    void registerBuiltinTemplates(managerSingleton);
  }
  return managerSingleton;
}

async function registerBuiltinTemplates(manager: HookManager): Promise<void> {
  const {functionTemplate} = await import('../hooks/function.js');
  const {cryptoTemplate} = await import('../hooks/crypto.js');
  const {networkTemplate} = await import('../hooks/network.js');
  const {encodingTemplate} = await import('../hooks/encoding.js');
  const {storageTemplate} = await import('../hooks/storage.js');
  manager.registerTemplate('function', functionTemplate);
  manager.registerTemplate('crypto', cryptoTemplate);
  manager.registerTemplate('network', networkTemplate);
  manager.registerTemplate('encoding', encodingTemplate);
  manager.registerTemplate('storage', storageTemplate);
}
