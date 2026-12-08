import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtureOwners = new Set(['src/demo-events.ts', 'src/preview/fixtures.ts', 'src/agentmatrix/fixtures.ts']);
const fixturePath = path => /(?:^|\/)(?:fixtures(?:\/|\.|$)|demo-events(?:\.|$))/.test(path);

export function checkImports(file, source) {
  if (/\.test\.[cm]?[jt]sx?$/.test(file)) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const failures = [];
  function visit(node) {
    let specifier;
    let dynamic = false;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(tree) === 'require')) {
      specifier = node.arguments[0];
      dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    }
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const target = posix.normalize(posix.join(posix.dirname(file), specifier.text.split('?')[0]));
      if (fixturePath(target) && !fixtureOwners.has(file) && !(file === 'src/event-source.ts' && dynamic && /^src\/demo-events(?:\.ts)?$/.test(target))) {
        failures.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}: fixture import ${specifier.text} belongs in the explicit preview entry`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return failures;
}

export function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  }).sort();
}

export function vendorHashes(directory) {
  return Object.fromEntries(filesUnder(join(directory, 'vendor')).map(path => [relative(directory, path), createHash('sha256').update(readFileSync(path)).digest('hex')]));
}

export function checkRepository(directory = root) {
  const failures = filesUnder(join(directory, 'src')).filter(file => /\.[cm]?[jt]sx?$/.test(file))
    .flatMap(file => checkImports(relative(directory, file), readFileSync(file, 'utf8')));
  const expected = JSON.parse(readFileSync(join(directory, 'scripts/vendor-integrity.json'), 'utf8'));
  const actual = vendorHashes(directory);
  for (const file of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (expected[file] !== actual[file]) failures.push(`${file}: frozen vendor content changed; review the dependency upgrade and its integrity manifest together`);
  }
  const tree = ts.createSourceFile('project.ts', readFileSync(join(directory, 'src/exported-project.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
  let transport;
  function visit(node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(tree).replaceAll('"', '').replaceAll("'", '') === 'runtime' && ts.isObjectLiteralExpression(node.initializer)) {
      transport = node.initializer.properties.find(property => ts.isPropertyAssignment(property) && property.name.getText(tree).replaceAll('"', '').replaceAll("'", '') === 'transport');
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (!transport || !ts.isStringLiteral(transport.initializer) || transport.initializer.text !== 'replay') failures.push('src/exported-project.ts: preview runtime.transport must be the literal "replay"');
  return failures;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const failures = checkRepository();
  if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
  else console.log('Repository contracts passed (fixture boundaries, preview transport, vendor integrity).');
}
