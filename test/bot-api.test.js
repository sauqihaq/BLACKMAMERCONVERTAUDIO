'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { spawnSync } = require('node:child_process');
const { createQueue } = require('../lib/bot-blackmamermp3');

test('bot processes one row at a time, sharing turns and releasing failed accounts', async () => {
  const q = createQueue();
  const order = [];
  let outstanding = 0;
  const next = name => async () => {
    assert.equal(++outstanding, 1);
    order.push(name);
    await delay(5);
    outstanding--;
    return order.length === 1;
  };
  q.add('A', next('A'), assert.fail);
  q.add('B', next('B'), assert.fail);
  q.add('C', () => { throw Error('test'); }, () => order.push('caught'));
  assert.equal(q.check('A').status, 409);
  for (let n = 0; n < 100 && q.check('A'); n++) await delay(10);
  assert.deepEqual(order, ['A','B','caught','A']);
  assert.equal(q.check('C'), null);
});

test('authenticated bot API converts without polling, restores results, and isolates accounts', async t => {
  const password = crypto.randomUUID();
  Object.assign(process.env, {
    ADMIN_USERNAME:'fixture', ADMIN_PASSWORD:password, KEY_SECRET:crypto.randomUUID(),
    SESSION_SECRET:crypto.randomUUID(), UPSTASH_REDIS_REST_URL:'', KV_REST_API_URL:'',
    BASE_URL:'http://127.0.0.1', YOUTUBE_SOURCE_PATH:'', ALLOW_DEV_LOGIN:'0',
  });
  const config = require('../config');
  const dir = config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bms-bot-'));
  config.outDir = path.join(dir, 'out');
  config.tmpDir = path.join(dir, 'tmp');
  const convert = require('../lib/convert');
  const media = require('../lib/direct-media');
  const calls = [];
  const api = '/api/bot-blackmamermp3/batches';
  const yt = 'https://youtu.be/abcDEF12345';
  const other = 'https://www.youtube.com/watch?v=otherTest12';
  const files = [440, 880].map(hz => 'https://media.example.org/tone-' + hz + '.wav?signature=hidden');
  // No network media requests. Only the source adapters are replaced; FFmpeg is real.
  t.mock.method(convert, 'extract', async url => {
    calls.push(url);
    throw Object.assign(new Error('Verification required'), {code:'SOURCE_VERIFICATION'});
  });
  t.mock.method(media, 'read', async (url, work) => {
    calls.push(url);
    await delay(100);
    const name = path.basename(new URL(url).pathname);
    const filePath = path.join(work, 'source.media');
    fs.copyFileSync(path.join(__dirname, '../public/media/bot-test', name), filePath);
    return {filePath, meta:{title:'Same title', durationSec:1}};
  });
  const server = require('../server').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await fs.promises.rm(dir, {recursive:true, force:true, maxRetries:3});
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (route, cookie = '', body) => fetch(base + route, {
    method: body ? 'POST' : 'GET', headers:{cookie,'content-type':'application/json'},
    body: body ? JSON.stringify(body) : undefined,
  });
  const login = await call('/auth/admin-login', '', {username:'fixture', password});
  const admin = login.headers.get('set-cookie').split(';')[0];
  const register = await call('/auth/register', '', {username:'tester', password, device:crypto.randomUUID()});
  const user = register.headers.get('set-cookie').split(';')[0];
  assert.equal((await call(api + '/latest')).status, 401);
  assert.equal((await call(api, user, {urls:[yt,other,...files]})).status, 402);
  for (const urls of [[], Array(51).fill(yt), ['https://127.0.0.1/file.mp3'], [yt+'\n'+other]]) {
    assert.equal((await call(api, admin, {urls})).status, 400);
  }
  const accepted = await call(api, admin, {urls:[yt,yt+'?si=tracking',other,...files], format:'mp3'});
  assert.equal(accepted.status, 202);
  const {batch} = await accepted.json();
  assert.equal(batch.items.length, 4);
  assert.equal(batch.running, true);
  assert.equal(JSON.stringify(batch).includes('signature'), false);
  const route = api + '/' + batch.id;
  assert.equal((await call(route, user)).status, 404);
  assert.equal((await call(route + '/stop', user, {})).status, 404);
  assert.equal((await call(api, admin, {urls:files})).status, 409);
  // Do not poll or ask for the next job. Both files must finish on their own.
  for (let n = 0; n < 300 && fs.readdirSync(config.outDir).length < 2; n++) await delay(50);
  await delay(80);
  const {batch:done} = await (await call(api + '/latest', admin)).json();
  assert.deepEqual(calls, [yt,...files]);
  assert.deepEqual(done.items.map(x => x.status), ['error','skipped','done','done']);
  assert.equal(done.running, false);
  const results = done.items.flatMap(x => x.parts);
  assert.notEqual(results[0].url, results[1].url);
  for (const output of results) {
    assert.match(output.fileName, /\.mp3$/);
    assert.equal((await call(output.url, user)).status, 404);
    const download = await call(output.url, admin);
    assert.equal(download.status, 200);
    assert.equal((await download.arrayBuffer()).byteLength, output.bytes);
    const result = spawnSync(convert.FFPROBE, ['-v','error','-select_streams','a:0','-show_entries',
      'stream=codec_name,bit_rate','-of','json',path.join(config.outDir,output.fileName)], {encoding:'utf8', windowsHide:true});
    const [stream] = JSON.parse(result.stdout).streams;
    assert.equal(stream.codec_name,'mp3');
    assert.equal(Number(stream.bit_rate),192000);
  }
  const retry = await call(route + '/retry', admin, {});
  assert.equal(retry.status, 202);
  await delay(100);
  assert.deepEqual(calls, [yt, ...files, yt]);
  const final = await (await call(route,admin)).json();
  assert.deepEqual(final.batch.items.flatMap(x => x.parts), results);
});
