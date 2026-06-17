/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted from NoOne-hub/JSReverser-MCP src/sessionState.ts (MIT)
 */

import {createCipheriv, createDecipheriv, randomBytes, scryptSync} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';

import type {BrowserContext, Page} from '../third_party/index.js';
import {ToolExecutionScheduler} from '../utils/ToolExecutionScheduler.js';

const DEFAULT_TTL_MS = 30 * 60 * 1000;

export interface CookieSnapshot {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  url?: string;
}

export interface OriginStorage {
  origin: string;
  localStorage?: Array<{name: string; value: string}>;
}

export interface StorageStateSnapshot {
  cookies: CookieSnapshot[];
  origins: OriginStorage[];
  // Captured separately because Playwright's storageState() doesn't include sessionStorage.
  sessionStorageByOrigin?: Record<string, Array<{name: string; value: string}>>;
  capturedAt: string;
  url?: string;
}

interface StoredEntry {
  snapshot: StorageStateSnapshot;
  expiresAt: number;
}

export interface DumpedFile {
  v: 1;
  encrypted: boolean;
  alg?: 'aes-256-gcm';
  salt?: string;
  iv?: string;
  tag?: string;
  data: string;
}

let storeSingleton: SessionStateStore | undefined;

export class SessionStateStore {
  private entries = new Map<string, StoredEntry>();
  // Serialize mutating operations so concurrent save/restore/loadFromFile
  // calls do not interleave Playwright state reads or cookie writes against
  // the same context.
  private readonly scheduler = new ToolExecutionScheduler();

  async save(name: string, context: BrowserContext, page?: Page, ttlMs: number = DEFAULT_TTL_MS): Promise<StorageStateSnapshot> {
    return this.scheduler.execute(false, async () => {
      const native = await context.storageState();
      const sessionStorageByOrigin = await captureSessionStorage(context, page);
      const snapshot: StorageStateSnapshot = {
        cookies: native.cookies as CookieSnapshot[],
        origins: native.origins as OriginStorage[],
        sessionStorageByOrigin,
        capturedAt: new Date().toISOString(),
        url: page?.url(),
      };
      this.entries.set(name, {snapshot, expiresAt: Date.now() + ttlMs});
      return snapshot;
    });
  }

  load(name: string): StorageStateSnapshot | undefined {
    const entry = this.entries.get(name);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.entries.delete(name);
      return undefined;
    }
    return entry.snapshot;
  }

  async restore(snapshot: StorageStateSnapshot, context: BrowserContext, currentPage?: Page): Promise<{cookiesAdded: number; originsRestored: number}> {
    return this.scheduler.execute(false, () =>
      this.restoreUnscheduled(snapshot, context, currentPage),
    );
  }

  private async restoreUnscheduled(snapshot: StorageStateSnapshot, context: BrowserContext, currentPage?: Page): Promise<{cookiesAdded: number; originsRestored: number}> {
    if (snapshot.cookies?.length) {
      await context.addCookies(snapshot.cookies as Parameters<BrowserContext['addCookies']>[0]);
    }
    let originsRestored = 0;
    for (const o of snapshot.origins ?? []) {
      const localItems = o.localStorage ?? [];
      const sessionItems = snapshot.sessionStorageByOrigin?.[o.origin] ?? [];
      if (!localItems.length && !sessionItems.length) continue;

      let target: Page | undefined = currentPage && originForUrl(currentPage.url()) === o.origin ? currentPage : undefined;
      let createdScratch = false;
      if (!target) {
        target = await context.newPage();
        createdScratch = true;
        try {
          await target.goto(o.origin, {waitUntil: 'domcontentloaded', timeout: 8000});
        } catch {
          // Origin may be unreachable in the target environment; skip silently.
          await target.close().catch((): void => undefined);
          continue;
        }
      }

      try {
        await target.evaluate(
          ({local, session}: {local: Array<{name: string; value: string}>; session: Array<{name: string; value: string}>}) => {
            for (const item of local) {
              try {
                window.localStorage.setItem(item.name, item.value);
              } catch {
                // Storage quota or disabled storage; skip this item.
              }
            }
            for (const item of session) {
              try {
                window.sessionStorage.setItem(item.name, item.value);
              } catch {
                // Storage quota or disabled storage; skip this item.
              }
            }
          },
          {local: localItems, session: sessionItems},
        );
        originsRestored++;
      } finally {
        if (createdScratch) {
          await target.close().catch((): void => undefined);
        }
      }
    }
    return {cookiesAdded: snapshot.cookies?.length ?? 0, originsRestored};
  }

  list(): Array<{name: string; capturedAt: string; expiresAt: string}> {
    const out: Array<{name: string; capturedAt: string; expiresAt: string}> = [];
    for (const [name, entry] of this.entries) {
      out.push({
        name,
        capturedAt: entry.snapshot.capturedAt,
        expiresAt: new Date(entry.expiresAt).toISOString(),
      });
    }
    return out;
  }

  delete(name: string): boolean {
    return this.entries.delete(name);
  }

  async dump(name: string, filePath: string, encryptionKey?: string): Promise<string> {
    const entry = this.entries.get(name);
    if (!entry) {
      throw new Error(`Session "${name}" not found`);
    }
    const json = JSON.stringify(entry.snapshot);
    let payload: DumpedFile;
    if (encryptionKey) {
      payload = encrypt(json, encryptionKey);
    } else {
      payload = {v: 1, encrypted: false, data: Buffer.from(json, 'utf8').toString('base64')};
    }
    await writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
    return filePath;
  }

  async loadFromFile(filePath: string, name: string, encryptionKey?: string, ttlMs: number = DEFAULT_TTL_MS): Promise<StorageStateSnapshot> {
    return this.scheduler.execute(false, async () => {
      const text = await readFile(filePath, 'utf8');
      const payload = JSON.parse(text) as DumpedFile;
      let json: string;
      if (payload.encrypted) {
        if (!encryptionKey) {
          throw new Error('File is encrypted, encryptionKey required');
        }
        json = decrypt(payload, encryptionKey);
      } else {
        json = Buffer.from(payload.data, 'base64').toString('utf8');
      }
      const snapshot = JSON.parse(json) as StorageStateSnapshot;
      this.entries.set(name, {snapshot, expiresAt: Date.now() + ttlMs});
      return snapshot;
    });
  }
}

function originForUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return undefined;
  }
}

async function captureSessionStorage(context: BrowserContext, fallbackPage?: Page): Promise<Record<string, Array<{name: string; value: string}>>> {
  const out: Record<string, Array<{name: string; value: string}>> = {};
  const pages = context.pages();
  const targets = pages.length ? pages : (fallbackPage ? [fallbackPage] : []);
  for (const p of targets) {
    const origin = originForUrl(p.url());
    if (!origin || origin === 'about://blank' || origin.startsWith('chrome')) continue;
    if (out[origin]) continue;
    try {
      const items = await p.evaluate(() => {
        const result: Array<{name: string; value: string}> = [];
        for (let i = 0; i < window.sessionStorage.length; i++) {
          const k = window.sessionStorage.key(i);
          if (k !== null) {
            const v = window.sessionStorage.getItem(k);
            if (v !== null) result.push({name: k, value: v});
          }
        }
        return result;
      });
      out[origin] = items;
    } catch {
      // Page might be navigating; skip.
    }
  }
  return out;
}

function deriveKey(secret: string, salt: Buffer): Buffer {
  return scryptSync(secret, salt, 32);
}

function encrypt(plain: string, secret: string): DumpedFile {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(secret, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    encrypted: true,
    alg: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: enc.toString('base64'),
  };
}

function decrypt(payload: DumpedFile, secret: string): string {
  if (!payload.salt || !payload.iv || !payload.tag) {
    throw new Error('Encrypted payload missing salt/iv/tag');
  }
  const salt = Buffer.from(payload.salt, 'base64');
  const iv = Buffer.from(payload.iv, 'base64');
  const tag = Buffer.from(payload.tag, 'base64');
  const key = deriveKey(secret, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const dec = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
  return dec.toString('utf8');
}

export function getSessionStateStore(): SessionStateStore {
  if (!storeSingleton) {
    storeSingleton = new SessionStateStore();
  }
  return storeSingleton;
}
