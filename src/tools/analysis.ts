/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP src/{deobfuscate,collectCode}.ts (MIT).
 */

import {parse} from '@babel/parser';
import _traverse from '@babel/traverse';
import * as t from '@babel/types';

import {getArtifactStore} from '../services/ArtifactStore.js';
import {getDeobfuscateService} from '../services/DeobfuscateService.js';
import {getHookManager} from '../services/HookManager.js';
import {getLLMService} from '../services/LLMService.js';
import {zod} from '../third_party/index.js';

import {ToolCategory} from './categories.js';
import {defineTool} from './ToolDefinition.js';

const traverse: typeof _traverse =
  // @ts-expect-error CJS interop: real export at runtime may be on .default.
  (_traverse.default ?? _traverse) as typeof _traverse;

const DEFAULT_PATTERNS = [
  'sign',
  'signature',
  'encrypt',
  'decrypt',
  'crypto',
  'hmac',
  'hash',
  'token',
  'jwt',
  'sha',
  'md5',
  'aes',
  'rsa',
  'salt',
  'nonce',
];

export const deobfuscateCode = deobfuscateCodeTool();
export const collectCode = collectCodeTool();
export const understandCode = understandCodeTool();
export const riskPanel = riskPanelTool();

function deobfuscateCodeTool() {
  return defineTool({
    name: 'deobfuscate_code',
    description:
      'Run static deobfuscation passes on a JavaScript source string. "fast" uses Babel passes (string-array inline, constant fold, dead branch removal, _0xabcd rename, bracket→dot). "deep" pipes through webcrack (optional dependency) before fast passes; falls back to fast if webcrack is not installed.',
    annotations: {
      title: 'Deobfuscate Code',
      category: ToolCategory.REVERSE_ENGINEERING,
      readOnlyHint: true,
    },
    schema: {
      code: zod.string().describe('JavaScript source to deobfuscate.'),
      level: zod
        .enum(['fast', 'deep'])
        .default('fast')
        .describe('"fast" (always available) or "deep" (uses webcrack if installed).'),
      includeReport: zod
        .boolean()
        .optional()
        .describe('If true, append a JSON report with per-pass change counts.'),
    },
    handler: async (request, response) => {
      const svc = getDeobfuscateService();
      const result = await svc.run(request.params.code, request.params.level);
      response.appendResponseLine(
        `Deobfuscated (${result.report.level}, ${result.report.sizeBefore} → ${result.report.sizeAfter} bytes${result.report.webcrackUsed ? ', webcrack used' : ''}):`,
      );
      if (result.report.notices.length) {
        for (const n of result.report.notices) {
          response.appendResponseLine(`  Notice: ${n}`);
        }
      }
      response.appendResponseLine('```javascript');
      response.appendResponseLine(result.code);
      response.appendResponseLine('```');
      if (request.params.includeReport) {
        response.appendResponseLine('Report:');
        response.appendResponseLine('```json');
        response.appendResponseLine(JSON.stringify(result.report, null, 2));
        response.appendResponseLine('```');
      }
    },
  });
}

interface FunctionFinding {
  name: string;
  score: number;
  matchedPatterns: string[];
  startLine: number;
  endLine: number;
  source: string;
}

function collectCodeTool() {
  return defineTool({
    name: 'collect_code',
    description:
      'Scan a JavaScript source for functions whose name or body matches reverse-relevant patterns (sign/encrypt/hmac/...). Returns top candidates ranked by match score with their source.',
    annotations: {
      title: 'Collect Candidate Functions',
      category: ToolCategory.REVERSE_ENGINEERING,
      readOnlyHint: true,
    },
    schema: {
      code: zod.string().describe('JavaScript source to scan.'),
      patterns: zod
        .array(zod.string())
        .optional()
        .describe(
          'Case-insensitive substrings to match against function names and bodies. Default: sign, encrypt, hmac, hash, token, etc.',
        ),
      topK: zod
        .number()
        .int()
        .positive()
        .default(8)
        .describe('Number of top candidates to return.'),
      maxFunctionChars: zod
        .number()
        .int()
        .positive()
        .default(8000)
        .describe('Truncate function source above this length.'),
    },
    handler: async (request, response) => {
      const patterns = (request.params.patterns ?? DEFAULT_PATTERNS).map(p =>
        p.toLowerCase(),
      );
      const findings = collectFromSource(
        request.params.code,
        patterns,
        request.params.topK,
        request.params.maxFunctionChars,
      );
      if (!findings.length) {
        response.appendResponseLine(
          'No functions matched. Try widening patterns or running deobfuscate_code first.',
        );
        return;
      }
      response.appendResponseLine(
        `Top ${findings.length} candidate function(s):`,
      );
      for (const f of findings) {
        response.appendResponseLine('');
        response.appendResponseLine(
          `### ${f.name}  (score=${f.score}, lines ${f.startLine}-${f.endLine}, matched: ${f.matchedPatterns.join(', ')})`,
        );
        response.appendResponseLine('```javascript');
        response.appendResponseLine(f.source);
        response.appendResponseLine('```');
      }
    },
  });
}

function collectFromSource(
  code: string,
  patterns: string[],
  topK: number,
  maxFnChars: number,
): FunctionFinding[] {
  let ast;
  try {
    ast = parse(code, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
      errorRecovery: true,
    });
  } catch {
    return [];
  }
  const findings: FunctionFinding[] = [];

  function inspectFunction(
    name: string,
    node: t.Node,
    bodyText: string,
    startLine: number,
    endLine: number,
  ): void {
    const matched = new Set<string>();
    let score = 0;
    const lower = (name + ' ' + bodyText).toLowerCase();
    for (const p of patterns) {
      if (lower.includes(p)) {
        matched.add(p);
        // Name match weighs more than body match.
        score += name.toLowerCase().includes(p) ? 3 : 1;
      }
    }
    // Heuristic boosters: presence of common crypto-y APIs.
    if (/CryptoJS\.|crypto\.subtle|HmacSHA|JSEncrypt|btoa\s*\(|atob\s*\(/.test(bodyText)) {
      score += 2;
    }
    // Penalize very short or very long bodies.
    const length = bodyText.length;
    if (length < 80) score -= 1;
    if (length > 6000) score -= 1;

    if (score > 0) {
      findings.push({
        name,
        score,
        matchedPatterns: [...matched],
        startLine,
        endLine,
        source: length > maxFnChars ? bodyText.slice(0, maxFnChars) + `\n/* …truncated, ${length - maxFnChars} more chars */` : bodyText,
      });
    }
  }

  traverse(ast, {
    FunctionDeclaration(path) {
      const name = path.node.id?.name ?? '<anon>';
      const text = code.slice(path.node.start ?? 0, path.node.end ?? 0);
      inspectFunction(
        name,
        path.node,
        text,
        path.node.loc?.start.line ?? 0,
        path.node.loc?.end.line ?? 0,
      );
    },
    FunctionExpression(path) {
      // Pick name from parent VariableDeclarator / AssignmentExpression / ObjectProperty.
      const parent = path.parent;
      let name = '<anon>';
      if (t.isVariableDeclarator(parent) && t.isIdentifier(parent.id)) {
        name = parent.id.name;
      } else if (t.isAssignmentExpression(parent) && t.isMemberExpression(parent.left)) {
        const prop = parent.left.property;
        if (t.isIdentifier(prop)) name = prop.name;
        else if (t.isStringLiteral(prop)) name = prop.value;
      } else if (t.isObjectProperty(parent) && (t.isIdentifier(parent.key) || t.isStringLiteral(parent.key))) {
        name = t.isIdentifier(parent.key) ? parent.key.name : parent.key.value;
      } else if (path.node.id) {
        name = path.node.id.name;
      }
      const text = code.slice(path.node.start ?? 0, path.node.end ?? 0);
      inspectFunction(
        name,
        path.node,
        text,
        path.node.loc?.start.line ?? 0,
        path.node.loc?.end.line ?? 0,
      );
    },
    ArrowFunctionExpression(path) {
      const parent = path.parent;
      let name = '<arrow>';
      if (t.isVariableDeclarator(parent) && t.isIdentifier(parent.id)) {
        name = parent.id.name;
      } else if (t.isAssignmentExpression(parent) && t.isMemberExpression(parent.left)) {
        const prop = parent.left.property;
        if (t.isIdentifier(prop)) name = prop.name;
        else if (t.isStringLiteral(prop)) name = prop.value;
      }
      const text = code.slice(path.node.start ?? 0, path.node.end ?? 0);
      inspectFunction(
        name,
        path.node,
        text,
        path.node.loc?.start.line ?? 0,
        path.node.loc?.end.line ?? 0,
      );
    },
  });

  findings.sort((a, b) => b.score - a.score);
  return findings.slice(0, topK);
}

const UNDERSTAND_PROMPT_SYSTEM = `You are a senior reverse engineer reviewing JavaScript extracted from a target page during a black-box reverse engineering session. Be terse and concrete.

Output format (Markdown):
1. **Purpose**: one sentence on what the code does.
2. **Inputs / Outputs**: the function signature(s), parameter shapes, return shape.
3. **Crypto / Encoding**: list each algorithm used with parameters (key origin, IV, mode, padding, encoding).
4. **External Dependencies**: globals, imported libraries, request endpoints, storage reads.
5. **Reproduction**: step-by-step plan to reproduce the same output offline (Node.js), including any constants that must be captured at runtime.
6. **Open questions**: things the snippet alone cannot answer.

Do NOT speculate beyond what the code shows. If something is unclear, list it under Open questions.`;

const RISK_PROMPT_SYSTEM = `You are auditing a reverse engineering session. Synthesize a risk panel for the analyst, summarizing what the page is doing and how exposed an automation is.

Output format (Markdown):
1. **Detection surface**: signals the target may use to detect automation (env probes, behavioral checks, fingerprints), each tagged [observed] or [inferred].
2. **Crypto pipeline**: ordered list of algorithms / inputs / outputs reconstructed from hook signals.
3. **Parameter chain**: where each suspicious request parameter (sign / token / nonce / x-* headers) is built.
4. **Stealth recommendations**: concrete next actions to avoid detection while continuing the analysis.

Cite sources by referring to evidence/event indices when given. Keep it under ~600 words.`;

function understandCodeTool() {
  return defineTool({
    name: 'understand_code',
    description:
      'Send a code snippet to the configured LLM and ask it to summarize purpose, I/O, crypto, and reproduction plan. Returns "AI disabled" if --enableAI is not set or no provider key is available.',
    annotations: {
      title: 'Understand Code',
      category: ToolCategory.REVERSE_ENGINEERING,
      readOnlyHint: true,
    },
    schema: {
      code: zod.string().describe('Code snippet to analyze.'),
      focus: zod
        .string()
        .optional()
        .describe('Optional natural-language hint, e.g. "explain how the sign param is built".'),
      maxChars: zod
        .number()
        .int()
        .positive()
        .default(20000)
        .describe('Truncate code to this length before sending to the LLM.'),
    },
    handler: async (request, response) => {
      const llm = getLLMService();
      if (!llm.available()) {
        response.appendResponseLine(`AI disabled: ${llm.providerLabel()}`);
        response.appendResponseLine(
          'Hint: pass --enableAI and set the matching API key (e.g. OPENAI_API_KEY=...).',
        );
        return;
      }
      const code =
        request.params.code.length > request.params.maxChars
          ? request.params.code.slice(0, request.params.maxChars) +
            `\n/* …truncated, ${request.params.code.length - request.params.maxChars} more chars */`
          : request.params.code;
      const userPrompt = request.params.focus
        ? `Focus: ${request.params.focus}\n\n\`\`\`javascript\n${code}\n\`\`\``
        : `\`\`\`javascript\n${code}\n\`\`\``;
      const reply = await llm.chat(userPrompt, {
        systemPrompt: UNDERSTAND_PROMPT_SYSTEM,
      });
      response.appendResponseLine(`AI provider: ${llm.providerLabel()}`);
      response.appendResponseLine(reply);
    },
  });
}

function riskPanelTool() {
  return defineTool({
    name: 'risk_panel',
    description:
      'Aggregate hook events + a reverse task timeline into an LLM-synthesized risk panel: detection surface, crypto pipeline, parameter chain, stealth recommendations. Requires --enableAI.',
    annotations: {
      title: 'Risk Panel',
      category: ToolCategory.REVERSE_ENGINEERING,
      readOnlyHint: true,
    },
    schema: {
      taskId: zod
        .string()
        .optional()
        .describe('Reverse task ID to pull timeline events from.'),
      hookIds: zod
        .array(zod.string())
        .optional()
        .describe('Subset of hook IDs to include (default: all).'),
      hookLimitPerHook: zod
        .number()
        .int()
        .positive()
        .default(40)
        .describe('Max recent events per hook to include in the prompt.'),
      extraNotes: zod
        .string()
        .optional()
        .describe('Free-form notes (URL, observed UI behavior, etc).'),
    },
    handler: async (request, response, context) => {
      const llm = getLLMService();
      if (!llm.available()) {
        response.appendResponseLine(`AI disabled: ${llm.providerLabel()}`);
        return;
      }
      const sections: string[] = [];

      const mgr = getHookManager();
      const targetIds = request.params.hookIds ?? mgr.list().map(h => h.hookId);
      if (targetIds.length) {
        sections.push('## Hook signals');
        for (const id of targetIds) {
          const rec = mgr.get(id);
          if (!rec) continue;
          const events = await mgr.getData(id, context, {
            limit: request.params.hookLimitPerHook,
          });
          sections.push(`### ${id} [${rec.template}] ${rec.name}`);
          sections.push('```json');
          sections.push(JSON.stringify(events, null, 2));
          sections.push('```');
        }
      }

      if (request.params.taskId) {
        const store = getArtifactStore();
        try {
          const meta = await store.getMeta(request.params.taskId);
          const timeline = await store.readTimeline(request.params.taskId);
          sections.push('## Task');
          sections.push(`Title: ${meta.title}`);
          if (meta.target) sections.push(`Target: ${meta.target}`);
          if (meta.hypothesis) sections.push(`Hypothesis: ${meta.hypothesis}`);
          sections.push('### Timeline');
          sections.push('```json');
          sections.push(JSON.stringify(timeline.slice(-100), null, 2));
          sections.push('```');
        } catch (err) {
          sections.push(
            `(Task ${request.params.taskId} unavailable: ${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }

      if (request.params.extraNotes) {
        sections.push('## Extra notes');
        sections.push(request.params.extraNotes);
      }

      if (!sections.length) {
        response.appendResponseLine(
          'No signals to analyze. Provide taskId, hookIds, or extraNotes (or create hooks/tasks first).',
        );
        return;
      }

      const prompt = sections.join('\n');
      const reply = await llm.chat(prompt, {
        systemPrompt: RISK_PROMPT_SYSTEM,
      });
      response.appendResponseLine(`AI provider: ${llm.providerLabel()}`);
      response.appendResponseLine(reply);
    },
  });
}
