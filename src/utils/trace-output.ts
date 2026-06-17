/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted from NoOne-hub/JSReverser-MCP src/tools/trace-output.ts (MIT).
 *
 * Helper that decides whether a tool response should attach the trace id /
 * full trace transcript or only attach it on error. The fork keeps this util
 * dormant until a downstream wrapper opts in, but exporting it lets future
 * MCP wrappers reuse the same precedence rules.
 */

export type TraceOutputMode = 'errors' | 'all';

/**
 * Resolve the effective output mode. A per-request `mode` always wins when it
 * is one of the documented values; otherwise the process-wide default applies,
 * defaulting to `'errors'` when nothing valid is provided.
 */
export function resolveTraceOutputMode(
  globalMode: string | undefined,
  requestMode: unknown,
): TraceOutputMode {
  if (requestMode === 'all' || requestMode === 'errors') {
    return requestMode;
  }
  return globalMode === 'all' ? 'all' : 'errors';
}
