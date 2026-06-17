
/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Test setup — configures snapshot paths and serializers.
 * Required by the test runner via --require.
 */

import {basename, dirname, join} from 'node:path';
import {snapshot} from 'node:test';

snapshot.setResolveSnapshotPath((testFilePath: string | undefined) => {
  if (!testFilePath) return 'unknown.snapshot';
  return join(
    dirname(testFilePath),
    `${basename(testFilePath)}.snapshot`,
  );
});
