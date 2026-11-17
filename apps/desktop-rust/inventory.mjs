import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const revision = process.argv[2] ?? '4321c26';
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const commit = git('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).trim();
const files = git('ls-tree', '-r', '--name-only', commit, '--', 'server/src', 'apps/desktop/src')
  .trim().split('\n').filter(file => /^server\/src\/(routes\/[^/]+|local-service|index)\.ts$/.test(file)
    && !file.includes('.test.') || file === 'apps/desktop/src/main.ts');

const http = [];
const desktop = [];
const methods = new Set(['get', 'post', 'patch', 'put', 'delete', 'options', 'all', 'on']);
const literal = value => ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value);

function routePaths(expression) {
  if (literal(expression)) return [expression.text];
  if (!ts.isTemplateExpression(expression) || expression.templateSpans.length !== 1) return [];
  const [span] = expression.templateSpans;
  if (!ts.isIdentifier(span.expression)) return [];
  for (let ancestor = expression.parent; ancestor; ancestor = ancestor.parent) {
    if (!ts.isForOfStatement(ancestor) || !ts.isVariableDeclarationList(ancestor.initializer)) continue;
    const name = ancestor.initializer.declarations[0]?.name;
    if (!name || !ts.isIdentifier(name) || name.text !== span.expression.text) continue;
    const values = ts.isAsExpression(ancestor.expression) ? ancestor.expression.expression : ancestor.expression;
    if (!ts.isArrayLiteralExpression(values) || !values.elements.every(literal)) break;
    return values.elements.map(value => expression.head.text + value.text + span.literal.text);
  }
  return [];
}

for (const file of files) {
  const source = ts.createSourceFile(file, git('show', `${commit}:${file}`), ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length) {
      const { expression: owner, name } = node.expression;
      const method = name.text;
      const args = node.arguments;
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      if (file.startsWith('server/') && ts.isIdentifier(owner) && ['app', 'api'].includes(owner.text) && methods.has(method)) {
        const route = method === 'on' ? args[1] : args[0];
        if (route) {
          const paths = routePaths(route);
          const verb = method === 'on' ? args[0].getText(source) : method.toUpperCase();
          const prefix = file.includes('/routes/') || owner.text === 'api' ? '/api' : '';
          for (const endpoint of paths) http.push({ verb, path: `${prefix}${endpoint}`, file, line });
          if (!paths.length) http.push({ verb, expression: route.getText(source), file, line });
        }
      } else if (ts.isIdentifier(owner) && owner.text === 'ipcMain' && method === 'handle') {
        const channel = node.arguments[0];
        desktop.push({ channel: literal(channel) ? channel.text : channel.getText(source), file, line });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

const e = git('show', `${commit}:packages/core/src/sidebar-navigation.ts`);
const navigation = [...e.matchAll(/^\s*(?:"([^"\n]+)"|(\w+)): "([^"\n]+)"/gm)]
  .map(([, quoted, identifier, label]) => ({ id: quoted ?? identifier, label }));
process.stdout.write(JSON.stringify({ commit, navigation, http, desktop }, null, 2) + '\n');
