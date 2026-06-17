/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {setupCloak} from './cloak.js';
import {logger} from './logger.js';
import {DEFAULT_ARGS, STEALTH_ARGS, HARMFUL_ARGS} from './stealth-args.js';
import type {Browser, BrowserContext} from './third_party/index.js';
import {chromium} from './third_party/index.js';

export interface BrowserResult {
  browser: Browser | undefined;
  context: BrowserContext;
}

let browserResult: BrowserResult | undefined;

// Persistent user data directories.
//
// IMPORTANT: cloak and non-cloak profiles MUST be physically isolated. They
// use different Chromium binaries with different feature sets — mixing state
// (extensions, shader cache, service workers) across them causes startup
// races and broken sessions. Pick the directory based on whether --cloak is
// set; never share.
const DEFAULT_USER_DATA_DIR = path.join(os.homedir(), '.cache', 'chrome-devtools-mcp', 'chrome-profile');
const DEFAULT_CLOAK_DATA_DIR = path.join(os.homedir(), '.cache', 'chrome-devtools-mcp', 'cloak-profile');

export async function ensureBrowserConnected(options: {
  browserURL?: string;
  wsEndpoint?: string;
  wsHeaders?: Record<string, string>;
  devtools: boolean;
}): Promise<BrowserResult> {
  if (browserResult) {
    return browserResult;
  }

  let endpoint = options.wsEndpoint;

  // If browserURL is given (e.g. http://localhost:9222), resolve to ws endpoint
  if (!endpoint && options.browserURL) {
    const url = new URL('/json/version', options.browserURL);
    const res = await fetch(url.toString());
    const json = (await res.json()) as {webSocketDebuggerUrl: string};
    endpoint = json.webSocketDebuggerUrl;
  }

  if (!endpoint) {
    throw new Error('Either browserURL or wsEndpoint must be provided');
  }

  logger('Connecting Patchright via CDP to', endpoint);
  const browser = await chromium.connectOverCDP(endpoint, {
    headers: options.wsHeaders,
  });
  logger('Connected Patchright');

  const context = browser.contexts()[0];
  if (!context) {
    throw new Error('No browser context found after connecting');
  }

  browserResult = {browser, context};

  // Clear cached result when browser disconnects so we can reconnect.
  browser.on('disconnected', () => {
    logger('Browser disconnected, clearing cached browser result');
    browserResult = undefined;
  });

  return browserResult;
}

interface McpLaunchOptions {
  acceptInsecureCerts?: boolean;
  executablePath?: string;
  channel?: Channel;
  userDataDir?: string;
  headless: boolean;
  isolated: boolean;
  logFile?: fs.WriteStream;
  viewport?: {
    width: number;
    height: number;
  };
  args?: string[];
  devtools: boolean;
  hideCanvas?: boolean;
  blockWebrtc?: boolean;
  disableWebgl?: boolean;
  noStealth?: boolean;
  /**
   * When true, use CloakBrowser's source-level fingerprint-patched Chromium
   * binary instead of the system Chrome stealth-args path. Source-level
   * patches (canvas/WebGL/audio/GPU) replace the config-level STEALTH_ARGS
   * surface. The two paths are mutually exclusive at the launch boundary
   * because they target different Chromium builds with different feature sets.
   */
  cloak?: boolean;
}

export async function launch(options: McpLaunchOptions): Promise<BrowserResult> {
  const {channel, headless, isolated} = options;

  // --cloak: resolve the CloakBrowser binary and fingerprint seed before
  // anything else. The seed is persisted under the profile dir so the
  // virtual identity is stable across launches (random seed for isolated).
  //
  // Cloak and non-cloak modes use SEPARATE persistent profile directories —
  // they're different browsers with different feature sets; sharing profile
  // state breaks both.
  const cloakPersistentDir = isolated
    ? undefined
    : (options.userDataDir ?? DEFAULT_CLOAK_DATA_DIR);
  const cloakSetup = options.cloak
    ? await setupCloak(cloakPersistentDir)
    : null;
  const executablePath = cloakSetup?.executablePath ?? options.executablePath;

  // In cloak mode we drop the legacy stealth-args bundle: CloakBrowser
  // applies source-level patches that supersede the config-level args.
  // Non-cloak path keeps the fork's existing anti-detection guarantees.
  const args: string[] = cloakSetup
    ? [
        // --test-type suppresses Chrome's "unsupported command-line flag"
        // yellow infobar that would otherwise appear for every cloak/
        // patchright-added flag. Purely a UX banner suppressor, not a
        // fingerprint surface.
        '--test-type',
        '--hide-crash-restore-bubble',
        ...cloakSetup.args,
        ...(options.args ?? []),
      ]
    : [
        ...DEFAULT_ARGS,
        ...(options.noStealth ? [] : STEALTH_ARGS),
        ...(options.args ?? []),
        '--hide-crash-restore-bubble',
      ];
  if (headless) {
    args.push('--screen-info={3840x2160}');
  }
  if (options.devtools) {
    args.push('--auto-open-devtools-for-tabs');
  }
  if (options.hideCanvas) {
    args.push('--fingerprinting-canvas-image-data-noise');
  }
  if (options.blockWebrtc) {
    args.push(
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--force-webrtc-ip-handling-policy',
    );
  }
  if (options.disableWebgl) {
    args.push(
      '--disable-webgl',
      '--disable-webgl-image-chromium',
      '--disable-webgl2',
    );
  }

  // Resolve Chrome channel for Patchright.
  // Cloak provides its own binary via executablePath, so no channel is used.
  let patchrightChannel: string | undefined;
  if (!executablePath) {
    if (channel === 'canary') {
      patchrightChannel = 'chrome-canary';
    } else if (channel === 'beta') {
      patchrightChannel = 'chrome-beta';
    } else if (channel === 'dev') {
      patchrightChannel = 'chrome-dev';
    } else {
      patchrightChannel = 'chrome';
    }
  }

  // Use viewport: null to disable Playwright's viewport emulation.
  // This exposes real OS window/screen dimensions (no fake 1920x1080).
  // Note: deviceScaleFactor is incompatible with viewport: null.
  const hasCustomViewport = !!options.viewport;
  const contextOptions = {
    viewport: hasCustomViewport ? options.viewport : null,
    ...(hasCustomViewport ? {
      screen: {width: options.viewport!.width, height: options.viewport!.height},
      deviceScaleFactor: 2,
    } : {}),
    colorScheme: 'dark' as const,
    isMobile: false,
    hasTouch: false,
    serviceWorkers: 'allow' as const,
    permissions: ['geolocation', 'notifications'] as string[],
    ignoreHTTPSErrors: options.acceptInsecureCerts ?? true,
  };

  // ignoreDefaultArgs only applies to the legacy stealth-args path. Cloak's
  // patched binary already handles automation signal removal at the source
  // level, so passing HARMFUL_ARGS here would strip flags cloak relies on.
  const ignoreDefaultArgs = cloakSetup
    ? undefined
    : (options.noStealth ? undefined : HARMFUL_ARGS);

  // --isolated mode: launch() + newContext() for clean isolated context.
  // Creates an incognito-like context with no persisted state.
  if (isolated) {
    const browser = await chromium.launch({
      channel: patchrightChannel,
      executablePath,
      headless,
      args,
      ignoreDefaultArgs,
    });

    const context = await browser.newContext(contextOptions);

    if (context.pages().length === 0) {
      await context.newPage();
    }

    return {browser, context};
  }

  // Default: launchPersistentContext for full state persistence
  // (cookies, IndexedDB, Cache Storage, Service Workers, localStorage).
  // Cloak mode uses a separate profile dir to avoid corrupting non-cloak
  // state (different Chromium build, different feature set).
  const userDataDir = options.userDataDir
    ?? (cloakSetup ? DEFAULT_CLOAK_DATA_DIR : DEFAULT_USER_DATA_DIR);
  try {
    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: patchrightChannel,
      executablePath,
      headless,
      args,
      ignoreDefaultArgs,
      ...contextOptions,
    });

    return {browser: undefined, context};
  } catch (error) {
    if ((error as Error).message.includes('The browser is already running')) {
      throw new Error(
        `The browser is already running for ${userDataDir}. Use --isolated to run a separate browser instance.`,
        {cause: error},
      );
    }
    throw error;
  }
}

export async function ensureBrowserLaunched(
  options: McpLaunchOptions,
): Promise<BrowserResult> {
  if (browserResult) {
    return browserResult;
  }
  browserResult = await launch(options);

  // Clear cached result when browser is manually closed so we can relaunch.
  const {browser, context} = browserResult;
  if (browser) {
    browser.on('disconnected', () => {
      logger('Browser disconnected, clearing cached browser result');
      browserResult = undefined;
    });
  } else {
    // Persistent context mode (no browser object) — listen on context.
    context.on('close', () => {
      logger('Browser context closed, clearing cached browser result');
      browserResult = undefined;
    });
  }

  return browserResult;
}

export type Channel = 'stable' | 'canary' | 'beta' | 'dev';
