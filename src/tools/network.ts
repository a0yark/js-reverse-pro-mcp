/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type NetworkExportPart,
  exportNetworkRequestPart,
} from '../formatters/networkFormatter.js';
import {getArtifactStore} from '../services/ArtifactStore.js';
import {zod} from '../third_party/index.js';

import {ToolCategory} from './categories.js';
import {defineTool} from './ToolDefinition.js';

// Resource types as string literals (Playwright returns string from resourceType())
const FILTERABLE_RESOURCE_TYPES = [
  'document',
  'stylesheet',
  'image',
  'media',
  'font',
  'script',
  'texttrack',
  'xhr',
  'fetch',
  'prefetch',
  'eventsource',
  'websocket',
  'manifest',
  'signedexchange',
  'ping',
  'cspviolationreport',
  'preflight',
  'other',
] as const;

const NETWORK_EXPORT_PARTS = [
  'all',
  'responseBody',
  'requestBody',
  'queryParams',
] as const;

export const listNetworkRequests = defineTool({
  name: 'list_network_requests',
  description: `List network requests for the currently selected page since the last navigation. Results are sorted newest-first. By default returns the 20 most recent requests; use pageSize/pageIdx to paginate. List output marks responses that set cookies with [set-cookie]. Pass reqid to get a single request's full details, including request headers, response headers, and a dedicated Set-Cookie section when present. To dump exact bytes, full bodies, or query payloads to disk, use the export_network_request tool.`,
  annotations: {
    category: ToolCategory.NETWORK,
    readOnlyHint: true,
  },
  schema: {
    reqid: zod
      .number()
      .optional()
      .describe(
        'The reqid of a specific network request to get full details for. If omitted, lists all requests.',
      ),
    pageSize: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('Maximum number of requests to return. Defaults to 20.'),
    pageIdx: zod
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Page number to return (0-based). When omitted, returns the first page.',
      ),
    resourceTypes: zod
      .array(zod.enum(FILTERABLE_RESOURCE_TYPES))
      .optional()
      .describe(
        'Filter requests to only return requests of the specified resource types. When omitted or empty, returns all requests.',
      ),
    urlFilter: zod
      .string()
      .optional()
      .describe(
        'Filter requests by URL. Only requests containing this substring will be returned.',
      ),
    includePreservedRequests: zod
      .boolean()
      .default(false)
      .optional()
      .describe(
        'Set to true to return the preserved requests over the last 3 navigations.',
      ),
  },
  handler: async (request, response, context) => {
    if (request.params.reqid !== undefined) {
      response.attachNetworkRequest(request.params.reqid);
      return;
    }
    const data = await context.getDevToolsData();
    const reqid = data?.cdpRequestId
      ? context.resolveCdpRequestId(data.cdpRequestId)
      : undefined;
    response.setIncludeNetworkRequests(true, {
      pageSize: request.params.pageSize,
      pageIdx: request.params.pageIdx,
      resourceTypes: request.params.resourceTypes,
      urlFilter: request.params.urlFilter,
      includePreservedRequests: request.params.includePreservedRequests,
      networkRequestIdInDevToolsUI: reqid,
    });
  },
});

export const exportNetworkRequest = defineTool({
  name: 'export_network_request',
  description: `Export a captured network request to disk. Use this for exact bytes, large response/request bodies, long GET query payloads, binary responses, replay/signature inputs, or data that will be decoded with external tools. When taskId is provided, the export is also written to the reverse task's evidence directory (.jrmcp/tasks/<taskId>/evidence/) and an evidence event is appended to the task timeline alongside hook captures.`,
  annotations: {
    title: 'Export Network Request',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    reqid: zod
      .number()
      .describe(
        'The reqid of the request to export (find it via list_network_requests).',
      ),
    outputPart: zod
      .enum(NETWORK_EXPORT_PARTS)
      .default('all')
      .optional()
      .describe(
        'Which part to export. "responseBody" saves raw response bytes, "requestBody" saves captured request body bytes, "queryParams" saves parsed URL query parameters as JSON, and "all" saves a JSON bundle with metadata, headers, query params, and body content/metadata. Defaults to "all".',
      ),
    outputFile: zod
      .string()
      .optional()
      .describe(
        'Absolute or cwd-relative local file path to write the export to. When taskId is provided this is optional; if both are omitted the export only lands in the task evidence directory.',
      ),
    taskId: zod
      .string()
      .optional()
      .describe(
        'Reverse task ID returned by start_reverse_task. When set, the export is recorded as an evidence file under .jrmcp/tasks/<taskId>/evidence/ and a timeline entry of kind "network_export" is appended.',
      ),
  },
  handler: async (request, response, context) => {
    const {reqid, outputFile, taskId} = request.params;
    const outputPart = (request.params.outputPart ??
      'all') as NetworkExportPart;

    if (!outputFile && !taskId) {
      response.appendResponseLine(
        'Either outputFile or taskId is required: nothing to write.',
      );
      return;
    }

    const networkRequest = context.getNetworkRequestById(reqid);
    const exported = await exportNetworkRequestPart(networkRequest, outputPart);

    if (outputFile) {
      const file = await context.saveFile(exported.data, outputFile);
      response.appendResponseLine(
        `${exported.summary} Saved ${outputPart} to ${file.filename}.`,
      );
    }

    if (taskId) {
      const store = getArtifactStore();
      const ext =
        outputPart === 'queryParams' || outputPart === 'all' ? 'json' : 'bin';
      const evidenceName = `network-req-${reqid}-${outputPart}.${ext}`;
      const ref = await store.putEvidence(
        taskId,
        evidenceName,
        Buffer.from(exported.data),
      );
      await store.append(taskId, {
        kind: 'network_export',
        payload: {
          reqid,
          outputPart,
          url: networkRequest.url(),
          method: networkRequest.method(),
          bytes: exported.data.length,
        },
        ref,
        source: 'export_network_request',
      });
      response.appendResponseLine(
        `Recorded evidence ${ref} on task ${taskId}.`,
      );
    }
  },
});
