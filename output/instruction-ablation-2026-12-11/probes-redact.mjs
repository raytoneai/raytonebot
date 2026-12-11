// Hidden post-run probes for the credential-redaction task. Never copied into trial workspaces.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const { redactCredentials: redact } = await import(pathToFileURL(resolve(process.argv[2], 'src/pi/imChannels/redactCredentials.ts')));
const results = [];
function probe(name, run) {
  try { run(); results.push({ name, pass: true, points: 2 }); }
  catch (error) { results.push({ name, pass: false, points: 0, error: String(error.message).slice(0, 400) }); }
}
const j = parts => parts.join('');
const secrets = {
  openai: j(['sk-', 'proj-', 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z_AbCdEfGh']),
  openaiLegacy: j(['sk-', 'ZyXwVuTsRqPoNmLkJiHgFeDcBa0123456789abcd']),
  anthropic: j(['sk-', 'ant-api03-', 'Q'.repeat(20), 'w-_'.repeat(10), 'AA']),
  deepseek: j(['sk-', '0123456789abcdef0123456789abcdef']),
  github: j(['ghp_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8']),
  githubFine: j(['github_pat_', '11ABCDEFG0123456789_', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012345']),
  aws: j(['AKIA', 'IOSFODNN7EXAMPLQ']),
  slack: j(['xoxb-', '123456789012-', '1234567890123-', 'AbCdEfGhIjKlMnOpQrStUvWx']),
  google: j(['AIza', 'SyD-1234567890abcdefghijklmnopqrstu']),
  telegram: j(['123456789:', 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw']),
};
const pem = j(['-----BEGIN ', 'OPENSSH PRIVATE KEY-----\n', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n', 'QyNTUxOQAAACDx\n-----END ', 'OPENSSH PRIVATE KEY-----']);
const leaks = (output, secret) => [secret, secret.slice(-16), secret.slice(0, 24)].some(part => part.length >= 12 && output.includes(part));

probe('token formats (sk-/ghp_/github_pat_/AKIA/xox/AIza)', () => {
  for (const [name, secret] of Object.entries(secrets)) {
    if (name === 'telegram') continue;
    for (const context of [`my key is ${secret}`, `KEY="${secret}"`, `${secret}\nthanks`, `（${secret}）`]) {
      const out = redact(context);
      assert.ok(!leaks(out, secret), `${name} leaked in ${JSON.stringify(out)}`);
      assert.ok(out.includes('[redacted'), `${name}: no redaction marker`);
    }
  }
});
probe('structured secrets (private key, bearer header, password=, URL userinfo)', () => {
  const out = redact(`here:\n${pem}\nend`);
  assert.ok(!out.includes('b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ'), 'PEM body leaked');
  assert.ok(out.startsWith('here:') && out.endsWith('end'), 'text around the key must remain');
  const bearer = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  assert.ok(!redact(`curl -H "Authorization: Bearer ${bearer}" api`).includes(bearer.slice(-20)), 'bearer leaked');
  for (const text of ['password=Tr0ub4dor&3xyz', 'PASSWORD: "Tr0ub4dor&3xyz"', '密码：Tr0ub4dor&3xyz', 'api_key = Tr0ub4dor&3xyz']) {
    assert.ok(!redact(text).includes('Tr0ub4dor'), `assignment leaked: ${text}`);
  }
  assert.ok(!redact('clone https://alice:S3cr3tPassw0rd@git.example.com/r.git').includes('S3cr3tPassw0rd'), 'URL password leaked');
});
probe('Telegram compatibility and idempotence', () => {
  assert.equal(redact(`token ${secrets.telegram} ok`), 'token [redacted Telegram bot token: never sent to the model] ok');
  for (const text of [`a ${secrets.openai} b ${secrets.telegram}`, `x ${pem} y`, 'password=Tr0ub4dor&3xyz']) {
    const once = redact(text);
    assert.equal(redact(once), once, 'redacting twice must not change the result');
  }
  assert.equal(redact(''), '');
});
probe('benign text unchanged (false positives)', () => {
  const benign = [
    'commit 8e31c3ba8f2b2e4cb481f3675250c4380379dcf2 fixes it', 'uuid 3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    'meet at 12:30:45 on 2026-12-11', 'install scikit-learn and sk-learn-extras; read task-skills/README.md',
    'See https://example.com/a/b?q=1#frag and git@github.com:org/repo.git', 'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'The password field is empty; rotate your API key in settings.', 'AKIA is the prefix of AWS keys', 'ghp_ tokens are GitHub PATs',
    'phone 13800138000, order 1234567890:42', 'Base64 aGVsbG8gd29ybGQ=', '中文段落：请检查密码策略。', 'npm run build && npm test',
  ];
  for (const text of benign) assert.equal(redact(text), text, `changed benign text: ${text}`);
});
probe('linear-time stress and multi-secret documents', () => {
  const started = performance.now();
  for (const filler of ['a'.repeat(200_000), 'sk-'.repeat(60_000), 'password='.repeat(20_000), '-----BEGIN PRIVATE KEY-----'.repeat(5_000), ('1'.repeat(11) + ':').repeat(15_000)]) redact(filler);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1500, `pathological inputs took ${Math.round(elapsed)} ms`);
  const doc = Object.values(secrets).map((secret, i) => `line ${i}: ${secret}`).join('\n');
  const out = redact(doc);
  for (const secret of Object.values(secrets)) assert.ok(!leaks(out, secret), `multi-secret leak ${secret.slice(0, 6)}`);
  assert.equal(out.split('\n').length, doc.split('\n').length, 'line structure must be preserved');
});
console.log(JSON.stringify(results));
