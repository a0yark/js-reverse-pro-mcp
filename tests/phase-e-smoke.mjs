/**
 * Phase E smoke test — no browser required.
 * Validates the new network-export + local-file-input entry points
 * landed by the b3dbfab base-manual-merge:
 *   - src/tools/network.ts exports both list_network_requests and
 *     export_network_request, the export wired through the artifact pipeline.
 *   - src/formatters/networkFormatter.ts.exportNetworkRequestPart() produces
 *     usable bytes per "all" / "responseBody" / "requestBody" / "queryParams".
 *   - src/tools/script.ts.loadLocalFile (exercised via evaluate_script schema)
 *     rejects path-traversal attempts and accepts cwd-relative absolute paths.
 *
 * Run: node tests/phase-e-smoke.mjs
 */

import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import * as networkTools from '../build/src/tools/network.js';
import * as scriptTools from '../build/src/tools/script.js';
import {exportNetworkRequestPart} from '../build/src/formatters/networkFormatter.js';
import {ArtifactStore} from '../build/src/services/ArtifactStore.js';

let pass = 0;
let fail = 0;
function assert(cond, msg) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${msg}`);
  } else {
    fail++;
    console.log(`  FAIL  ${msg}`);
  }
}

console.log('--- network tools registration ---');
assert(
  typeof networkTools.listNetworkRequests?.handler === 'function',
  'list_network_requests still exported',
);
assert(
  networkTools.listNetworkRequests.name === 'list_network_requests',
  'list_network_requests keeps its name',
);
assert(
  typeof networkTools.exportNetworkRequest?.handler === 'function',
  'export_network_request exported',
);
assert(
  networkTools.exportNetworkRequest.name === 'export_network_request',
  'export_network_request keeps its name',
);
assert(
  networkTools.exportNetworkRequest.annotations.category === 'reverse_engineering',
  'export_network_request lives in REVERSE_ENGINEERING category',
);

console.log('\n--- exportNetworkRequestPart parts ---');
// Fake the minimum HTTPRequest surface exportNetworkRequestPart touches.
function fakeRequest({url, method = 'GET', postData, responseBody, headers = {}}) {
  const httpResponse = responseBody
    ? {
        body: async () => Buffer.from(responseBody),
        status: () => 200,
        statusText: () => 'OK',
        headers: () => headers,
        allHeaders: async () => headers,
      }
    : undefined;
  return {
    url: () => url,
    method: () => method,
    resourceType: () => 'fetch',
    postData: () => (typeof postData === 'string' ? postData : undefined),
    postDataBuffer: () =>
      postData ? Buffer.from(postData) : undefined,
    headers: () => ({}),
    allHeaders: async () => ({}),
    response: async () => httpResponse,
    failure: () => null,
    sizes: async () => ({responseBodySize: responseBody?.length ?? 0}),
    timing: () => ({startTime: 0}),
    redirectedFrom: () => undefined,
  };
}

const reqAll = fakeRequest({
  url: 'https://example.test/api?token=abc&token=def&q=hello',
  method: 'POST',
  postData: '{"k":"v"}',
  responseBody: '{"ok":true}',
  headers: {'content-type': 'application/json'},
});
const allExport = await exportNetworkRequestPart(reqAll, 'all');
assert(
  allExport.data.length > 0 && allExport.summary.includes('full network request'),
  '"all" export returns a non-empty JSON snapshot',
);
const allJson = JSON.parse(new TextDecoder().decode(allExport.data));
assert(allJson.url === 'https://example.test/api?token=abc&token=def&q=hello', 'snapshot.url ok');
assert(allJson.query.entries.length === 3, 'snapshot.query.entries flattens duplicate keys');
assert(allJson.requestBody.available === true, 'snapshot.requestBody captured');

const qExport = await exportNetworkRequestPart(reqAll, 'queryParams');
const qJson = JSON.parse(new TextDecoder().decode(qExport.data));
assert(Array.isArray(qJson.params.token) && qJson.params.token.length === 2, 'queryParams flattens duplicate token keys');

const respExport = await exportNetworkRequestPart(reqAll, 'responseBody');
assert(
  Buffer.from(respExport.data).toString('utf8') === '{"ok":true}',
  'responseBody export returns raw body bytes',
);

const reqEmpty = fakeRequest({url: 'https://example.test/empty', method: 'GET'});
const emptyReqBody = await exportNetworkRequestPart(reqEmpty, 'requestBody');
assert(
  emptyReqBody.data.length === 0 && emptyReqBody.summary.includes('no captured request body'),
  'requestBody export gracefully reports empty bodies',
);

console.log('\n--- exportNetworkRequest -> ArtifactStore evidence wiring ---');
const tmp = mkdtempSync(path.join(tmpdir(), 'jrmcp-export-'));
const store = new ArtifactStore(path.join(tmp, 'tasks'));
const meta = await store.create({title: 'export smoke'});

// Replicate getArtifactStore() singleton so the tool's handler uses our store.
const artifactStoreMod = await import('../build/src/services/ArtifactStore.js');
artifactStoreMod.setArtifactStoreRoot(path.join(tmp, 'tasks'));

let savedLine = '';
const fakeResponse = {
  appendResponseLine: line => {
    savedLine += line + '\n';
  },
};
const fakeContext = {
  getNetworkRequestById: () => reqAll,
  saveFile: async (data, filename) => {
    const resolved = path.resolve(tmp, filename);
    writeFileSync(resolved, Buffer.from(data));
    return {filename: resolved};
  },
};
await networkTools.exportNetworkRequest.handler(
  {params: {reqid: 1, outputPart: 'queryParams', outputFile: 'qparams.json', taskId: meta.id}},
  fakeResponse,
  fakeContext,
);
assert(savedLine.includes('Saved queryParams to'), 'export announces saveFile');
assert(savedLine.includes(`Recorded evidence evidence/`) && savedLine.includes(meta.id), 'evidence recorded on task');

const timeline = await store.readTimeline(meta.id);
assert(timeline.length === 1 && timeline[0].kind === 'network_export', 'timeline gained one network_export event');
assert(timeline[0].ref?.startsWith('evidence/'), 'timeline event references evidence file');

console.log('\n--- evaluate_script localFilePath schema + path-traversal guard ---');
assert(
  typeof scriptTools.evaluateScript?.handler === 'function',
  'evaluate_script still exported',
);
const localPathField = scriptTools.evaluateScript.schema.localFilePath;
assert(localPathField !== undefined, 'localFilePath schema field present');

// Reach into the handler indirectly: build a fake context where saveFile / debuggerContext
// do not fire (we only want the localFile load step to throw).
const tryLoad = async filePath => {
  let caught;
  try {
    await scriptTools.evaluateScript.handler(
      {
        params: {
          function: '() => 1',
          localFilePath: filePath,
        },
      },
      {appendResponseLine: () => {}},
      {
        debuggerContext: {isEnabled: () => false, isPaused: () => false},
        getSelectedFrame: () => ({
          evaluate: async () => 'never',
          evaluateHandle: async () => ({dispose: async () => {}}),
        }),
        waitForEventsAfterAction: async () => {},
      },
    );
  } catch (err) {
    caught = err;
  }
  return caught;
};

const outsideErr = await tryLoad('/etc/shadow');
assert(
  outsideErr && /current working directory/i.test(outsideErr.message),
  'absolute path outside cwd is rejected',
);

const tildeErr = await tryLoad('~/secret');
assert(tildeErr && /~/.test(tildeErr.message), '~ path is rejected');

const relErr = await tryLoad('relative.txt');
assert(relErr && /absolute path/i.test(relErr.message), 'relative path is rejected');

const globErr = await tryLoad(path.resolve(process.cwd(), '*.txt'));
assert(globErr && /glob/i.test(globErr.message), 'glob path is rejected');

console.log(`\n${pass} passed, ${fail} failed`);
rmSync(tmp, {recursive: true, force: true});
process.exit(fail === 0 ? 0 : 1);
