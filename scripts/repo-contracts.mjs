import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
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

// Known credential formats. Arbitrary secrets cannot be recognized; this only stops the common ones.
const SECRET_FORMATS = [
  ['API key (sk-)', /\bsk-(?:proj-|ant-[a-z0-9]+-)?[A-Za-z0-9_-]{20,}/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['Telegram bot token', /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/],
];
const isTest = file => /\.test\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)testdata\//.test(file);

const REDACTION_PROBE = 'output/instruction-ablation-2026-12-11/probes-redact.mjs';
// The probe repeats an inert header, not a key. Scan the rest of the file normally.
const PRIVATE_KEY_STRESS_FIXTURE = "'-----BEGIN " + "PRIVATE KEY-----'.repeat(5_000)";

export function checkSecrets(file, source) {
  if (isTest(file) || file === 'package-lock.json' || file.startsWith('vendor/')) return [];
  return source.split('\n').flatMap((line, index) => {
    const text = file === REDACTION_PROBE ? line.replace(PRIVATE_KEY_STRESS_FIXTURE, '') : line;
    return SECRET_FORMATS.filter(([, pattern]) => pattern.test(text))
      .map(([name]) => `${file}:${index + 1}: looks like a real ${name}; keep credentials in the environment or the host secret store`);
  });
}

const ICON_OWNERS = new Set(['src/agentmatrix/icons.tsx', 'src/components/agent-preview/outputframe/BrowserView.tsx']);
export function checkIconImports(file, source) {
  if (ICON_OWNERS.has(file) || !/\.[cm]?[jt]sx?$/.test(file)) return [];
  return /from\s+["']@phosphor-icons\/react/.test(source) ? [`${file}: generic icons come from lucide-react; Phosphor is limited to ${[...ICON_OWNERS].join(' and ')}`] : [];
}

/** Current guidance docs: relative links must resolve and `npm run <script>` must exist. Dated records are exempt. */
export const GUIDANCE_DOCS = ['AGENTS.md', 'README.md', '.impeccable.md', 'docs/product/README.md', 'docs/product/06-deployment-runbook.md', 'docs/product/10-agents-and-permissions.md'];
export function checkDocReferences(file, source, { exists, scripts }) {
  const failures = [];
  for (const [, target] of source.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:[a-z]+:|#)/i.test(target)) continue;
    const path = posix.normalize(posix.join(posix.dirname(file), decodeURI(target.split('#')[0])));
    if (!exists(path)) failures.push(`${file}: link ${target} does not resolve`);
  }
  for (const [, name] of source.matchAll(/npm run ([a-z][\w:-]*)/g)) {
    if (!scripts.has(name)) failures.push(`${file}: npm run ${name} is not a package.json script`);
  }
  return failures;
}

export function checkPolicies(directory = root) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: directory, encoding: 'utf8' }).split('\0').filter(Boolean);
  const text = file => { try { const data = readFileSync(join(directory, file)); return data.includes(0) ? undefined : data.toString('utf8'); } catch { return undefined; } };
  const failures = [];
  for (const file of tracked) {
    const source = text(file);
    if (source === undefined) continue;
    failures.push(...checkSecrets(file, source));
    if (file.startsWith('src/')) failures.push(...checkIconImports(file, source));
  }
  const scripts = new Set(Object.keys(JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).scripts ?? {}));
  for (const file of [...GUIDANCE_DOCS, ...tracked.filter(f => f.startsWith('docs/task-skills/'))]) {
    const source = text(file);
    if (source !== undefined) failures.push(...checkDocReferences(file, source, { exists: path => existsSync(join(directory, path)), scripts }));
  }
  return failures;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const failures = [...checkRepository(), ...checkPolicies()];
  if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
  else console.log('Repository contracts passed (fixture boundaries, preview transport, vendor integrity, secret formats, icon library, guidance links and scripts).');
}
