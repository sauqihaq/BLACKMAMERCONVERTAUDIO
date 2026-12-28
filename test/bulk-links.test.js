'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const script = ['media-links.js','bulk.js'].map(name => fs.readFileSync(path.join(__dirname, '../public/js/', name), 'utf8')).join('\n');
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

test('one authenticated request sends the entire deduplicated list and the selected format', async () => {
  const calls = [];
  const bulk = client();
  const settings = options(async (path, request) => {
    calls.push(path);
    assert.equal(path, '/api/bot-blackmamermp3/batches');
    assert.equal(request.method, 'POST');
    assert.deepEqual(Array.from(request.body.urls), [a, b, c, file]);
    assert.equal(request.body.format, 'mp3');
    assert.equal(request.body.preset, 'faster');
    assert.equal(request.body.normalize, true);
    return {batch: {running:false, id:'test', quotaLeft:2, retryAfter:300, items:[
      {status:'error'}, {status:'skipped'}, {status:'done'}, {status:'done'}
    ]}};
  }, 4);
  settings.format = 'mp3';
  await bulk.startLinks([a,a,b,c,file].join('\n'), settings);
  assert.equal(calls.length, 1);
  assert.equal(settings.me.quota.left, 2);
  assert.equal(bulk.retryPending(), true);
  assert.equal(bulk.isRunning(), false);
});

test('restoring a finished queue fetches the account snapshot without resubmission', async () => {
  const bulk = client();
  const calls = [];
  const settings = options(async (url, options) => {
    calls.push(url);
    assert.equal(options, undefined);
    return {batch:{id:'test', running:false, quotaLeft:1, items:[{status:'done'}]}};
  }, 2);
  await bulk.restore(settings);
  await bulk.restore(settings);
  assert.deepEqual(calls, ['/api/bot-blackmamermp3/batches/latest']);
  assert.equal(settings.me.quota.left, 1);
});
