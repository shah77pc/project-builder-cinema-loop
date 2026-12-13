import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('./package.json', import.meta.url));
const ts = require('typescript');
const htmlInventory = fileURLToPath(new URL('./design-html.py', import.meta.url));
const scriptKinds = new Map([
  ['.js', ts.ScriptKind.JS], ['.mjs', ts.ScriptKind.JS], ['.cjs', ts.ScriptKind.JS],
  ['.jsx', ts.ScriptKind.JSX], ['.ts', ts.ScriptKind.TS], ['.tsx', ts.ScriptKind.TSX],
]);

export function inspectMarkup(html, includeDom = false) {
  const windows = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    const parser = spawn(windows ? 'py' : 'python3', [...(windows ? ['-3'] : []), '-X', 'utf8', htmlInventory], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const timer = setTimeout(() => parser.kill(), 5000);
    let output = '', diagnostic = '';
    parser.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    parser.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1000); });
    parser.stdin.on('error', reject);
    parser.once('error', error => {
      clearTimeout(timer);
      reject(new Error('The HTML inventory requires the local Python 3 runtime.', { cause: error }));
    });
    parser.once('close', status => {
      clearTimeout(timer);
      if (status !== 0) {
        reject(new Error('The HTML inventory failed.', { cause: diagnostic }));
        return;
      }
      try {
        const result = JSON.parse(output);
        if (result.error) throw new Error(result.error);
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    parser.stdin.end(JSON.stringify(includeDom ? { source: html, includeDom } : html));
  });
}

function propertyName(node) {
  if (node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node))) return node.text;
  return undefined;
}

function accessor(expression) {
  if (!expression) return undefined;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression)) return propertyName(expression.argumentExpression);
  return undefined;
}

function stringArgument(node) {
  const value = node.arguments[0];
  return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

function remember(set, value) {
  if (set.size < 36 && typeof value === 'string' && value.length > 0 && value.length <= 140) set.add(value);
}

function scriptFacts(file, kinds, facts, collectComponents) {
  const source = ts.createSourceFile(file.path, collectComponents ? file.content.slice(0, 100_000) : file.content,
    ts.ScriptTarget.Latest, false, kinds);
  const exports = new Set();
  const props = new Set();
  function recordExport(node) {
    const exported = node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    remember(exports, propertyName(node.name));
    if (node.declarationList) {
      for (const declaration of node.declarationList.declarations) {
        remember(exports, propertyName(declaration.name));
        recordBindings(declaration.initializer?.parameters);
      }
    }
    if (node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) remember(exports, 'default');
    recordBindings(node.parameters);
  }

  function recordBindings(parameters) {
    const first = parameters?.[0]?.name;
    if (first && ts.isObjectBindingPattern(first)) {
      for (const item of first.elements) remember(props, propertyName(item.propertyName ?? item.name));
    }
  }

  function visit(node) {
    if (!collectComponents && ts.isCallExpression(node)) {
      const call = accessor(node.expression);
      const value = stringArgument(node);
      if (call === 'querySelector' || call === 'querySelectorAll') remember(facts.selectors, value);
      if (call === 'getElementById' && value) remember(facts.selectors, `#${value}`);
    }
    if (collectComponents) {
      recordExport(node);
      if (ts.isExportAssignment(node)) remember(exports, 'default');
      if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          if (!element.isTypeOnly) remember(exports, element.name.text);
        }
      }
      if (ts.isInterfaceDeclaration(node) && /Props$/.test(node.name.text)) {
        for (const member of node.members) remember(props, propertyName(member.name));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!collectComponents) return null;
  return { path: file.path, exports: [...exports].slice(0, 20), props: [...props].slice(0, 20) };
}

export async function inspectDesignSource(files, components = []) {
  const entry = files.find(file => file.path === 'index.html');
  if (typeof entry?.content !== 'string') throw new Error('Add an index.html file to explore designs.');
  const { scripts, mainBlocks: _blocks, ownedLayoutTags: _layoutTags, ...markup } = await inspectMarkup(entry.content, true);
  const facts = { selectors: new Set() };
  for (const [index, content] of scripts.entries()) {
    scriptFacts({ path: `index.html <script> ${index + 1}`, content }, ts.ScriptKind.JS, facts, false);
  }
  for (const file of files) {
    const kind = scriptKinds.get(extname(file.path).toLowerCase());
    if (kind !== undefined) scriptFacts(file, kind, facts, false);
  }
  const componentFacts = [];
  for (const file of components.slice(0, 24)) {
    const kind = scriptKinds.get(extname(file.path).toLowerCase());
    if (kind !== undefined) componentFacts.push(scriptFacts(file, kind, facts, true));
  }
  return { ...markup, selectors: [...facts.selectors], components: componentFacts };
}
