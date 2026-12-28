'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const script = fs.readFileSync(path.join(__dirname, '../public/js/bulk.js'), 'utf8');
function client() {
  // Run the queue with no mounted page. The fake API never accesses a real media host.
  const window = {};
  const document = { getElementById: () => null, querySelector: () => null };
  vm.runInNewContext(script, { window, document, URL, setInterval: () => 1, clearInterval() {} });
  return window.BMSBulk;
}
function options(api, left = null) {
  return { me: { quota: { left } }, api, paintUser() {}, toast() {}, preset: 'faster', normalize: true };
}

const a = 'https://youtu.be/abcDEF12345?si=share';
const b = 'https://www.youtube.com/watch?v=different01';
const c = 'https://soundcloud.com/artist/track';
const file = 'https://media.example.org/file.mp3?signature=fixture';

test('preview deduplicates video IDs and SoundCloud tracking links, and hides signed queries', () => {
  const result = client().parseLinks([
    '  ' + a, '', 'https://music.youtube.com/watch?v=abcDEF12345&t=9',
    'https://www.youtube.com/shorts/abcDEF12345', b, c, c + '?utm_source=copy', file,
  ].join('\r\n'));
  assert.equal(result.links.length, 4);
  assert.equal(result.duplicates, 3);
  assert.equal(result.invalid.length, 0);
  assert.equal(result.links[3].url, file);
  assert.ok(!result.links[3].name.includes('signature'));
});

test('bad inputs report their original line numbers before submission', () => {
  const result = client().parseLinks([a, '', 'not a link', 'javascript:alert(1)', 'https://www.youtube.com/playlist?list=xyz',
    'https://example.org', 'https://user:password@example.org/file.mp3', 'https://127.0.0.1/test.mp3',
    'https://soundcloud.com/artist/sets/list', 'https://youtu.be/no'].join('\n'));
  assert.deepEqual(Array.from(result.invalid), [3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(result.links.length, 1);
});

test('empty, oversized and over-quota batches make zero API calls', () => {
  const bulk = client();
  const settings = options(() => assert.fail('no network expected'), 1);
  assert.throws(() => bulk.startLinks('\n', settings), /valid link/);
  assert.throws(() => bulk.startLinks([a, b].join('\n'), settings), /Only 1/);
  assert.throws(() => bulk.startLinks(Array.from({length:51}, (_,i) => c + i).join('\n'), settings), /50/);
});

for (const mode of ['http', 'job']) {
  test('429 from ' + mode + ' skips the same provider while other links convert sequentially', async () => {
    const calls = [];
    const api = async (url, request) => {
      const limited = { code: 'YT_RATE_LIMIT', retryAfter: 300, error: 'Rate limited' };
      if (url === '/api/convert') {
        assert.equal(request.body.preset, 'faster');
        assert.equal(request.body.normalize, true);
        calls.push(request.body.url);
        if (mode === 'http' && request.body.url === a) throw Object.assign(new Error('429'), {status: 429, data: limited});
        return {jobId: calls.length};
      }
      assert.equal(url, '/api/jobs/' + calls.length);
      if (calls.length === 1) return { stage:'error', ...limited };
      return {stage:'done', parts: [{fileName:'test.ogg'}]};
    };
    const bulk = client();
    const settings = options(api, 4);
    await bulk.startLinks([a, a, b, c, file].join('\n'), settings);
    assert.deepEqual(calls, [a, c, file]);
    assert.equal(settings.me.quota.left, 2);
    assert.equal(bulk.isRunning(), false);
    assert.equal(bulk.retryPending(), true);
  });
}
