'use strict';

/**
 * Audio pipeline: ffmpeg/ffprobe wrappers.
 *
 * Everything the UI exposes is applied here so the produced file is genuinely
 * playable: speed preset, derived amplification, loudness normalisation and the
 * Roblox 7-minute auto-split.
 */

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

function resolveBinary(envKey, binName, installerModule) {
  const candidates = [];
  if (process.env[envKey]) candidates.push(process.env[envKey]);
  candidates.push(path.join(__dirname, '..', 'bin', binName));
  try {
    candidates.push(require(installerModule).path);
  } catch {
    /* optional */
  }

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).size > 1024 * 1024) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return binName.replace(/\.exe$/i, '');
}

const FFMPEG = resolveBinary('FFMPEG_PATH', 'ffmpeg.exe', '@ffmpeg-installer/ffmpeg');
const FFPROBE = resolveBinary('FFPROBE_PATH', 'ffprobe.exe', '@ffprobe-installer/ffprobe');

function run(bin, args, { timeout = 10 * 60 * 1000, onOutput, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, env });
    let stdout = '';
    let stderr = '';
    let timer = null;

    if (timeout) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`${path.basename(bin)} timed out`));
      }, timeout);
    }

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (onOutput) onOutput(chunk);
    });
    child.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr += chunk;
      if (onOutput) onOutput(chunk);
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else {
        // Keep the full diagnostic for classification, never echo raw yt-dlp
        // output (which can contain credentials or signed URLs) to users/logs.
        if (bin === YTDLP || bin === YOUTUBE_SOURCE) return reject(new Error(stderr));
        const errLines = stderr.split('\n').filter((l) => /^(ERROR|WARNING):/i.test(l.trim()));
        const summary = errLines.length ? errLines.slice(-3).join(' | ') : stderr.slice(-400);
        reject(new Error(`${path.basename(bin)} exited ${code}: ${summary.slice(0, 600)}`));
      }
    });
  });
}

/* ------------------------------------------------------------------- probe */

async function probe(file) {
  const { stdout } = await run(
    FFPROBE,
    [
      '-v', 'error',
      '-show_entries', 'format=duration,bit_rate,format_name:stream=codec_name,channels,sample_rate',
      '-of', 'json',
      file,
    ],
    { timeout: 30000 }
  );

  const data = JSON.parse(stdout || '{}');
  const stream = (data.streams || [])[0] || {};
  const format = data.format || {};

  return {
    durationSec: Number.parseFloat(format.duration) || 0,
    bitrate: Number.parseInt(format.bit_rate, 10) || 0,
    formatName: format.format_name || '',
    codec: stream.codec_name || '',
    channels: stream.channels || 0,
    sampleRate: Number.parseInt(stream.sample_rate, 10) || 0,
  };
}

/* ---------------------------------------------------------------- amplitude */

/**
 * "Amplification is derived for you" — a speed change alters perceived
 * loudness, so we compensate with a fixed dB offset instead of asking the user.
 */
function deriveAmplify(speed) {
  const s = Math.min(3, Math.max(0.5, Number(speed) || 1));
  if (Math.abs(s - 1) < 0.001) return 0;
  const db = -20 * Math.log10(s);
  return Math.round(db * 10) / 10;
}

/* ------------------------------------------------------------------ convert */

/**
 * @param {string} input
 * @param {string} output
 * @param {{speed?:number, amplify?:number, normalize?:boolean, format?:string}} options
 */
async function convert(input, output, options = {}) {
  const speed = Math.min(3, Math.max(0.5, Number(options.speed) || 1));
  const amplify =
    options.amplify === undefined || options.amplify === null
      ? deriveAmplify(speed)
      : Math.min(20, Math.max(-30, Number(options.amplify)));

  const filters = [];
  if (Math.abs(speed - 1) > 0.001) filters.push(`atempo=${speed.toFixed(4)}`);
  if (Math.abs(amplify) > 0.01) filters.push(`volume=${amplify}dB`);
  if (options.normalize) filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');

  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', input];
  if (filters.length) args.push('-af', filters.join(','));
  args.push('-vn', '-map_metadata', '-1');

  // Roblox ingests OGG/Vorbis most reliably.
  args.push('-c:a', 'libvorbis', '-qscale:a', '6', '-ar', '44100');
  args.push(output);

  await run(FFMPEG, args, { timeout: 15 * 60 * 1000 });

  const stat = fs.statSync(output);
  const info = await probe(output);
  return { filePath: output, bytes: stat.size, durationSec: info.durationSec, speed, amplify };
}

/* -------------------------------------------------------------------- split */

/**
 * Auto-Split for Roblox: cut into <= maxSeconds parts on packet boundaries.
 * @returns {Promise<{index:number, filePath:string, durationSec:number}[]>}
 */
async function split(input, outDir, maxSeconds = 7 * 60) {
  const info = await probe(input);
  if (info.durationSec <= maxSeconds + 1) {
    return [{ index: 1, filePath: input, durationSec: info.durationSec }];
  }

  const base = path.basename(input, path.extname(input));
  const pattern = path.join(outDir, `${base}-part%03d.ogg`);

  await run(
    FFMPEG,
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-f', 'segment',
      '-segment_time', String(maxSeconds),
      '-reset_timestamps', '1',
      '-c', 'copy',
      pattern,
    ],
    { timeout: 15 * 60 * 1000 }
  );

  const files = fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith(`${base}-part`) && f.endsWith('.ogg'))
    .sort();

  const parts = [];
  for (let i = 0; i < files.length; i += 1) {
    const filePath = path.join(outDir, files[i]);
    const partInfo = await probe(filePath);
    parts.push({ index: i + 1, filePath, durationSec: partInfo.durationSec });
  }
  return parts;
}

/* ------------------------------------------------------------------ extract */

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const YOUTUBE_SOURCE = process.env.YOUTUBE_SOURCE_PATH;
const os = require('os');

/**
 * Optional source configuration:
 *
 *   YTDLP_COOKIES       Netscape cookies.txt content (raw, or base64-encoded)
 *   YTDLP_COOKIES_FILE  path to a cookies.txt (alternative to the above)
 *   YTDLP_PROXY         e.g. http://user:pass@host:port or socks5://host:port
 *   YTDLP_PLAYER_CLIENTS  optional comma list for youtube player_client (default: yt-dlp decides)
 *   YTDLP_EXTRA_ARGS    extra raw yt-dlp flags, space separated
 */
let cookieFileCache = null;
function cookieFile() {
  if (process.env.YTDLP_COOKIES_FILE && fs.existsSync(process.env.YTDLP_COOKIES_FILE)) {
    return process.env.YTDLP_COOKIES_FILE;
  }
  const raw = process.env.YTDLP_COOKIES;
  if (!raw) return null;
  if (cookieFileCache && fs.existsSync(cookieFileCache)) return cookieFileCache;

  let text = raw.trim();
  if (!/^#|\t/.test(text.slice(0, 200))) {
    try {
      text = Buffer.from(text, 'base64').toString('utf8');
    } catch {
      /* treat as raw */
    }
  }
  text = text.replace(/\\n/g, '\n');
  // yt-dlp rewrites the cookie jar, so it must live on a writable path.
  const file = path.join(os.tmpdir(), `ytdlp-cookies-${process.pid}.txt`);
  fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o600 });
  cookieFileCache = file;
  return file;
}

function ytdlpBaseArgs(url) {
  // A 429 may appear only in a warning before the final verification error.
  const args = ['--no-playlist'];
  const cookies = cookieFile();
  if (cookies) args.push('--cookies', cookies);
  if (process.env.YTDLP_PROXY) args.push('--proxy', process.env.YTDLP_PROXY);
  // Only override yt-dlp's own client choice when explicitly asked (e.g. "tv,web_safari").
  const clients = process.env.YTDLP_PLAYER_CLIENTS;
  if (clients) args.push('--extractor-args', `youtube:player_client=${clients}`);
  if (process.env.YTDLP_DEBUG) args.push('-v');
  args.push('--socket-timeout', '20');
  if (isYouTube(url)) {
    args.push('--retries', '0', '--extractor-retries', '0', '--fragment-retries', '0');
  } else {
    args.push('--retries', '3');
  }
  // Recent yt-dlp needs a JS runtime to solve YouTube's signature challenge.
  // Node is already present in this image (set YTDLP_JS_RUNTIME=none to disable).
  const jsRuntime = process.env.YTDLP_JS_RUNTIME || 'node';
  if (jsRuntime !== 'none') args.push('--js-runtimes', jsRuntime);
  if (process.env.YTDLP_EXTRA_ARGS) args.push(...process.env.YTDLP_EXTRA_ARGS.split(/\s+/).filter(Boolean));
  return args;
}

// Back off across checks and jobs sharing this server's YouTube connection.
// This is a local pause, not a prediction of when YouTube will lift its limit.
let youtubePauseUntil = 0;
const PAUSE_MS = 5 * 60 * 1000;

function isYouTube(url) {
  try {
    return /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(new URL(url).hostname.replace(/\.$/, ''));
  } catch {
    return false;
  }
}

function sourceError(code, message, retryAfter) {
  return Object.assign(new Error(message), { code, retryAfter });
}

function sourcePause(url) {
  const remaining = Math.ceil((youtubePauseUntil - Date.now()) / 1000);
  if (remaining <= 0 || !isYouTube(url)) return null;
  return sourceError('YT_RATE_LIMIT', 'YouTube membatasi permintaan dari server ini (HTTP 429).', remaining);
}

// The worker's final line has a fixed vocabulary. Never log arbitrary stderr.
function workerFailure(err, url) {
  const line = String(err.message || '').trim().split(/\r?\n/).at(-1);
  const match = /^YTERR (metadata|manifest|transfer) ([A-Z_]+) (0|[1-5]\d\d)$/.exec(line);
  const [, stage, reason, status] = match || [];
  const standard = {
    VERIFICATION: 'LOGIN REQUIRED', FORBIDDEN: 'HTTP 403', TIMEOUT: 'TIMED OUT', TOO_LARGE: 'TOO_LARGE',
  };
  const details = {
    NO_AUDIO: ['SOURCE_NO_AUDIO', 'YouTube tidak menyediakan trek audio terpisah untuk video ini.'],
    RESTRICTED: ['SOURCE_RESTRICTED', 'Akses video YouTube ini dibatasi.'],
    UNPLAYABLE: ['SOURCE_UNPLAYABLE', 'YouTube tidak mengizinkan pemutaran video ini dari server.'],
    VIDEO_UNAVAILABLE: ['SOURCE_VIDEO_UNAVAILABLE', 'Video YouTube ini tidak tersedia dari server.'],
  };
  let failure;
  if (reason === 'RATE_LIMIT') {
    failure = status === '429' ? friendlySourceError(new Error('HTTP 429'), url)
      : sourceError('SOURCE_RATE_LIMIT', 'YouTube membatasi permintaan dari server. Coba lagi nanti.');
  } else if (Object.hasOwn(standard, reason)) {
    failure = friendlySourceError(new Error(standard[reason]), url);
  } else if (Object.hasOwn(details, reason)) {
    failure = sourceError(...details[reason]);
  } else if (['DNS', 'TLS', 'NETWORK', 'HTTP'].includes(reason)) {
    failure = sourceError('SOURCE_NETWORK', 'Koneksi server ke YouTube gagal. Coba lagi nanti.');
  } else if (['WATCH_PAGE', 'FIELDS', 'PARSE', 'EXTRACTOR'].includes(reason)) {
    failure = stage === 'metadata'
      ? sourceError('SOURCE_METADATA', 'Server tidak bisa membaca informasi video dari YouTube.')
      : sourceError('SOURCE_STREAM', 'Server tidak bisa membaca informasi trek audio dari YouTube.');
  } else if (['RUNTIME', 'IO'].includes(reason)) {
    failure = sourceError('SOURCE_RUNTIME', 'Terjadi kendala di pemroses YouTube. Hubungi admin.');
  } else {
    const other = friendlySourceError(err, url);
    console.error('[youtube]', 'stage=worker', 'code=' + other.code);
    return other;
  }
  console.error('[youtube]', 'stage=' + stage, 'reason=' + reason, 'http=' + status, 'code=' + failure.code);
  return failure;
}

function friendlySourceError(err, url) {
  const msg = String(err.message || '');
  const youtube = isYouTube(url);
  if (/HTTP(?: Error)?\s*429\b|Too Many Requests/i.test(msg)) {
    if (youtube) {
      youtubePauseUntil = Date.now() + PAUSE_MS;
      return sourcePause(url);
    }
    return sourceError('SOURCE_RATE_LIMIT', 'Sumber audio membatasi permintaan. Coba lagi nanti.');
  }
  if (/not a bot|sign in to confirm|confirm you.re not|login required|sign in to view/i.test(msg)) {
    return sourceError('SOURCE_VERIFICATION', (youtube ? 'YouTube' : 'Sumber audio') +
      ' meminta verifikasi. Server tidak bisa mengambil audio dari tautan ini.');
  }
  if (/HTTP(?: Error)?\s*403\b|Forbidden/i.test(msg)) {
    return sourceError('SOURCE_FORBIDDEN', 'Sumber audio menolak akses dari server (HTTP 403).');
  }
  if (/not look like a Netscape|failed to load cookies|invalid cookie file/i.test(msg)) {
    return sourceError('SOURCE_CONFIG', 'Server tidak bisa membaca konfigurasi sumber audio. Hubungi admin.');
  }
  if (err.code === 'ENOENT') {
    return sourceError('SOURCE_CONFIG', 'Layanan pengambilan audio belum tersedia di server.');
  }
  if (/TOO_LARGE/.test(msg)) {
    return sourceError('SOURCE_TOO_LARGE', 'Ukuran audio melebihi batas 250 MB.');
  }
  if (/timed out/i.test(msg)) {
    return sourceError('SOURCE_TIMEOUT', 'Sumber audio terlalu lama merespons. Coba lagi nanti.');
  }
  return sourceError('SOURCE_UNAVAILABLE', 'Audio tidak tersedia dari tautan ini. Periksa tautan atau pilih file audio.');
}

function youtubeId(url) {
  const u = new URL(url);
  const parts = u.pathname.split('/');
  const id = /(^|\.)youtu\.be\.?$/.test(u.hostname) ? parts[1]
    : parts[1] === 'watch' ? u.searchParams.get('v')
    : ['shorts', 'embed', 'live'].includes(parts[1]) ? parts[2] : '';
  if (u.username || u.password || u.port || !id || !/^[\w-]{11}$/.test(id)) {
    throw sourceError('SOURCE_INVALID_URL', 'Gunakan link satu video YouTube yang valid.');
  }
  return id;
}

async function readSource(url, args, options, outDir) {
  const paused = sourcePause(url);
  if (paused) throw paused;
  const useWorker = Boolean(YOUTUBE_SOURCE && isYouTube(url));
  // Select exactly one provider per request. Never send cookies, full share
  // links or server secrets to the YouTube helper, or fail over on a denial.
  const id = useWorker ? youtubeId(url) : null;
  try {
    const { stdout } = useWorker
      ? await run(YOUTUBE_SOURCE, outDir ? [id, path.resolve(outDir)] : [id], {
          ...options,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LANG: 'C.UTF-8',
            DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
        })
      : await run(YTDLP, [...ytdlpBaseArgs(url), ...args, '--', url], options);
    // Progress lines may share stdout with the single JSON record.
    const record = stdout.trimStart().split(/\r?\n/).find((line) => line.startsWith('{'));
    if (!record) throw new Error('Missing metadata record');
    const info = JSON.parse(record);
    return {
      filePath: info.filepath,
      meta: {
        title: info.title || '',
        artist: info.uploader || '',
        durationSec: Number.parseFloat(info.duration) || 0,
        thumbnail: info.thumbnail || '',
      },
    };
  } catch (err) {
    const failure = useWorker ? workerFailure(err, url) : friendlySourceError(err, url);
    if (!useWorker && process.env.YTDLP_DEBUG) console.error('[source]', failure.code);
    throw failure;
  }
}

async function extract(url, outDir, onProgress) {
  // One extraction supplies both the audio and metadata. Do not start a
  // second client after a rate limit, access denial or verification request.
  const args = [
    '--format', 'bestaudio/best',
    '--extract-audio', '--audio-format', 'best', '--audio-quality', '0',
    '--output', path.join(outDir, 'source.%(ext)s'),
    '--print', 'after_move:%(.{filepath,title,uploader,duration,thumbnail})j',
    '--progress', '--newline',
  ];
  if (FFMPEG.includes(path.sep)) args.push('--ffmpeg-location', path.dirname(FFMPEG));
  const result = await readSource(url, args, {
    timeout: 8 * 60 * 1000,
    onOutput: (chunk) => {
      const m = chunk.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (m && onProgress) onProgress(Math.round(10 + Number(m[1]) * 0.45), 'Downloading source audio…');
    },
  }, outDir);
  const file = result.filePath;
  if (!file || path.dirname(path.resolve(file)) !== path.resolve(outDir) ||
      !/^source\.[\w-]+$/.test(path.basename(file)) || !fs.existsSync(file)) {
    throw sourceError('SOURCE_UNAVAILABLE', 'File audio dari tautan ini tidak tersedia.');
  }
  return result;
}

async function metadata(url) {
  const result = await readSource(url, [
    '--simulate', '--format', 'bestaudio/best',
    '--print', '%(.{title,uploader,duration,thumbnail})j',
  ], { timeout: 45000 });
  return result.meta;
}

function availableFormats() {
  return ['ogg', 'mp3', 'wav', 'flac', 'm4a'];
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

module.exports = {
  FFMPEG,
  FFPROBE,
  YTDLP,
  probe,
  deriveAmplify,
  convert,
  split,
  extract,
  metadata,
  sourcePause,
  availableFormats,
  formatDuration,
};
