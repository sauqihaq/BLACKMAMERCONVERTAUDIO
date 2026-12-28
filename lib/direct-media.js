'use strict';

const dns = require('node:dns');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const ipaddr = require('ipaddr.js');
const { parseLink } = require('../public/js/media-links');
const MAX = 250 * 1024 * 1024;

function failure(code = 'SOURCE_UNAVAILABLE', message = 'File audio tidak tersedia dari tautan ini.') {
  return Object.assign(new Error(message), {code});
}

// Limit direct-file jobs to public HTTPS. The address checked here is also
// the address used for the connection, including every redirect.
function lookup(host, opts, cb) {
  dns.lookup(host, {family: 4}, (err, ip) => {
    if (err || !ip || ipaddr.parse(ip).range() !== 'unicast') return cb(failure());
    cb(null, ip, 4);
  });
}

async function request(url, method, signal, hops = 0) {
  const u = new URL(url);
  if (hops > 3 || u.protocol !== 'https:' || u.username || u.password || u.port ||
      ipaddr.isValid(u.hostname.replace(/^\[|\]$/g, '')) || !u.hostname.includes('.')) throw failure();
  const res = await new Promise((resolve, reject) => {
    https.request(u, {method, agent:false, lookup, family:4, signal, timeout:25000}, resolve)
      .on('timeout', function () { this.destroy(failure()); }).on('error', reject).end();
  });
  if (res.statusCode !== 200) {
    res.destroy();
    if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location)
      return request(new URL(res.headers.location, u), method, signal, hops + 1);
    if (res.statusCode === 429) throw failure('SOURCE_RATE_LIMIT', 'Sumber file membatasi permintaan.');
    if ([401,403].includes(res.statusCode)) throw failure('SOURCE_FORBIDDEN', 'Akses ke file ditolak.');
    throw failure();
  }
  return res;
}

async function read(url, dir, onProgress) {
  try {
    const link = parseLink(url);
    if (!link || ['YouTube','SoundCloud'].includes(link.provider)) throw failure();
    const response = await request(url, dir ? 'GET' : 'HEAD', AbortSignal.timeout(dir ? 480000 : 30000));
    const size = Number(response.headers['content-length']) || 0;
    const tooLarge = () => failure('SOURCE_TOO_LARGE', 'Ukuran audio melebihi batas 250 MB.');
    if (size > MAX) { response.destroy(); throw tooLarge(); }
    if (/^(text\/|application\/(?:json|xml|.*mpegurl))/i.test(response.headers['content-type'] || '')) {
      response.destroy();
      throw failure();
    }
    const meta = {title:path.basename(new URL(url).pathname).replace(/\.[^.]+$/, ''), artist:link.provider, durationSec:0};
    if (!dir) { response.resume(); return meta; }
    const filePath = path.join(dir, 'source.media');
    let bytes = 0;
    const bounded = new Transform({transform(chunk, enc, cb) {
      bytes += chunk.length;
      if (bytes > MAX) return cb(tooLarge());
      if (size) onProgress?.(10 + Math.floor(Math.min(1, bytes/size) * 45), 'Downloading audio…');
      cb(null, chunk);
    }});
    await pipeline(response, bounded, fs.createWriteStream(filePath, {flags:'wx'}));
    return {filePath, meta};
  } catch (e) {
    if (e.code?.startsWith('SOURCE_')) throw e;
    throw failure();
  }
}
module.exports = { read };
