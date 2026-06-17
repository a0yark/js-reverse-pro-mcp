/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 */

export type Renderer = (
  hookId: string,
  params: Record<string, unknown>,
) => string;
