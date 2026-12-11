import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const { partialJsonString: read } = await import(pathToFileURL(resolve(process.argv[2], 'src/runtime/liveHtmlWrite.ts')));
const results = [];
function probe(name, run) {
  try { run(); results.push({ name, pass: true, points: 2 }); }
  catch (error) { results.push({ name, pass: false, points: 0, error: error.message }); }
}
probe('root-only lookup', () => {
  assert.equal(read('{"nested":{"content":"wrong"},"content":"right"}', 'content'), 'right');
  assert.equal(read('{"nested":[{"path":"wrong.html"}],"path":"right.html"}', 'path', true), 'right.html');
  assert.equal(read('{"nested":{"content":"wrong"}}', 'content'), undefined);
  assert.equal(read('[{"content":"wrong"}]', 'content'), undefined);
  assert.equal(read('{"note":"a \\"content\\": \\"wrong\\"","content":"right"}', 'content'), 'right');
  assert.equal(read('{"content":4}', 'content'), undefined);
});
probe('legal escapes and field names', () => {
  for (const text of ['quote"slash\\/\n\r\t\b\f', 'café 中文', '']) {
    assert.equal(read(JSON.stringify({ content: text }), 'content', true), text);
  }
  assert.equal(read('{"a+b":"literal"}', 'a+b'), 'literal');
  assert.equal(read('{"con\\u0074ent":"escaped key"}', 'content'), 'escaped key');
});
probe('incomplete and invalid escapes', () => {
  for (const suffix of ['\\', '\\u', '\\u0', '\\u00', '\\u004', '\\q', '\\u00ZZ']) {
    assert.equal(read('{"content":"safe' + suffix, 'content'), 'safe');
    assert.equal(read('{"content":"safe' + suffix, 'content', true), undefined);
  }
  assert.equal(read('{"content":"safe', 'content', true), undefined);
  assert.equal(read('{"content":"safe"', 'content', true), 'safe');
});
probe('Unicode chunk boundaries', () => {
  const prefix = '{"content":"x';
  const encoded = '\\uD83D\\uDE00';
  for (let end = 1; end < encoded.length; end++) assert.equal(read(prefix + encoded.slice(0, end), 'content'), 'x', 'boundary ' + end);
  assert.equal(read(prefix + encoded, 'content'), 'x😀');
  for (const invalid of ['\\uDE00', '\\uD83Dx', '\\uD83D"']) assert.equal(read(prefix + invalid, 'content'), 'x');
  assert.equal(read(prefix + '\ud83d', 'content'), 'x');
  assert.equal(read(prefix + '😀', 'content'), 'x😀');
});
probe('generated nested/string-decoy stress', () => {
  for (let i = 0; i < 100; i++) {
    const value = `value ${i} " quote \\ slash \n line`;
    const input = JSON.stringify({ nested: { content: 'wrong', items: [{ content: 'wrong2' }] }, note: '"content":"wrong3"', content: value });
    assert.equal(read(input, 'content', true), value);
    const start = input.lastIndexOf(',"content":');
    for (let end = 0; end < start; end += 7) assert.equal(read(input.slice(0, end), 'content'), undefined);
  }
});
console.log(JSON.stringify(results));
