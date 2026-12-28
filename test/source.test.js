'use strict';

// No network or real credentials. Only the source subprocess is stubbed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const childProcess = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

function loadConverter(t, respond, worker = '') {
  const calls = [];
  const original = childProcess.spawn;
  const env = process.env;
  process.env = { ...env, YTDLP_COOKIES: '', YTDLP_COOKIES_FILE: '', YTDLP_EXTRA_ARGS: '', YOUTUBE_SOURCE_PATH: worker };
  childProcess.spawn = (bin, args, options) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      const { stdout = '', stderr = '', code = 0 } = respond(args, bin, options);
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit('close', code);
    });
    return child;
  };
  const mod = require.resolve('../lib/convert');
  delete require.cache[mod];
  const convert = require(mod);
  childProcess.spawn = original;
  t.after(() => {
    process.env = env;
    delete require.cache[mod];
  });
  return { convert, calls };
}

const youtube = 'https://youtu.be/test-fixture';

test('worker failures are classified by stage without logging URLs or raw diagnostics', async (t) => {
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  const url = 'https://youtu.be/abcDEF12345?si=private';
  let diagnostic;
  const { convert, calls } = loadConverter(t, () => ({
    code: 1, stderr: 'private-diagnostic\n' + diagnostic + '\n',
  }), 'fixture-worker');
  const cases = [
    ['metadata VERIFICATION 200', 'SOURCE_VERIFICATION'],
    ['metadata WATCH_PAGE 200', 'SOURCE_METADATA'],
    ['metadata FIELDS 200', 'SOURCE_METADATA'],
    ['metadata DNS 0', 'SOURCE_NETWORK'],
    ['metadata TLS 0', 'SOURCE_NETWORK'],
    ['metadata VIDEO_UNAVAILABLE 200', 'SOURCE_VIDEO_UNAVAILABLE'],
    ['metadata TIMEOUT 0', 'SOURCE_TIMEOUT'],
    ['manifest FORBIDDEN 403', 'SOURCE_FORBIDDEN'],
    ['manifest NO_AUDIO 200', 'SOURCE_NO_AUDIO'],
    ['manifest UNPLAYABLE 200', 'SOURCE_UNPLAYABLE'],
    ['manifest PARSE 200', 'SOURCE_STREAM'],
    ['transfer IO 200', 'SOURCE_RUNTIME'],
    ['transfer RATE_LIMIT 429', 'YT_RATE_LIMIT'],
  ];
  for (const [detail, code] of cases) {
    diagnostic = 'YTERR ' + detail;
    await assert.rejects(detail.startsWith('metadata') ? convert.metadata(url) : convert.extract(url, '.'), {code});
    assert.match(lines.at(-1), new RegExp('stage=' + detail.split(' ')[0] + ' .*code=' + code));
  }
  await assert.rejects(convert.metadata(url), {code: 'YT_RATE_LIMIT'});
  assert.equal(calls.length, cases.length);
  assert.doesNotMatch(lines.join(' '), /private|abcDEF12345|youtu\.be/);
});

test('YoutubeExplode receives just the video ID, no share parameters or server credentials', async (t) => {
  const worker = 'fixture-worker';
  const { convert, calls } = loadConverter(t, (args, bin, options) => {
    assert.equal(bin, worker);
    assert.deepEqual(args, ['abcDEF12345']);
    assert.equal(options.env.YTDLP_COOKIES, undefined);
    assert.equal(options.env.ADMIN_PASSWORD, undefined);
    return { stdout: JSON.stringify({ title: 'Fixture', duration: 12 }) };
  }, worker);
  for (const url of ['https://youtu.be/abcDEF12345?si=private', 'https://youtube.com/watch?v=abcDEF12345',
    'https://www.youtube.com/shorts/abcDEF12345']) {
    assert.equal((await convert.metadata(url)).durationSec, 12);
  }
  await assert.rejects(convert.metadata('https://youtube.com/playlist?list=none'), {code: 'SOURCE_INVALID_URL'});
  assert.equal(calls.length, 3);
});

test('YoutubeExplode stops after 429, without retry or fallback, and leaves other sources available', async (t) => {
  const { convert, calls } = loadConverter(t, (args, bin) => {
    if (bin === 'fixture-worker') {
      assert.deepEqual(args, ['abcDEF12345', path.resolve('.')]);
      return {code: 1, stderr: 'HTTP 429'};
    }
    assert.equal(args.at(-1), 'https://soundcloud.com/example/test');
    return {stdout: '{"title":"Fixture"}'};
  }, 'fixture-worker');
  await assert.rejects(convert.extract('https://youtu.be/abcDEF12345', '.'), {code:'YT_RATE_LIMIT'});
  await assert.rejects(convert.metadata('https://youtu.be/abcDEF12345'), {code:'YT_RATE_LIMIT'});
  assert.equal(calls.length, 1);
  assert.equal((await convert.metadata('https://soundcloud.com/example/test')).title, 'Fixture');
  assert.equal(calls.length, 2);
});

test('429 warning wins over the final verification error and pauses only YouTube', async (t) => {
  const { convert, calls } = loadConverter(t, () => ({
    code: 1,
    stderr: 'WARNING: [youtube] HTTP Error 429: Too Many Requests\n' +
      'ERROR: Sign in to confirm you’re not a bot. private-diagnostic',
  }));
  await assert.rejects(convert.extract(youtube, '.'), (err) => {
    assert.equal(err.code, 'YT_RATE_LIMIT');
    assert.ok(err.retryAfter > 0 && err.retryAfter <= 300);
    assert.doesNotMatch(err.message, /cookies|expired|private-diagnostic/i);
    return true;
  });
  await assert.rejects(convert.metadata('https://www.youtube.com/watch?v=fixture'), { code: 'YT_RATE_LIMIT' });
  assert.equal(calls.length, 1);
  assert.equal(convert.sourcePause('https://soundcloud.com/test'), null);
  assert.equal(convert.sourcePause('https://notyoutube.com'), null);
  const now = Date.now;
  try {
    Date.now = () => now() + 301000;
    assert.equal(convert.sourcePause(youtube), null);
  } finally {
    Date.now = now;
  }
});

for (const [message, code] of [
  ['Sign in to confirm you’re not a bot', 'SOURCE_VERIFICATION'],
  ['HTTP Error 403: Forbidden', 'SOURCE_FORBIDDEN'],
  ['This does not look like a Netscape format cookies file', 'SOURCE_CONFIG'],
  ['Requested format is not available', 'SOURCE_UNAVAILABLE'],
]) {
  test(code + ' ends the job once without exposing raw diagnostics', async (t) => {
    const { convert, calls } = loadConverter(t, () => ({
      code: 1, stderr: 'ERROR: ' + message + ' private-diagnostic',
    }));
    await assert.rejects(convert.extract(youtube, '.'), (error) => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /private-diagnostic|expired/);
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(convert.sourcePause(youtube), null);
  });
}

test('one process returns metadata and the final file alongside progress', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bms-test-'));
  const filepath = path.join(dir, 'source.ogg');
  fs.writeFileSync(filepath, '');
  t.after(() => { fs.unlinkSync(filepath); fs.rmdirSync(dir); });
  const { convert, calls } = loadConverter(t, () => ({
    stdout: '[download] 100% of 10KiB\n' + JSON.stringify({ filepath, title: 'Test\t音', uploader: 'Local', duration: 4.6 }),
  }));
  const result = await convert.extract(youtube, dir);
  assert.equal(result.filePath, filepath);
  assert.equal(result.meta.title, 'Test\t音');
  assert.equal(result.meta.artist, 'Local');
  assert.equal(result.meta.durationSec, 4.6);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].some((item) => item.startsWith('after_move:')));
  assert.ok(!calls[0].includes('--simulate'));
});

test('Check requires usable formats and does not download', async (t) => {
  const { convert, calls } = loadConverter(t, () => ({ stdout: '{"title":"Local"}\n' }));
  assert.equal((await convert.metadata(youtube)).title, 'Local');
  assert.ok(calls[0].includes('--simulate'));
  assert.ok(!calls[0].includes('--ignore-no-formats-error'));
});
