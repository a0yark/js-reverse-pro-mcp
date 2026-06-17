/**
 * @license
 * Copyright 2026
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted in spirit from NoOne-hub/JSReverser-MCP src/deobfuscate.ts (MIT).
 *
 * Two-level deobfuscation:
 *   - "fast"  Babel-based AST passes; pure Node, always available.
 *             - Inline string-array references (_0xabcd[idx] → "literal")
 *             - Constant folding (1 + 2 → 3)
 *             - Dead branch removal (if (false) { ... } → empty)
 *             - Identifier rename (_0xabcd → vN; preserves scope)
 *             - Bracket-to-dot member access where safe
 *   - "deep"  Optionally pipes through webcrack (dynamic import; optional dep).
 *             Falls back to "fast" with a notice if webcrack is not installed.
 */

import _generate from '@babel/generator';
import {parse} from '@babel/parser';
import _traverse from '@babel/traverse';
import * as t from '@babel/types';

// Babel ESM/CJS interop. The packages publish CommonJS modules with
// `module.exports = X`, which makes the default export show up under .default
// when importing from ESM. The runtime sometimes hands us the wrapper, hence
// the duck-typing fallback.
const generate: typeof _generate =
  // @ts-expect-error CJS interop: real export at runtime may be on .default.
  (_generate.default ?? _generate) as typeof _generate;
const traverse: typeof _traverse =
  // @ts-expect-error Same as above.
  (_traverse.default ?? _traverse) as typeof _traverse;

export type DeobfLevel = 'fast' | 'deep';

export interface DeobfReport {
  level: DeobfLevel;
  sizeBefore: number;
  sizeAfter: number;
  passes: Array<{name: string; changes: number}>;
  notices: string[];
  webcrackUsed?: boolean;
}

export interface DeobfResult {
  code: string;
  report: DeobfReport;
}

let svcSingleton: DeobfuscateService | undefined;

export class DeobfuscateService {
  async run(code: string, level: DeobfLevel = 'fast'): Promise<DeobfResult> {
    const sizeBefore = code.length;
    const notices: string[] = [];
    let webcrackUsed = false;
    let working = code;

    if (level === 'deep') {
      try {
        const wc = (await import('webcrack')) as {
          webcrack: (input: string) => Promise<{code: string}>;
        };
        const wcResult = await wc.webcrack(working);
        working = wcResult.code;
        webcrackUsed = true;
      } catch (err) {
        notices.push(
          `webcrack unavailable, falling back to fast level: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const passes: Array<{name: string; changes: number}> = [];
    const out = runFastPasses(working, passes);

    return {
      code: out,
      report: {
        level,
        sizeBefore,
        sizeAfter: out.length,
        passes,
        notices,
        webcrackUsed,
      },
    };
  }
}

export function getDeobfuscateService(): DeobfuscateService {
  if (!svcSingleton) {
    svcSingleton = new DeobfuscateService();
  }
  return svcSingleton;
}

function runFastPasses(code: string, passes: Array<{name: string; changes: number}>): string {
  let ast;
  try {
    ast = parse(code, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
      errorRecovery: true,
      plugins: [],
    });
  } catch (err) {
    passes.push({name: 'parse_error', changes: 0});
    throw new Error(
      `Failed to parse: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Pass 1: inline string array references.
  passes.push({
    name: 'inline_string_array',
    changes: inlineStringArrays(ast),
  });

  // Pass 2: constant folding for binary expressions on literals.
  passes.push({name: 'constant_fold', changes: foldConstants(ast)});

  // Pass 3: dead branch removal.
  passes.push({name: 'dead_branch', changes: removeDeadBranches(ast)});

  // Pass 4: rename _0xabcd-style identifiers.
  passes.push({name: 'rename_hex_idents', changes: renameHexIdentifiers(ast)});

  // Pass 5: bracket-to-dot for safe identifier-string accesses.
  passes.push({name: 'bracket_to_dot', changes: bracketToDot(ast)});

  const result = generate(ast, {
    comments: true,
    compact: false,
    retainLines: false,
  });
  return result.code;
}

function inlineStringArrays(ast: t.File): number {
  // Heuristic: find `var X = ['a','b','c']` followed by getter `function Y(idx){ return X[idx]; }`
  // and replace Y(idx) calls with the literal at X[idx].
  const arrays = new Map<string, string[]>();
  const getters = new Map<string, string>(); // getterName → arrayName

  traverse(ast, {
    VariableDeclarator(path) {
      const id = path.node.id;
      const init = path.node.init;
      if (!t.isIdentifier(id) || !t.isArrayExpression(init)) return;
      if (init.elements.length < 3) return;
      if (!init.elements.every(e => t.isStringLiteral(e))) return;
      arrays.set(id.name, init.elements.map(e => (e as t.StringLiteral).value));
    },
    FunctionDeclaration(path) {
      // function getter(idx) { return ARR[idx]; }
      const name = path.node.id?.name;
      if (!name || path.node.params.length !== 1) return;
      const body = path.node.body.body;
      if (body.length !== 1) return;
      const ret = body[0];
      if (!t.isReturnStatement(ret) || !ret.argument) return;
      if (!t.isMemberExpression(ret.argument)) return;
      const obj = ret.argument.object;
      if (!t.isIdentifier(obj) || !arrays.has(obj.name)) return;
      getters.set(name, obj.name);
    },
  });

  if (!getters.size) return 0;

  let changes = 0;
  traverse(ast, {
    CallExpression(path) {
      const callee = path.node.callee;
      if (!t.isIdentifier(callee) || !getters.has(callee.name)) return;
      const arrName = getters.get(callee.name)!;
      const arr = arrays.get(arrName);
      if (!arr) return;
      const args = path.node.arguments;
      if (args.length !== 1) return;
      let idx: number | undefined;
      const a = args[0];
      if (t.isNumericLiteral(a)) idx = a.value;
      else if (t.isStringLiteral(a) && /^\d+$/.test(a.value)) idx = parseInt(a.value, 10);
      if (idx === undefined || idx < 0 || idx >= arr.length) return;
      path.replaceWith(t.stringLiteral(arr[idx]));
      changes++;
    },
  });
  return changes;
}

function foldConstants(ast: t.File): number {
  let changes = 0;
  traverse(ast, {
    BinaryExpression: {
      exit(path) {
        const {left, right, operator} = path.node;
        if (!t.isLiteral(left) || !t.isLiteral(right)) return;
        try {
          const l = literalValue(left);
          const r = literalValue(right);
          if (l === undefined || r === undefined) return;
          let out: unknown;
          switch (operator) {
            case '+': out = (l as number) + (r as number); break;
            case '-': out = (l as number) - (r as number); break;
            case '*': out = (l as number) * (r as number); break;
            case '/': out = (l as number) / (r as number); break;
            case '%': out = (l as number) % (r as number); break;
            case '==': out = l == r; break;
            case '===': out = l === r; break;
            case '!=': out = l != r; break;
            case '!==': out = l !== r; break;
            case '<': out = (l as number) < (r as number); break;
            case '>': out = (l as number) > (r as number); break;
            case '<=': out = (l as number) <= (r as number); break;
            case '>=': out = (l as number) >= (r as number); break;
            case '&': out = (l as number) & (r as number); break;
            case '|': out = (l as number) | (r as number); break;
            case '^': out = (l as number) ^ (r as number); break;
            case '<<': out = (l as number) << (r as number); break;
            case '>>': out = (l as number) >> (r as number); break;
            default: return;
          }
          if (typeof out === 'number') {
            path.replaceWith(t.numericLiteral(out));
          } else if (typeof out === 'string') {
            path.replaceWith(t.stringLiteral(out));
          } else if (typeof out === 'boolean') {
            path.replaceWith(t.booleanLiteral(out));
          } else {
            return;
          }
          changes++;
        } catch {
          // ignore
        }
      },
    },
  });
  return changes;
}

function literalValue(node: t.Node): unknown {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isNumericLiteral(node)) return node.value;
  if (t.isBooleanLiteral(node)) return node.value;
  if (t.isNullLiteral(node)) return null;
  return undefined;
}

function removeDeadBranches(ast: t.File): number {
  let changes = 0;
  traverse(ast, {
    IfStatement(path) {
      const test = path.node.test;
      if (t.isBooleanLiteral(test)) {
        if (test.value) {
          if (t.isBlockStatement(path.node.consequent)) {
            path.replaceWithMultiple(path.node.consequent.body);
          } else {
            path.replaceWith(path.node.consequent);
          }
          changes++;
        } else if (path.node.alternate) {
          if (t.isBlockStatement(path.node.alternate)) {
            path.replaceWithMultiple(path.node.alternate.body);
          } else {
            path.replaceWith(path.node.alternate);
          }
          changes++;
        } else {
          path.remove();
          changes++;
        }
      }
    },
  });
  return changes;
}

function renameHexIdentifiers(ast: t.File): number {
  // Rename _0xABCDEF-style identifiers to v1, v2, ... per binding.
  const HEX_RE = /^_0x[0-9a-fA-F]{3,}$/;
  let counter = 0;
  let changes = 0;
  const renamed = new Set<string>();

  traverse(ast, {
    Scope(path) {
      const bindings = path.scope.bindings;
      for (const name of Object.keys(bindings)) {
        if (!HEX_RE.test(name)) continue;
        if (renamed.has(name)) continue;
        const newName = `v${++counter}`;
        path.scope.rename(name, newName);
        renamed.add(name);
        changes++;
      }
    },
  });
  return changes;
}

function bracketToDot(ast: t.File): number {
  // x['foo'] → x.foo when 'foo' is a valid identifier.
  let changes = 0;
  const idRe = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  traverse(ast, {
    MemberExpression(path) {
      const node = path.node;
      if (!node.computed) return;
      if (!t.isStringLiteral(node.property)) return;
      if (!idRe.test(node.property.value)) return;
      node.computed = false;
      node.property = t.identifier(node.property.value);
      changes++;
    },
  });
  return changes;
}
