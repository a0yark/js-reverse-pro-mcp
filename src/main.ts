/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import './polyfill.js';

import {ensureBrowserConnected, ensureBrowserLaunched} from './browser.js';
import type {Channel} from './browser.js';
import type {BrowserResult} from './browser.js';
import {parseArguments} from './cli.js';
import {features} from './features.js';
import {loadIssueDescriptions} from './issue-descriptions.js';
import {logger, saveLogsToFile} from './logger.js';
import {McpContext} from './McpContext.js';
import {McpResponse} from './McpResponse.js';
import {Mutex} from './Mutex.js';
import {setArtifactStoreRoot} from './services/ArtifactStore.js';
import {getHookManager} from './services/HookManager.js';
import {initLLMService} from './services/LLMService.js';
import {
  McpServer,
  StdioServerTransport,
  type CallToolResult,
  SetLevelRequestSchema,
} from './third_party/index.js';
import * as analysisTools from './tools/analysis.js';
import * as artifactsTools from './tools/artifacts.js';
import {ToolCategory} from './tools/categories.js';
import * as consoleTools from './tools/console.js';
import * as debuggerTools from './tools/debugger.js';
import * as frameTools from './tools/frames.js';
import * as hooksTools from './tools/hooks.js';
import * as networkTools from './tools/network.js';
import * as pagesTools from './tools/pages.js';
import {
  describeToolProfileSelection,
  selectToolsForProfile,
  type ToolProfile,
} from './tools/profile.js';
import * as screenshotTools from './tools/screenshot.js';
import * as scriptTools from './tools/script.js';
import * as sessionTools from './tools/session.js';
import * as siteDataTools from './tools/siteData.js';
import type {ToolDefinition} from './tools/ToolDefinition.js';
import * as websocketTools from './tools/websocket.js';

// If moved update release-please config
// x-release-please-start-version
const VERSION = '2.1.0';
// x-release-please-end

export const args = parseArguments(VERSION);

const logFile = args.logFile ? saveLogsToFile(args.logFile) : undefined;

logger(`Starting Chrome DevTools MCP Server v${VERSION}`);
const server = new McpServer(
  {
    name: 'js-reverse',
    title: 'JS Reverse Engineering MCP Server',
    description:
      'JavaScript reverse engineering and debugging via Chrome DevTools. Built on Patchright anti-detection engine — passes mainstream browser fingerprint checks (Zhihu, Google, etc.) out of the box.',
    version: VERSION,
  },
  {capabilities: {logging: {}}},
);
server.server.setRequestHandler(SetLevelRequestSchema, () => {
  return {};
});

let context: McpContext;

// No JS-level init scripts — Patchright's C++ patches + STEALTH_ARGS handle
// anti-detection at the browser level. JS patches (Error.prepareStackTrace,
// screen property overrides, fake chrome.runtime) actually CAUSE detection
// because anti-bot systems check for Object.defineProperty tampering.

async function getContext(): Promise<McpContext> {
  const extraArgs: string[] = (args.chromeArg ?? []).map(String);
  if (args.proxyServer) {
    extraArgs.push(`--proxy-server=${args.proxyServer}`);
  }
  const devtools = args.experimentalDevtools ?? false;
  // Two-layer architecture: --cloak opts into source-level fingerprint
  // patches via CloakBrowser's patched Chromium binary; the legacy
  // stealth-args path stays the default so the fork's existing
  // anti-detection guarantees hold for users who do not pass --cloak.
  // --legacyStealth is a documented no-op gate that makes the legacy
  // choice explicit (and conflicts with --cloak in cli.ts).
  const useCloak = !!args.cloak;
  let result: BrowserResult;
  if (args.browserUrl || args.wsEndpoint) {
    result = await ensureBrowserConnected({
      browserURL: args.browserUrl,
      wsEndpoint: args.wsEndpoint,
      wsHeaders: args.wsHeaders,
      devtools,
    });
  } else {
    result = await ensureBrowserLaunched({
      headless: args.headless,
      executablePath: args.executablePath,
      channel: args.channel as Channel,
      isolated: args.isolated,
      logFile,
      viewport: args.viewport,
      args: extraArgs,
      acceptInsecureCerts: args.acceptInsecureCerts,
      devtools,
      hideCanvas: args.hideCanvas,
      blockWebrtc: args.blockWebrtc,
      disableWebgl: args.disableWebgl,
      noStealth: args.noStealth,
      cloak: useCloak,
    });
  }

  if (!context || context.browserContext !== result.context) {
    context = await McpContext.from(result.context, logger, {
      experimentalDevToolsDebugging: devtools,
      experimentalIncludeAllPages: args.experimentalIncludeAllPages,
      cloak: useCloak,
    });
  }
  return context;
}

const logDisclaimers = () => {
  console.error(
    `chrome-devtools-mcp exposes content of the browser instance to the MCP clients allowing them to inspect,
debug, and modify any data in the browser or DevTools.
Avoid sharing sensitive or personal information that you do not want to share with MCP clients.`,
  );
};

const toolMutex = new Mutex();

function registerTool(tool: ToolDefinition): void {
  if (
    tool.annotations.category === ToolCategory.NETWORK &&
    args.categoryNetwork === false
  ) {
    return;
  }
  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: tool.schema,
      annotations: tool.annotations,
    },
    async (params): Promise<CallToolResult> => {
      const guard = await toolMutex.acquire();
      try {
        logger(`${tool.name} request: ${JSON.stringify(params, null, '  ')}`);
        const context = await getContext();
        logger(`${tool.name} context: resolved`);
        // Navigation and browser-state tools must operate in CDP silence except
        // for their own explicit protocol calls.
        // Anti-bot systems detect ANY CDP activity during page load,
        // including session creation from detectOpenDevToolsWindows().
        if (
          tool.annotations.category !== ToolCategory.NAVIGATION &&
          tool.annotations.category !== ToolCategory.BROWSER_STATE
        ) {
          await context.ensureCollectorsInitialized();
          await context.detectOpenDevToolsWindows();
        }
        const response = new McpResponse();
        await tool.handler(
          {
            params,
          },
          response,
          context,
        );
        try {
          const content = await response.handle(tool.name, context);
          return {
            content,
          };
        } catch (error) {
          const errorText =
            error instanceof Error ? error.message : String(error);

          return {
            content: [
              {
                type: 'text',
                text: errorText,
              },
            ],
            isError: true,
          };
        }
      } catch (err) {
        logger(`${tool.name} error: ${err.message}`);
        throw err;
      } finally {
        guard.dispose();
      }
    },
  );
}

if (args.artifactsDir) {
  setArtifactStoreRoot(args.artifactsDir);
}
// Initialize HookManager with configured buffer size (templates auto-register inside).
getHookManager(args.hookBufferSize);
// Lazy-init LLM service. Default-disabled — returns NullLLMService unless
// --enableAI is set AND a matching API key is available.
await initLLMService({
  enabled: !!args.enableAI,
  provider: args.llmProvider as 'openai' | 'anthropic' | 'gemini' | undefined,
  apiKeys: {
    openai: process.env.OPENAI_API_KEY,
    anthropic: process.env.ANTHROPIC_API_KEY,
    gemini: process.env.GEMINI_API_KEY,
  },
});

const tools = [
  ...Object.values(consoleTools),
  ...Object.values(debuggerTools),
  ...Object.values(frameTools),
  ...Object.values(networkTools),
  ...Object.values(pagesTools),
  ...Object.values(screenshotTools),
  ...Object.values(scriptTools),
  ...Object.values(siteDataTools),
  ...Object.values(websocketTools),
  ...Object.values(artifactsTools),
  ...Object.values(sessionTools),
  ...Object.values(hooksTools),
  ...Object.values(analysisTools),
] as ToolDefinition[];

tools.sort((a, b) => {
  return a.name.localeCompare(b.name);
});

const requestedProfile = (args.toolProfile ?? 'kernel') as ToolProfile;
const profileSelection = describeToolProfileSelection(tools, requestedProfile);
const selectedTools = selectToolsForProfile(tools, requestedProfile);
logger(
  `Tool profile ${requestedProfile}: ${selectedTools.length}/${tools.length} tools selected; hidden=${profileSelection.hiddenToolNames.length}`,
);

if (args.listTools) {
  // Smoke-test mode: emit the selection on stdout (one name per line) and
  // exit before connecting any transport so the agent can audit the
  // profile without spinning up a browser.
  for (const tool of selectedTools) {
    process.stdout.write(`${tool.name}\n`);
  }
  process.stdout.write(
    `# profile=${requestedProfile} selected=${selectedTools.length} hidden=${profileSelection.hiddenToolNames.length} total=${tools.length}\n`,
  );
  process.exit(0);
}

for (const tool of selectedTools) {
  registerTool(tool);
}

if (features.issues) {
  await loadIssueDescriptions();
}
const transport = new StdioServerTransport();
await server.connect(transport);
logger('Chrome DevTools MCP Server connected');
logDisclaimers();
