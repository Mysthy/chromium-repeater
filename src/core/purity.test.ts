import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { test } from 'vitest';

// src/core and src/shared must run unchanged in a service worker, a UI page and Node, so they may use neither
// extension APIs (chrome / browser), DOM globals, nor the WXT framework. The scan walks the TypeScript syntax
// tree, so `chrome?.x`, `chrome['x']`, `typeof chrome`, `globalThis.chrome`, `(globalThis as any)['browser']`
// and type-position uses are all caught, while words inside comments and string literals are not.
const FORBIDDEN_GLOBALS = new Set(['chrome', 'browser', 'document', 'window', 'localStorage', 'sessionStorage', 'navigator', 'XMLHttpRequest']);
const GLOBAL_OBJECTS = new Set(['globalThis', 'self', 'global', 'window']);
const FORBIDDEN_MODULES = [/^wxt(?:\/|$)/, /^#imports$/, /^@wxt-dev\//, /^webextension-polyfill$/];

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) {
    node = node.expression;
  }
  return node;
}
function isNameOnly(node: ts.Identifier): boolean {
  const p = node.parent;
  return (ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isQualifiedName(p) && p.right === node)
    || ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p)
      || ts.isMethodSignature(p) || ts.isEnumMember(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && p.name === node)
    || (ts.isImportSpecifier(p) && p.propertyName === node) || (ts.isExportSpecifier(p) && p.propertyName === node)
    || (ts.isJsxAttribute(p) && p.name === node) || (ts.isBindingElement(p) && p.propertyName === node);
}

export function findViolations(source: string, fileName = 'file.ts'): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true,
    fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const report = (node: ts.Node, what: string) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    found.push(what + ' (line ' + (line + 1) + ')');
  };
  const checkModule = (node: ts.Node, specifier: string) => {
    if (FORBIDDEN_MODULES.some(pattern => pattern.test(specifier))) report(node, "import of '" + specifier + "'");
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text) && !isNameOnly(node)) report(node, 'use of ' + node.text);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = unwrap(node.expression);
      if (ts.isIdentifier(base) && GLOBAL_OBJECTS.has(base.text)) {
        if (ts.isPropertyAccessExpression(node)) {
          if (FORBIDDEN_GLOBALS.has(node.name.text)) report(node, base.text + '.' + node.name.text);
        } else {
          const arg = node.argumentExpression;
          if (!(ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) report(node, 'dynamic ' + base.text + '[...] access');
          else if (FORBIDDEN_GLOBALS.has(arg.text)) report(node, base.text + "['" + arg.text + "']");
        }
      }
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkModule(node, node.moduleSpecifier.text);
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      checkModule(node, node.moduleReference.expression.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      checkModule(node, node.argument.literal.text);
    }
    if (ts.isCallExpression(node) && node.arguments.length && ts.isStringLiteralLike(node.arguments[0])
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      checkModule(node, node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

async function sources(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await sources(path));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path);
  }
  return files;
}

test('core and shared modules do not touch extension APIs, DOM globals or the WXT framework', async () => {
  const roots = [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../shared/', import.meta.url))];
  const files = (await Promise.all(roots.map(sources))).flat();
  const names = files.map(file => relative(fileURLToPath(new URL('..', import.meta.url)), file).replace(/\\/g, '/'));
  for (const expected of ['core/diff.ts', 'core/http/parse.ts', 'core/export/har.ts', 'shared/db.ts', 'shared/settings.ts']) {
    assert.ok(names.includes(expected), 'scanner did not reach ' + expected);
  }
  for (const file of files) {
    assert.deepEqual(findViolations(await readFile(file, 'utf8'), file), [], file);
  }
});

test('the purity scanner detects every access style, in .ts and .tsx, and ignores comments and strings', () => {
  const bad = [
    'chrome.runtime.id', 'chrome?.runtime', "chrome['runtime']", 'const c = chrome;', 'typeof chrome', 'let x: typeof chrome.runtime',
    'browser.tabs', 'browser?.tabs', "browser['tabs']", 'globalThis.chrome', "globalThis['chrome']", "globalThis?.['browser']", 'globalThis?.browser',
    '(globalThis as any).chrome', "(globalThis as unknown as { x: 1 })['chrome']", 'self.browser', 'const k = "a"; globalThis[k]',
    'document.title', 'window.location', 'localStorage.getItem("a")', 'sessionStorage', 'navigator.userAgent', 'new XMLHttpRequest()',
    'const { chrome } = globalThis;', 'function f(window: unknown) {}', 'x(chrome)', 'let c: chrome.runtime.Port',
    "import { defineBackground } from 'wxt/utils/define-background';", "import 'wxt';", "export * from 'wxt/browser';", "import x = require('wxt');",
    "const m = await import('wxt')", "const r = require('#imports')", "import { browser } from '@wxt-dev/browser'", "import polyfill from 'webextension-polyfill'",
    "type T = import('wxt').Foo",
  ];
  for (const source of bad) assert.notDeepEqual(findViolations(source), [], source);
  assert.notDeepEqual(findViolations('const a = <div>{chrome.runtime.id}</div>;', 'a.tsx'), []);
  assert.notDeepEqual(findViolations('export const A = () => <p>{document.title}</p>;', 'a.tsx'), []);
  const fine = [
    '// chrome.runtime and document are mentioned in a comment', '/* window.location */ const a = 1;', "const s = 'chrome.runtime';",
    'const t = `uses document and window`;', 'const o = { chrome: 1, browser: 2, document: 3 }; o.chrome; o.window;', 'class A { document = 1; window() {} }',
    "const msg = 'The browser does not expose this.';", "import { x } from './chromeish';", "import { y } from 'idb';", 'const { a: chromeValue } = { a: 1 };',
    'const w = globalThis.structuredClone;', "const r = globalThis['Math']", 'enum E { window, document }',
  ];
  for (const source of fine) assert.deepEqual(findViolations(source), [], source);
});
