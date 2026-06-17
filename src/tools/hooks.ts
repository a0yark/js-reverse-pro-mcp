/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP src/hookFramework.ts (MIT).
 */

import {getHookManager} from '../services/HookManager.js';
import {zod} from '../third_party/index.js';

import {ToolCategory} from './categories.js';
import {defineTool} from './ToolDefinition.js';

const TEMPLATE_ENUM = ['function', 'crypto', 'network', 'encoding', 'storage'] as const;

export const createHook = defineTool({
  name: 'create_hook',
  description:
    'Create a hook record from a built-in template (function/crypto/network/encoding/storage). Returns a hookId. Does NOT inject. Use inject_hook to actually attach to the page.',
  annotations: {
    title: 'Create Hook',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    template: zod
      .enum(TEMPLATE_ENUM)
      .describe(
        'Built-in template name. "function" wraps any global by dotted path; "crypto" hooks CryptoJS/WebCrypto/JSEncrypt; "network" hooks XHR/fetch/WebSocket; "encoding" hooks btoa/atob/TextEncoder/TextDecoder; "storage" hooks localStorage/sessionStorage.',
      ),
    name: zod
      .string()
      .optional()
      .describe('Optional friendly name for logs.'),
    params: zod
      .record(zod.unknown())
      .optional()
      .describe(
        'Template params (see hook source). For "function": {path, captureArgs, captureReturn, captureStack, argLimit, alias}. For "network": {xhr, fetch, websocket, urlPattern, bodyLimit, captureStack}. For "crypto": {cryptojs, webcrypto, jsencrypt, argLimit}. For "encoding": {btoa, atob, textEncoder, textDecoder, json, argLimit}. For "storage": {localStorage, sessionStorage, cookie, includeReads, argLimit} — note `cookie` defaults OFF for stealth.',
      ),
  },
  handler: async (request, response) => {
    const mgr = getHookManager();
    const record = mgr.create({
      template: request.params.template,
      name: request.params.name,
      params: (request.params.params ?? {}) as Record<string, unknown>,
    });
    response.appendResponseLine(`Hook created: ${record.hookId}`);
    response.appendResponseLine(`Name: ${record.name}`);
    response.appendResponseLine(`Template: ${record.template}`);
    response.appendResponseLine(
      `Params: ${JSON.stringify(record.params)}`,
    );
    response.appendResponseLine(
      `Source size: ${record.source.length} chars. Use inject_hook(${record.hookId}) to attach.`,
    );
  },
});

export const injectHook = defineTool({
  name: 'inject_hook',
  description:
    'Inject a previously created hook into the current page using CDP Page.addScriptToEvaluateOnNewDocument (runs before any page script on every load). Also evaluates immediately into the current document so the hook takes effect without reload — but re-injecting on the same loaded page nests the wrap; reload or call clear_hook first.',
  annotations: {
    title: 'Inject Hook',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    hookId: zod.string().describe('Hook ID returned by create_hook.'),
    alsoApplyNow: zod
      .boolean()
      .optional()
      .describe(
        'If true (default), evaluate the hook into the current document immediately. Set false to only register for future navigations.',
      ),
  },
  handler: async (request, response, context) => {
    const mgr = getHookManager();
    const result = await mgr.inject(
      request.params.hookId,
      context,
      {alsoApplyNow: request.params.alsoApplyNow},
    );
    const record = mgr.get(request.params.hookId);
    response.appendResponseLine(`Hook injected: ${request.params.hookId}`);
    response.appendResponseLine(`CDP script id: ${result.cdpScriptId}`);
    if (record?.pageUrlOnInject) {
      response.appendResponseLine(`Source page: ${record.pageUrlOnInject}`);
    }
    response.appendResponseLine(
      'Trigger the target action in the page, then call get_hook_data to read captured events.',
    );
  },
});

export const getHookData = defineTool({
  name: 'get_hook_data',
  description:
    'Read events captured by a hook. Drains the page-side stealth-shim sink (Symbol-keyed globalThis array) via CDP Runtime.evaluate, then dispatches into per-hook ring buffers and returns the requested slice.',
  annotations: {
    title: 'Get Hook Data',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    hookId: zod.string().describe('Hook ID.'),
    sinceTs: zod
      .number()
      .optional()
      .describe(
        'Return only events with ts > sinceTs (epoch ms). Use the latest ts from prior call to paginate.',
      ),
    limit: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('Cap returned events; takes the most recent.'),
  },
  handler: async (request, response, context) => {
    const mgr = getHookManager();
    const record = mgr.get(request.params.hookId);
    if (!record) {
      response.appendResponseLine(`Hook ${request.params.hookId} not found.`);
      return;
    }
    const events = await mgr.getData(request.params.hookId, context, {
      sinceTs: request.params.sinceTs,
      limit: request.params.limit,
    });
    response.appendResponseLine(
      `Hook ${record.hookId} (${record.template}): ${events.length} event(s) [buffer total: ${mgr.bufferSizeFor(record.hookId)}]`,
    );
    if (!events.length) {
      response.appendResponseLine(
        '(No events yet. Trigger the target action in the page, or check that inject_hook was called and the page reloaded if needed.)',
      );
      return;
    }
    response.appendResponseLine('```json');
    response.appendResponseLine(JSON.stringify(events, null, 2));
    response.appendResponseLine('```');
  },
});

export const listHooks = defineTool({
  name: 'list_hooks',
  description: 'List all hooks created in this session, with template, name, injection status, and buffer size.',
  annotations: {
    title: 'List Hooks',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {},
  handler: async (_request, response) => {
    const mgr = getHookManager();
    const list = mgr.list();
    if (!list.length) {
      response.appendResponseLine(
        'No hooks. Use create_hook(template=...) to make one.',
      );
      return;
    }
    response.appendResponseLine(`Hooks (${list.length}):`);
    for (const h of list) {
      response.appendResponseLine(
        `  ${h.hookId}  [${h.template}]  ${h.name}  ${h.cdpScriptId ? 'INJECTED' : 'idle'}  buf=${mgr.bufferSizeFor(h.hookId)}`,
      );
    }
  },
});

export const clearHook = defineTool({
  name: 'clear_hook',
  description:
    'Remove a hook. By default removes the CDP init script (so future navigations will not re-inject) but keeps the captured event buffer for analysis. Use purgeBuffer:true to wipe the buffer too, and deleteHook:true to fully forget the hook record.',
  annotations: {
    title: 'Clear Hook',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    hookId: zod.string().describe('Hook ID to clear.'),
    purgeBuffer: zod
      .boolean()
      .optional()
      .describe('Wipe captured events (default false).'),
    deleteHook: zod
      .boolean()
      .optional()
      .describe(
        'Forget the hook record entirely (default false). Implies purgeBuffer.',
      ),
  },
  handler: async (request, response, context) => {
    const mgr = getHookManager();
    const {hookId, purgeBuffer, deleteHook} = request.params;
    if (!mgr.get(hookId)) {
      response.appendResponseLine(`Hook ${hookId} not found.`);
      return;
    }
    await mgr.clearInjected(hookId, context, {
      purgeBuffer: purgeBuffer || deleteHook,
    });
    if (deleteHook) {
      mgr.delete(hookId);
      response.appendResponseLine(`Hook ${hookId} deleted.`);
    } else {
      response.appendResponseLine(
        `Hook ${hookId} de-injected. Wrappers in current page persist until next navigation.`,
      );
      if (purgeBuffer)
        response.appendResponseLine('Buffer purged.');
    }
  },
});
