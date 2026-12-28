'use strict';

// Server adaptation of bot-blackmamermp3/bot.js. An authenticated HTTP request
// replaces messageCreate. The whole batch belongs to this process, not the tab.
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { parseLinks, limit } = require('../public/js/media-links');

const API = '/api/bot-blackmamermp3/batches';
const EVENT_TTL = 2 * 60 * 60 * 1000;
const TEMP_UNAVAILABLE = ['SOURCE_NETWORK', 'SOURCE_RUNTIME', 'SOURCE_CONFIG'];
const blocking = {
  YT_RATE_LIMIT: 'Source rate limit. Retry later.',
  SOURCE_RATE_LIMIT: 'Source rate limit. Retry later.',
  SOURCE_VERIFICATION: 'Source requires verification.',
  SOURCE_FORBIDDEN: 'Source denied access.',
};

function createQueue() {
  // One slot per account. Requeue each batch after one row for fairness.
  const downloadQueue = [];
  const users = new Set();
  let isProcessing = false;
  async function processQueue() {
    if (isProcessing) return;
    isProcessing = true;
    try {
      while (downloadQueue.length) {
        const task = downloadQueue.shift();
        let again = false;
        try {
          again = await task.step();
        } catch {
          task.failed();
        }
        if (again) downloadQueue.push(task);
        else users.delete(task.owner);
      }
    } finally {
      isProcessing = false;
    }
  }
  return {
    check(owner) {
      if (users.has(owner)) return {status: 409, error: 'A conversion is already running on this account.'};
      if (users.size >= 32) return {status: 503, error: 'Conversion queue is full. Try again later.'};
      return null;
    },
    add(owner, step, failed) {
      users.add(owner);
      downloadQueue.push({owner, step, failed});
      setImmediate(processQueue);
    }
  };
}

function install(app, {requireAuth, upload, queue, canRun, quotaLeft, optionsFor, createJob, runPipeline, maxBytes}) {
  const latest = new Map();
  app.use(API, requireAuth, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Only return public progress and file handles. Source URLs (including
  // signed query parameters), account records and local paths stay private.
  function snapshot(batch, user) {
    return {
      id: batch.id, running: batch.running, stop: batch.stop, format: batch.options.format,
      preset: batch.options.preset, normalize: batch.options.normalize, quotaLeft: quotaLeft(user),
      retryAfter: Math.max(0, Math.ceil((batch.retryAt - Date.now()) / 1000)),
      items: batch.rows.map(({link, job, skipped, uploaded}) => ({
        name: job?.meta?.title || link.name,
        provider: uploaded ? 'File upload' : link.provider,
        status: skipped ? 'skipped' : job?.stage || 'queued',
        message: skipped || (job?.error ? '' : job?.message) || '',
        percent: job?.percent || 0, parts: job?.parts || [],
        error: job?.error || '', code: job?.code || null
      }))
    };
  }
  function send(res, batch, user, status = 200) {
    return res.status(status).json({batch: batch ? snapshot(batch, user) : null});
  }
  function owned(req, res, next) {
    const batch = latest.get(req.user.id);
    if (!batch || batch.id !== req.params.id) return res.status(404).json({error:'Batch expired or not found.'});
    req.batch = batch;
    next();
  }
  function start(req, res, batch, rows, file) {
    const user = req.user;
    const reject = (status, error) => {
      if (file) fs.rm(file.path, {force:true}).catch(() => {});
      return res.status(status).json({error});
    };
    const busy = queue.check(user.id) || canRun(user, rows.length);
    if (busy) return reject(busy.status, busy.error);
    if (!rows.length) return reject(400, 'No unfinished links.');
    if (!file && batch.retryAt > Date.now()) {
      res.set('Retry-After', String(Math.ceil((batch.retryAt - Date.now()) / 1000)));
      return reject(429, 'The source is still on cooldown.');
    }
    if (file && file.size > maxBytes(user)) return reject(413, 'File exceeds your plan limit.');
    const previous = latest.get(user.id);
    if (previous) clearTimeout(previous.timer);
    latest.set(user.id, batch);
    batch.running = true;
    batch.stop = false;
    if (!file) batch.retryAt = 0;
    for (const row of rows) {
      row.job = null;
      row.skipped = '';
    }
    const blocked = new Map();
    let cursor = 0;
    const finish = () => {
      batch.running = false;
      if (batch.rows.every(row => row.job?.stage === 'done')) batch.retryAt = 0;
      batch.timer = setTimeout(() => latest.delete(user.id), EVENT_TTL);
      batch.timer.unref();
      if (file) fs.rm(file.path, {force:true}).catch(() => {});
      return false;
    };
    const stopRest = message => {
      while (cursor < rows.length) rows[cursor++].skipped = message;
      return finish();
    };
    queue.add(user.id, async () => {
      if (batch.stop) return stopRest('Batch stopped');
      const unavailable = canRun(user, 1);
      if (unavailable) return stopRest(unavailable.error);
      const row = rows[cursor++];
      const {provider, url} = row.link;
      if (blocked.has(provider)) {
        row.skipped = blocked.get(provider);
      } else {
        const input = file ? {kind:'upload', filePath:file.path, originalName:file.originalname}
          : {kind:'url', url, provider};
        const job = row.job = createJob(user);
        await runPipeline(job, user, input, batch.options);
        if (file && job.stage === 'done') row.uploaded = true;
        if (job.stage === 'done') row.link.url = null;
        if (job.code && Object.hasOwn(blocking, job.code)) blocked.set(provider, blocking[job.code]);
        if (TEMP_UNAVAILABLE.includes(job.code)) blocked.set(provider, 'Source unavailable on this server.');
        if (job.retryAt || job.code === 'SOURCE_RATE_LIMIT') {
          batch.retryAt = Math.max(batch.retryAt, job.retryAt || Date.now() + 60000);
        }
      }
      return cursor < rows.length ? true : finish();
    }, () => {
      const current = rows[cursor - 1];
      if (current && current.job?.stage !== 'done') current.skipped = 'Conversion interrupted.';
      stopRest('Batch interrupted.');
    });
    return send(res, batch, user, 202);
  }

  app.post(API, (req, res) => {
    const urls = req.body?.urls;
    if (!Array.isArray(urls) || urls.length < 1 || urls.length > limit ||
        urls.some(url => typeof url !== 'string' || !url.trim() || /[\r\n]/.test(url) || url.length > 4096)) {
      return res.status(400).json({error:'Send 1 to ' + limit + ' individual media links.'});
    }
    const {links, invalid} = parseLinks(urls.join('\n'));
    if (invalid.length) return res.status(400).json({error:'Invalid media links.', invalid});
    const rows = links.map(({name, provider, url}) =>
      ({link:{name, provider, url:provider === 'YouTube' ? 'https://' + name : url}}));
    return start(req, res, {id: randomUUID(), options: optionsFor(req.user, req.body), rows, retryAt: 0}, rows);
  });
  app.get(API + '/latest', (req, res) => send(res, latest.get(req.user.id), req.user));
  app.get(API + '/:id', owned, (req, res) => send(res, req.batch, req.user));
  app.post(API + '/:id/stop', owned, (req, res) => {
    if (req.batch.running) req.batch.stop = true;
    send(res, req.batch, req.user);
  });
  app.post(API + '/:id/retry', owned, (req, res) =>
    start(req, res, req.batch, req.batch.rows.filter(row => row.job?.stage !== 'done')));
  app.post(API + '/:id/items/:index/file', owned, upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({error:'Choose a file.'});
    const row = req.batch.rows[Number(req.params.index)];
    if (latest.get(req.user.id) !== req.batch || !row || row.job?.stage === 'done') {
      fs.rm(req.file.path, {force:true}).catch(() => {});
      return res.status(400).json({error:'Select an unfinished row.'});
    }
    return start(req, res, req.batch, [row], req.file);
  });
}

module.exports = {install, createQueue};
