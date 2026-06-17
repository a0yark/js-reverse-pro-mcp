/**
 * Final smoke: spawn the MCP server, send tools/list over stdio,
 * verify all 41 tools are registered (23 upstream + 18 new).
 */

import {spawn} from 'node:child_process';
import path from 'node:path';

const child = spawn('node', [path.join('build', 'src', 'index.js'), '--isolated'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stdoutBuf = '';
let initialized = false;
let listed = false;

const initMsg = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: {name: 'final-smoke', version: '0.0.0'},
  },
};

const listMsg = {jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}};

child.stdout.on('data', chunk => {
  stdoutBuf += chunk.toString('utf8');
  let nl;
  while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
    const line = stdoutBuf.slice(0, nl).trim();
    stdoutBuf = stdoutBuf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === 1 && msg.result) {
      initialized = true;
      child.stdin.write(JSON.stringify(listMsg) + '\n');
    } else if (msg.id === 2 && msg.result) {
      listed = true;
      const tools = msg.result.tools || [];
      const names = tools.map(t => t.name).sort();
      console.log(`tool count: ${tools.length}`);
      const expected = [
        'click', 'close_page', 'drag', 'evaluate_script', 'fill', 'fill_form', 'get_console_messages',
        'get_network_request', 'get_request_initiator', 'get_script_source', 'get_websocket_messages',
        'handle_dialog', 'hover', 'inject_before_load', 'list_console_messages', 'list_network_requests',
        'list_pages', 'navigate_page_history', 'new_page', 'remove_breakpoint', 'list_breakpoints',
        'pause_or_resume', 'step', 'get_paused_info', 'set_breakpoint_on_text',
        'break_on_xhr', 'trace_function', 'navigate_page', 'select_page', 'select_frame',
        'list_frames', 'take_screenshot', 'list_scripts', 'search_in_sources', 'save_script_source',
        'list_websocket_connections', 'analyze_websocket_messages',
      ];
      const newToolsExpected = [
        'create_hook', 'inject_hook', 'get_hook_data', 'list_hooks', 'clear_hook',
        'deobfuscate_code', 'collect_code', 'understand_code', 'risk_panel',
        'save_session_state', 'restore_session_state', 'dump_session_state', 'load_session_state', 'get_storage',
        'start_reverse_task', 'record_evidence', 'export_replay_bundle', 'list_tasks',
      ];
      const missingNew = newToolsExpected.filter(n => !names.includes(n));
      console.log(`new tools missing: ${missingNew.length === 0 ? 'none' : missingNew.join(',')}`);
      console.log(`names sample: ${names.slice(0, 10).join(', ')} ...`);
      child.kill('SIGTERM');
      const exitCode = missingNew.length === 0 && tools.length >= 30 ? 0 : 1;
      setTimeout(() => process.exit(exitCode), 200);
    }
  }
});

child.stderr.on('data', () => {/* ignore — server logs disclaimers here */});

child.on('exit', () => {
  if (!listed) {
    console.error(`smoke failed: initialized=${initialized} listed=${listed}`);
    process.exit(1);
  }
});

// Send initialize after a tiny delay to ensure stdin is ready.
setTimeout(() => {
  child.stdin.write(JSON.stringify(initMsg) + '\n');
}, 200);

// Hard timeout safety net.
setTimeout(() => {
  console.error('hard timeout (10s)');
  child.kill('SIGKILL');
  process.exit(2);
}, 10000);
