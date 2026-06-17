/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted from NoOne-hub/JSReverser-MCP src/sessionState.ts (MIT)
 */

import {getSessionStateStore} from '../services/SessionStateStore.js';
import {zod} from '../third_party/index.js';

import {ToolCategory} from './categories.js';
import {defineTool} from './ToolDefinition.js';

export const saveSessionState = defineTool({
  name: 'save_session_state',
  description:
    'Capture the current browser context (cookies + localStorage + sessionStorage for all open origins) into an in-memory snapshot. Use dump_session_state to persist to disk.',
  annotations: {
    title: 'Save Session State',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    name: zod
      .string()
      .describe('Snapshot name. Subsequent save with the same name overwrites.'),
    ttlMs: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('Snapshot TTL in milliseconds (default 30 minutes).'),
  },
  handler: async (request, response, context) => {
    const store = getSessionStateStore();
    const page = context.getSelectedPage();
    const ctx = page.context();
    const snap = await store.save(request.params.name, ctx, page, request.params.ttlMs);
    response.appendResponseLine(`Snapshot "${request.params.name}" saved.`);
    response.appendResponseLine(`Cookies: ${snap.cookies.length}`);
    response.appendResponseLine(`Origins: ${snap.origins.length}`);
    if (snap.url) response.appendResponseLine(`Source page: ${snap.url}`);
  },
});

export const restoreSessionState = defineTool({
  name: 'restore_session_state',
  description:
    'Restore a previously saved session snapshot into the current browser context. Cookies are added via context.addCookies; localStorage/sessionStorage are written by visiting each origin in a scratch page.',
  annotations: {
    title: 'Restore Session State',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    name: zod.string().describe('Snapshot name to restore.'),
  },
  handler: async (request, response, context) => {
    const store = getSessionStateStore();
    const snapshot = store.load(request.params.name);
    if (!snapshot) {
      response.appendResponseLine(
        `Snapshot "${request.params.name}" not found or expired.`,
      );
      return;
    }
    const page = context.getSelectedPage();
    const ctx = page.context();
    const result = await store.restore(snapshot, ctx, page);
    response.appendResponseLine(`Restored snapshot "${request.params.name}".`);
    response.appendResponseLine(`Cookies added: ${result.cookiesAdded}`);
    response.appendResponseLine(`Origins restored: ${result.originsRestored}`);
  },
});

export const dumpSessionState = defineTool({
  name: 'dump_session_state',
  description:
    'Persist an in-memory session snapshot to disk. If encryptionKey is provided, encrypts with AES-256-GCM (scrypt-derived key).',
  annotations: {
    title: 'Dump Session State',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    name: zod.string().describe('Snapshot name to persist.'),
    filePath: zod.string().describe('Absolute or cwd-relative output path.'),
    encryptionKey: zod
      .string()
      .optional()
      .describe(
        'Optional secret. If omitted and JRMCP_SESSION_KEY env / --sessionEncryptionKey CLI is set, that is used.',
      ),
  },
  handler: async (request, response) => {
    const store = getSessionStateStore();
    const key = request.params.encryptionKey ?? process.env.JRMCP_SESSION_KEY;
    const out = await store.dump(request.params.name, request.params.filePath, key);
    response.appendResponseLine(`Snapshot dumped to: ${out}`);
    response.appendResponseLine(`Encrypted: ${key ? 'yes (aes-256-gcm)' : 'no (base64)'}`);
  },
});

export const loadSessionState = defineTool({
  name: 'load_session_state',
  description:
    'Load a previously dumped session snapshot file back into the in-memory store. Pair with restore_session_state to apply it to the live browser.',
  annotations: {
    title: 'Load Session State',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    filePath: zod.string().describe('Path to the dumped snapshot file.'),
    name: zod
      .string()
      .describe('In-memory name to assign to the loaded snapshot.'),
    encryptionKey: zod
      .string()
      .optional()
      .describe('Required if the file is encrypted (or set via env/CLI).'),
    ttlMs: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('TTL for the loaded snapshot in memory.'),
  },
  handler: async (request, response) => {
    const store = getSessionStateStore();
    const key = request.params.encryptionKey ?? process.env.JRMCP_SESSION_KEY;
    const snap = await store.loadFromFile(
      request.params.filePath,
      request.params.name,
      key,
      request.params.ttlMs,
    );
    response.appendResponseLine(
      `Snapshot loaded as "${request.params.name}" (captured ${snap.capturedAt}).`,
    );
    response.appendResponseLine(`Cookies: ${snap.cookies.length}`);
    response.appendResponseLine(`Origins: ${snap.origins.length}`);
    response.appendResponseLine(
      'Use restore_session_state to apply it to the current browser context.',
    );
  },
});

export const getStorage = defineTool({
  name: 'get_storage',
  description:
    'Read the current page\'s cookies / localStorage / sessionStorage as JSON. Read-only, does not mutate.',
  annotations: {
    title: 'Get Storage',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    type: zod
      .enum(['cookie', 'local', 'session', 'all'])
      .default('all')
      .describe('Which storage type to read.'),
  },
  handler: async (request, response, context) => {
    const page = context.getSelectedPage();
    const ctx = page.context();
    const type = request.params.type;
    const out: Record<string, unknown> = {};
    if (type === 'cookie' || type === 'all') {
      out.cookies = await ctx.cookies();
    }
    if (type === 'local' || type === 'all') {
      out.localStorage = await page.evaluate(() => {
        const items: Array<{name: string; value: string}> = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          if (k !== null) {
            const v = window.localStorage.getItem(k);
            if (v !== null) items.push({name: k, value: v});
          }
        }
        return items;
      });
    }
    if (type === 'session' || type === 'all') {
      out.sessionStorage = await page.evaluate(() => {
        const items: Array<{name: string; value: string}> = [];
        for (let i = 0; i < window.sessionStorage.length; i++) {
          const k = window.sessionStorage.key(i);
          if (k !== null) {
            const v = window.sessionStorage.getItem(k);
            if (v !== null) items.push({name: k, value: v});
          }
        }
        return items;
      });
    }
    response.appendResponseLine('```json');
    response.appendResponseLine(JSON.stringify(out, null, 2));
    response.appendResponseLine('```');
  },
});
