/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted from NoOne-hub/JSReverser-MCP (MIT) commit 65e2e3c "feat: add
 * kernel tool profile". The original three-tier profile (kernel / compact /
 * full) is preserved; the tool-name sets are reconciled with this fork's
 * actual surface: NoOne-only orchestration tools are dropped, and the fork's
 * hook / artifact / session-core tools are added to the kernel set so the
 * default profile still exposes them.
 */

import type {ToolDefinition} from './ToolDefinition.js';

export type ToolProfile = 'kernel' | 'compact' | 'full';

/**
 * Minimal kernel surface for automated reverse workflows. Names are
 * intersected with the fork's actual tool names (see src/tools/*.ts).
 * Anything NoOne ships that this fork does not implement is dropped;
 * fork-only essentials (hooks, artifacts, session core) are added so a
 * kernel-profile agent can still capture evidence, drive hooks, and resume
 * sessions without dropping to compact / full.
 */
export const KERNEL_TOOL_NAMES = new Set([
  // Page / navigation core (NoOne overlap).
  'navigate_page',
  'new_page',
  'select_page',
  // Scripts and source search (NoOne overlap).
  'collect_code',
  'search_in_sources',
  'understand_code',
  // Network + initiator (NoOne overlap; fork uses list_network_requests
  // and get_request_initiator instead of NoOne's network_request /
  // trace_request_to_code).
  'list_network_requests',
  'get_request_initiator',
  // Fork-only kernel additions: hook framework.
  'create_hook',
  'inject_hook',
  'get_hook_data',
  'list_hooks',
  'clear_hook',
  // Fork-only kernel additions: artifact / task lifecycle.
  'start_reverse_task',
  'record_evidence',
  'list_tasks',
  'export_replay_bundle',
  'export_portable_bundle',
  // Fork-only kernel additions: session-state core.
  'save_session_state',
  'restore_session_state',
  'dump_session_state',
  'load_session_state',
]);

/**
 * Broader workflow surface. Adds high-value workflow helpers on top of
 * the kernel set, but still hides raw CDP debugger primitives (step,
 * pause_or_resume, breakpoint verbs) — those are only exposed by the
 * full profile. Tool names are intersected with this fork's surface.
 */
export const COMPACT_TOOL_NAMES = new Set([
  // Everything in kernel stays visible.
  ...Array.from(KERNEL_TOOL_NAMES),
  // Console / frames / screenshot / site data / websocket.
  'list_console_messages',
  'select_frame',
  'take_screenshot',
  'clear_site_data',
  'get_websocket_messages',
  // Script evaluation + script source read/write.
  'evaluate_script',
  'list_scripts',
  'get_script_source',
  'save_script_source',
  // Fork-only ported behaviour we never want to lose at compact level.
  'trace_function',
  'inject_before_load',
  // Analysis extras.
  'deobfuscate_code',
  'risk_panel',
  // Network export + storage helpers.
  'export_network_request',
  'get_storage',
]);

export function selectToolsForProfile(
  tools: ToolDefinition[],
  profile: ToolProfile = 'kernel',
): ToolDefinition[] {
  if (profile === 'full') {
    return tools;
  }

  const selectedNames =
    profile === 'compact' ? COMPACT_TOOL_NAMES : KERNEL_TOOL_NAMES;
  return tools.filter(tool => selectedNames.has(tool.name));
}

export function describeToolProfileSelection(
  tools: ToolDefinition[],
  profile: ToolProfile = 'kernel',
): {
  profile: ToolProfile;
  selectedToolNames: string[];
  hiddenToolNames: string[];
  hint: string;
} {
  const selected = selectToolsForProfile(tools, profile).map(tool => tool.name);
  const selectedSet = new Set(selected);
  const hidden =
    profile === 'full'
      ? []
      : tools
          .map(tool => tool.name)
          .filter(name => !selectedSet.has(name))
          .sort();

  return {
    profile,
    selectedToolNames: selected,
    hiddenToolNames: hidden,
    hint:
      hidden.length > 0
        ? profile === 'kernel'
          ? `Kernel profile hid ${hidden.length} tools. Restart with --toolProfile compact for broader workflow controls, or --toolProfile full when you need low-level debugging controls.`
          : `Compact profile hid ${hidden.length} tools. Restart with --toolProfile full or set toolProfile=full when you need low-level debugging controls.`
        : 'All registered tools are available in this profile.',
  };
}
