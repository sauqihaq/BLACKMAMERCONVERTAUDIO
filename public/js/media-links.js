/* Shared input validation for the dashboard and the bot API. */
(function () {
  'use strict';
  var MAX_FILES = 50;
  var EXTENSIONS = /\.(mp3|wav|flac|m4a|ogg|aac|opus|wma|aiff|aif|mp4|webm)$/i;

  // Parse locally so previewing a long list never sends a burst of metadata requests.
  function parseLink(raw) {
    if (!/^https?:\/\//i.test(raw) || /[\s\\]/.test(raw) || raw.length > 4096) return null;
    var url;
    try { url = new URL(raw); } catch { return null; }
    if (url.username || url.password || url.port) return null;
    url.hash = '';
    var host = url.hostname.toLowerCase().replace(/^www\./, '');
    var path = url.pathname.replace(/\/+$/, '');
    var parts = path.split('/').slice(1);
    var provider, key, name;
    if (/^(?:(?:m|music)\.)?youtube\.com$/.test(host) || host === 'youtu.be' || host === 'youtube-nocookie.com') {
      var id = host === 'youtu.be' ? parts[0] : path === '/watch' ? url.searchParams.get('v')
        : /^(shorts|embed|live)$/.test(parts[0]) ? parts[1] : '';
      if (!id || !/^[\w-]{11}$/.test(id)) return null;
      provider = 'YouTube';
      key = 'yt:' + id;
      name = 'youtu.be/' + id;
    } else if (/^(?:m\.|on\.)?soundcloud\.com$/.test(host) || host === 'snd.sc') {
      var share = host === 'on.soundcloud.com' || host === 'snd.sc';
      if (!parts[0] || (!share && (!parts[1] || parts[1] === 'sets'))) return null;
      provider = 'SoundCloud';
      name = host.replace(/^m\./, '') + path;
      key = 'sc:' + name;
    } else if (url.protocol === 'https:' && EXTENSIONS.test(path) &&
        /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(host) &&
        !/\.(localhost|local|internal|lan|home|corp|arpa)$/i.test(host)) {
      // Keep signed media URLs intact for conversion, but never show their query in results.
      provider = host;
      name = host + '/' + parts[parts.length - 1];
      key = url.href;
    } else return null;
    return { url: url.href, name: name, provider: provider, key: key };
  }

  function parseLinks(text) {
    var result = { links: [], duplicates: 0, invalid: [], limit: MAX_FILES };
    var seen = new Set();
    text.split(/\r\n?|\n/).forEach(function (line, index) {
      var raw = line.trim();
      if (!raw) return;
      var parsed = parseLink(raw);
      if (!parsed) { result.invalid.push(index + 1); return; }
      if (seen.has(parsed.key)) { result.duplicates++; return; }
      seen.add(parsed.key);
      result.links.push(parsed);
    });
    return result;
  }

  var links = { parseLink: parseLink, parseLinks: parseLinks, limit: MAX_FILES, extensions: EXTENSIONS };
  if (typeof module !== 'undefined' && module.exports) module.exports = links;
  else window.BMSMediaLinks = links;
}());
