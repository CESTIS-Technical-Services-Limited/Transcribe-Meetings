/* VoiceScript Studio — local launcher.

   Started by start-windows.bat / start-macos.command / start-linux.sh.
   Needs Node.js 18 or newer and nothing else (no npm packages).

   First launch (or --setup): downloads, into launcher/data/,
     • the AI engine (transformers.js + ONNX Runtime WebAssembly), checked
       against the integrity hash published on npm, and
     • the transcription / speaker models you choose, each large file
       checked against the SHA-256 Hugging Face publishes for it,
   so the app works without internet from then on.

   Every launch: serves the app on http://127.0.0.1:8765 (this computer
   only) with the headers that let the browser use several CPU cores, acts
   as the model host (a file already on disk is served from disk; one that
   is not is downloaded once, saved, and streamed to the page at the same
   time), and opens the browser.

   Options: --setup (run the first-launch setup again), --port=N,
            --no-browser, --models=small,turbo (models to save; "none"),
            --yes (no questions: defaults). */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.join(HERE, 'data');
const MODELS_DIR = path.join(DATA, 'models');
const SETUP_FILE = path.join(DATA, 'setup.json');
const HF = 'https://huggingface.co';

// Must match CDN_SOURCES in index.html.
const ENGINE = {
  version: '3.3.3',
  tarball: 'https://registry.npmjs.org/@huggingface/transformers/-/transformers-3.3.3.tgz',
  integrity: 'sha512-OcMubhBjW6u1xnp0zSt5SvCxdGHuhP2k+w2Vlm3i0vNcTJhJTZWxxYQmPBfcb7PX+Q6c43lGSzWD6tsJFwka4Q==',
  files: ['transformers.min.js', 'ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'],
};
const ENGINE_URL = '/vendor/transformers@' + ENGINE.version + '/dist/';
const ENGINE_DIR = path.join(DATA, 'vendor', 'transformers@' + ENGINE.version, 'dist');

// What the app loads on the CPU for each accuracy level (see whisperDtypes()
// in index.html). Files a GPU needs instead are saved the first time they are used.
const LEVELS = {
  tiny:  { label: 'Fastest  — Whisper Tiny',            repo: 'onnx-community/whisper-tiny',           onnx: ['onnx/encoder_model.onnx', 'onnx/decoder_model_merged.onnx'] },
  base:  { label: 'Fast     — Whisper Base',            repo: 'onnx-community/whisper-base',           onnx: ['onnx/encoder_model.onnx', 'onnx/decoder_model_merged.onnx'] },
  small: { label: 'Balanced — Whisper Small',           repo: 'onnx-community/whisper-small',          onnx: ['onnx/encoder_model.onnx', 'onnx/decoder_model_merged_quantized.onnx'] },
  turbo: { label: 'Maximum  — Whisper Large-v3 Turbo',  repo: 'onnx-community/whisper-large-v3-turbo', onnx: ['onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'] },
  large: { label: 'Ultimate — Whisper Large-v3',        repo: 'onnx-community/whisper-large-v3',       onnx: ['onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'] },
};
const SPEAKER_MODELS = [
  { repo: 'onnx-community/pyannote-segmentation-3.0', onnx: ['onnx/model.onnx'] },
  { repo: 'onnx-community/wespeaker-voxceleb-resnet34-LM', onnx: ['onnx/model.onnx'] },
];

/* ── small helpers ─────────────────────────────────────────────── */
const args = Object.fromEntries(process.argv.slice(2).map(a => { const m = /^--([^=]+)(?:=(.*))?$/.exec(a); return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true]; }));
const PORT = +(args.port || process.env.VOICESCRIPT_PORT || 8765);
const TTY = !!process.stdout.isTTY;
const say = (s = '') => console.log(s);
const MB = 1048576;
const fmtSize = (n) => n >= 1024 * MB ? (n / 1024 / MB).toFixed(2) + ' GB' : n >= MB ? Math.round(n / MB) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const exists = (p) => { try { fs.accessSync(p); return true; } catch (e) { return false; } };
const UA = { 'User-Agent': 'VoiceScript-Launcher/1.0' };

function bar(label, done, total) {
  if (!TTY) return;
  const w = 28, f = total ? Math.min(1, done / total) : 0;
  const line = '  ' + label.slice(0, 44).padEnd(44) + ' [' + '#'.repeat(Math.round(f * w)).padEnd(w, '.') + '] ' +
    (total ? Math.floor(f * 100) + '% of ' + fmtSize(total) : fmtSize(done));
  process.stdout.write('\r' + line.padEnd(process.stdout.columns ? process.stdout.columns - 1 : 100));
}
const endBar = () => { if (TTY) process.stdout.write('\n'); };

async function fetchRetry(url, opts = {}, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fetch(url, Object.assign({}, opts, { headers: Object.assign({}, UA, opts.headers || {}) })); }
    catch (err) { last = err; await sleep(1000 * 2 ** i); }
  }
  throw new Error('No connection to ' + new URL(url).host + ' (' + ((last && last.cause && last.cause.code) || (last && last.message) || last) + ')');
}

/* ── the AI engine ─────────────────────────────────────────────── */
const engineReady = () => ENGINE.files.every(f => exists(path.join(ENGINE_DIR, f)));

function untar(buf, want) {
  const out = new Map();
  let longName = '';
  for (let o = 0; o + 512 <= buf.length;) {
    const h = buf.subarray(o, o + 512);
    if (h.every(b => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0[\s\S]*$/, '');
    const size = parseInt(str(124, 136).trim() || '0', 8) || 0;
    const type = String.fromCharCode(h[156] || 48);
    let name = str(0, 100);
    const prefix = h.subarray(257, 263).toString() === 'ustar\0' || /^ustar/.test(str(257, 263)) ? str(345, 500) : '';
    if (prefix) name = prefix + '/' + name;
    const body = buf.subarray(o + 512, o + 512 + size);
    if (type === 'x') { const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8')); if (m) longName = m[1]; }
    else if (type === 'L') longName = body.toString('utf8').replace(/\0[\s\S]*$/, '');
    else {
      if (longName) { name = longName; longName = ''; }
      if ((type === '0' || type === '\0') && want(name)) out.set(name, Buffer.from(body));
    }
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

async function installEngine() {
  if (engineReady()) return;
  say('• AI engine (transformers.js ' + ENGINE.version + ' with ONNX Runtime)');
  const res = await fetchRetry(ENGINE.tarball);
  if (!res.ok) throw new Error('The npm registry answered HTTP ' + res.status + ' for the AI engine.');
  const total = +(res.headers.get('content-length') || 0), parts = [];
  let got = 0;
  for await (const chunk of res.body) { parts.push(chunk); got += chunk.length; bar('AI engine', got, total); }
  endBar();
  const tgz = Buffer.concat(parts);
  const [alg, b64] = ENGINE.integrity.split('-');
  if (crypto.createHash(alg).update(tgz).digest('base64') !== b64) throw new Error('The AI engine download is damaged (integrity check failed). Run the launcher again.');
  const files = untar(zlib.gunzipSync(tgz), (n) => ENGINE.files.some(f => n === 'package/dist/' + f));
  await fsp.mkdir(ENGINE_DIR, { recursive: true });
  for (const f of ENGINE.files) {
    const b = files.get('package/dist/' + f);
    if (!b) throw new Error('The AI engine package does not contain ' + f + '.');
    await fsp.writeFile(path.join(ENGINE_DIR, f + '.tmp'), b);
    await fsp.rename(path.join(ENGINE_DIR, f + '.tmp'), path.join(ENGINE_DIR, f));
  }
}

/* ── model files ───────────────────────────────────────────────────
   Saved as launcher/data/models/<repo>/<revision>/<path>. A download in
   progress is <file>.part (+ .part.json with its expected size and
   SHA-256) and continues where it stopped; a file the host does not have
   is remembered as <file>.missing, so the app gets its "not found"
   straight away when offline too. */
function modelPath(repo, rev, file) {
  const segs = [...repo.split('/'), rev, ...file.split('/')];
  if (segs.some(s => !s || s === '.' || s === '..' || /[\\:*?"<>|\0]/.test(s))) return null;
  return path.join(MODELS_DIR, ...segs);
}
const jobs = new Map();          // destination path -> download job

function download(repo, rev, file) {
  const dest = modelPath(repo, rev, file);
  if (jobs.has(dest)) return jobs.get(dest);
  const job = new EventEmitter();
  job.setMaxListeners(0);
  Object.assign(job, { dest, file, size: 0, written: 0, started: false, done: false, missing: false, error: null });
  job.ready = new Promise((resolve) => { job.once('start', resolve); job.once('end', resolve); });
  job.finished = (async () => {
    try { await runDownload(job, repo, rev, file); }
    catch (err) { job.error = err; }
    finally { job.done = true; jobs.delete(dest); job.emit('end'); job.emit('progress'); }
  })();
  jobs.set(dest, job);
  return job;
}

async function runDownload(job, repo, rev, file) {
  const dest = job.dest, part = dest + '.part', info = dest + '.part.json';
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const url = HF + '/' + repo + '/resolve/' + encodeURIComponent(rev) + '/' + file.split('/').map(encodeURIComponent).join('/');
  for (let attempt = 0; ; attempt++) {
    try {
      // First hop without following the redirect: it carries the file's size and SHA-256.
      let res = await fetchRetry(url, { redirect: 'manual' });
      if (res.status === 404 || res.status === 401 || res.status === 403) {
        await fsp.writeFile(dest + '.missing', String(res.status));
        job.missing = true;
        return;
      }
      let sha = '', size = 0, target = url;
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        sha = String(res.headers.get('x-linked-etag') || '').replace(/^W\//, '').replace(/"/g, '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(sha)) sha = '';
        size = +(res.headers.get('x-linked-size') || 0);
        target = new URL(res.headers.get('location'), url).href;
        try { await res.body?.cancel(); } catch (e) {}
        res = null;
      } else if (!res.ok) throw new Error('HTTP ' + res.status);

      // continue a download that stopped part way, if it is the same file
      let have = 0;
      if (res === null && exists(part)) {
        let meta = null; try { meta = JSON.parse(await fsp.readFile(info, 'utf8')); } catch (e) {}
        const st = await fsp.stat(part);
        if (meta && meta.sha === sha && meta.size === size && st.size < size) have = st.size;
      }
      if (!have) { await fsp.rm(part, { force: true }); await fsp.writeFile(info, JSON.stringify({ sha, size })); }
      if (res === null) {
        res = await fetchRetry(target, have ? { headers: { Range: 'bytes=' + have + '-' } } : {});
        if (have && res.status !== 206) { have = 0; await fsp.rm(part, { force: true }); }
        if (!res.ok) throw new Error('HTTP ' + res.status);
      }
      if (!size) size = have + (+(res.headers.get('content-length') || 0) || 0);
      if (res.headers.get('content-encoding')) size = 0;       // compressed: length unknown until the end

      const hash = crypto.createHash('sha256');
      if (have) for await (const c of fs.createReadStream(part)) hash.update(c);
      job.size = size; job.written = have; job.started = true; job.emit('start'); job.emit('progress');
      const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
      const outDone = new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); });
      try {
        for await (const chunk of res.body) {
          hash.update(chunk);
          if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
          job.written += chunk.length;
          job.emit('progress');
        }
      } finally { out.end(); await outDone; }
      if (size && job.written !== size) throw new Error('the connection closed early');
      if (!size) job.size = job.written;
      if (sha && hash.digest('hex') !== sha) { await fsp.rm(part, { force: true }); throw new Error('the file arrived damaged (checksum mismatch)'); }
      await fsp.rename(part, dest);
      await fsp.rm(info, { force: true });
      job.emit('progress');
      return;
    } catch (err) {
      if (attempt >= 5) throw err;
      job.emit('retry', err);
      await sleep(Math.min(30000, 2000 * 2 ** attempt));
    }
  }
}

/* ── first-launch setup ──────────────────────────────────────────── */
async function hfFiles(repo) {
  const res = await fetchRetry(HF + '/api/models/' + repo + '/revision/main?blobs=true');
  if (!res.ok) throw new Error('Hugging Face answered HTTP ' + res.status + ' for ' + repo);
  return (await res.json()).siblings || [];
}
async function modelFileList(repo, onnx) {
  const sib = await hfFiles(repo), names = new Set(sib.map(s => s.rfilename));
  const list = sib.filter(s => !s.rfilename.includes('/') && /\.(json|txt)$/.test(s.rfilename));
  for (const f of onnx) for (const n of [f, f + '_data']) if (names.has(n)) list.push(sib.find(s => s.rfilename === n));
  return list.map(s => ({ repo, file: s.rfilename, size: s.size || (s.lfs && s.lfs.size) || 0 }));
}
async function saveModelFiles(list) {
  const total = list.reduce((a, f) => a + f.size, 0);
  let base = 0;
  for (const f of list) {
    const dest = modelPath(f.repo, 'main', f.file);
    if (exists(dest)) { base += f.size; continue; }
    const job = download(f.repo, 'main', f.file);
    const label = f.repo.split('/').pop() + ' / ' + f.file.split('/').pop();
    const tick = () => bar(label, base + job.written, total);
    job.on('progress', tick);
    job.on('retry', (err) => { endBar(); say('    connection problem (' + err.message + ') — retrying, the downloaded part is kept'); });
    await job.finished;
    job.off('progress', tick);
    if (job.error) { endBar(); throw job.error; }
    base += f.size;
  }
  bar('done', total, total); endBar();
}
function ask(q) {
  if (!process.stdin.isTTY || args.yes) return Promise.resolve('');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(r => rl.question(q, (a) => { rl.close(); r(a.trim()); }));
}
async function setup() {
  say('');
  say('  VoiceScript Studio — first-launch setup');
  say('  ───────────────────────────────────────');
  say('  This downloads what the app needs, once, into launcher/data. After that it');
  say('  runs without internet. Downloads that are interrupted continue next time.');
  say('');
  await installEngine();

  let pick = typeof args.models === 'string' ? args.models.split(',').map(s => s.trim()).filter(Boolean) : null;
  if (!pick) {
    say('');
    say('  Which accuracy level should be saved for use without internet?');
    say('    1  Fast       — Whisper Base            (about 290 MB)');
    say('    2  Balanced   — Whisper Small           (about 0.7 GB)   [recommended]');
    say('    3  Maximum    — Whisper Large-v3 Turbo  (about 1.1 GB)');
    say('    4  Fast + Balanced + Maximum            (about 2.1 GB)');
    say('    0  None now   — each model downloads the first time it is used');
    const a = await ask('  Your choice [2]: ');
    pick = ({ '1': ['base'], '2': ['small'], '3': ['turbo'], '4': ['base', 'small', 'turbo'], '0': [] })[a || '2'] || ['small'];
    const sp = await ask('  Also save the speaker-identification models (about 30 MB)? [Y/n]: ');
    if (!/^n/i.test(sp)) pick.push('speakers');
  }
  if (pick.includes('none')) pick = [];
  for (const k of pick) {
    if (k === 'speakers') {
      say('• Speaker-identification models');
      const list = []; for (const m of SPEAKER_MODELS) list.push(...await modelFileList(m.repo, m.onnx));
      await saveModelFiles(list);
    } else if (LEVELS[k]) {
      say('• ' + LEVELS[k].label.replace(/\s+—/, ' —'));
      await saveModelFiles(await modelFileList(LEVELS[k].repo, LEVELS[k].onnx));
    } else say('  (unknown model "' + k + '" skipped — use tiny, base, small, turbo, large or speakers)');
  }
  await fsp.mkdir(DATA, { recursive: true });
  await fsp.writeFile(SETUP_FILE, JSON.stringify({ at: new Date().toISOString(), engine: ENGINE.version, models: pick }, null, 2));
  say('');
  say('  Setup complete.' + (pick.length ? ' The saved models work without internet.' : ''));
  say('  If your browser uses the graphics card, the GPU version of a model is');
  say('  downloaded (and saved here) the first time you transcribe with it online.');
}

/* ── web server ──────────────────────────────────────────────────── */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8' };

function baseHeaders(req) {
  // Cross-origin isolation, so WebAssembly can use several CPU cores. Safari lacks "credentialless".
  const ua = String(req.headers['user-agent'] || '');
  const safari = /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\//.test(ua);
  return {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': safari ? 'require-corp' : 'credentialless',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  };
}

async function sendFile(req, res, file, extra = {}) {
  let st;
  try { st = await fsp.stat(file); if (!st.isFile()) throw new Error('not a file'); }
  catch (e) { return notFound(req, res); }
  const h = Object.assign(baseHeaders(req), { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes' }, extra);
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = st.size - 1;
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], end); } else { start = Math.max(0, st.size - +m[2]); }
    if (start > end || start >= st.size) { res.writeHead(416, Object.assign(h, { 'Content-Range': 'bytes */' + st.size })); return res.end(); }
    res.writeHead(206, Object.assign(h, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size, 'Content-Length': end - start + 1 }));
  } else res.writeHead(200, Object.assign(h, { 'Content-Length': st.size }));
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}
function notFound(req, res, msg) {
  res.writeHead(404, Object.assign(baseHeaders(req), { 'Content-Type': 'text/plain; charset=utf-8' }));
  res.end(msg || 'Not found');
}

const MODEL_HEADERS = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, ETag' };
async function serveModel(req, res, repo, rev, file) {
  const dest = modelPath(repo, rev, file);
  if (!dest) return notFound(req, res);
  if (exists(dest)) return sendFile(req, res, dest, MODEL_HEADERS);
  if (exists(dest + '.missing')) return notFound(req, res);
  const job = download(repo, rev, file);
  await job.ready;
  if (job.missing) return notFound(req, res);
  if (job.error && !job.started) {
    res.writeHead(502, Object.assign(baseHeaders(req), MODEL_HEADERS, { 'Content-Type': 'text/plain; charset=utf-8' }));
    return res.end('This model file is not saved on this computer yet and could not be downloaded: ' + job.error.message);
  }
  // A range, or a client that arrived after the download started: wait for the whole file.
  if (req.headers.range || job.written > 0 || req.method === 'HEAD') {
    await job.finished;
    if (exists(dest)) return sendFile(req, res, dest, MODEL_HEADERS);
    res.writeHead(502, Object.assign(baseHeaders(req), MODEL_HEADERS)); return res.end();
  }
  // Stream the file to the page while it downloads (so the app can show progress),
  // reading back what has been written to disk.
  const h = Object.assign(baseHeaders(req), MODEL_HEADERS, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  if (job.size) h['Content-Length'] = job.size;
  res.writeHead(200, h);
  const part = dest + '.part';
  let pos = 0, fd = null, busy = false, closed = false;
  res.on('close', () => { closed = true; });
  const pump = async () => {
    if (busy || closed) return;
    busy = true;
    try {
      for (;;) {
        // the download had to start over (damaged file): what was sent no longer matches
        if (!job.done && job.written < pos) { res.destroy(); job.off('progress', pump); return; }
        const target = exists(dest) && job.done ? (await fsp.stat(dest)).size : job.written;
        if (pos >= target) break;
        if (!fd) fd = await fsp.open(exists(part) ? part : dest, 'r').catch(() => fsp.open(dest, 'r'));
        const n = Math.min(4 * MB, target - pos), buf = Buffer.allocUnsafe(n);
        const { bytesRead } = await fd.read(buf, 0, n, pos);
        if (!bytesRead) break;
        pos += bytesRead;
        if (!res.write(buf.subarray(0, bytesRead))) await new Promise(r => res.once('drain', r));
        if (closed) break;
      }
      if (job.done && !closed) {
        if (job.error || (job.size && pos < job.size)) res.destroy(); else res.end();
        if (fd) { await fd.close().catch(() => {}); fd = null; }
        job.off('progress', pump);
      }
    } catch (e) { res.destroy(); job.off('progress', pump); }
    busy = false;
    if (!closed && !job.done && pos < job.written) pump();
  };
  job.on('progress', pump);
  pump();
}

const INDEX_CONFIG = '<script>window.VS_LOCAL = ' + JSON.stringify({ engine: ENGINE_URL + 'transformers.min.js', models: '/models/', launcher: true }) + ';</script>';
async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { return notFound(req, res); }
  if (p === '/__voicescript') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ app: 'voicescript', engine: engineReady() })); }
  let m = /^\/models\/(.+?)\/resolve\/([^/]+)\/(.+)$/.exec(p);
  if (m) return serveModel(req, res, m[1], m[2], m[3]);
  if (p.startsWith(ENGINE_URL)) {
    const f = p.slice(ENGINE_URL.length);
    return ENGINE.files.includes(f) ? sendFile(req, res, path.join(ENGINE_DIR, f), { 'Cache-Control': 'public, max-age=31536000, immutable' }) : notFound(req, res);
  }
  if (p === '/' || p === '/index.html') {
    let html;
    try { html = await fsp.readFile(path.join(ROOT, 'index.html'), 'utf8'); } catch (e) { return notFound(req, res); }
    html = html.replace(/<head>/i, '<head>\n' + INDEX_CONFIG);
    const body = Buffer.from(html);
    res.writeHead(200, Object.assign(baseHeaders(req), { 'Content-Type': TYPES['.html'], 'Content-Length': body.length, 'Cache-Control': 'no-cache' }));
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  // other files of the app (sw.js, …): never the launcher's data, git metadata or dot-files
  const file = path.resolve(ROOT, '.' + p);
  if (!file.startsWith(ROOT + path.sep) || p.split('/').some(s => s.startsWith('.')) || file.startsWith(path.join(HERE, '') + path.sep)) return notFound(req, res);
  return sendFile(req, res, file, { 'Cache-Control': 'no-cache' });
}

function openBrowser(url) {
  if (args['no-browser'] || process.env.VOICESCRIPT_NO_BROWSER) return;
  try {
    const cmd = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'start "" "' + url + '"'], { windowsVerbatimArguments: true }]
              : process.platform === 'darwin' ? ['open', [url], {}] : ['xdg-open', [url], {}];
    const c = spawn(cmd[0], cmd[1], Object.assign({ detached: true, stdio: 'ignore' }, cmd[2]));
    c.on('error', () => say('  (Could not open a browser automatically — open the address above yourself.)'));
    c.unref();
  } catch (e) {}
}

async function alreadyRunning(url) {
  try { const r = await fetch(url + '__voicescript', { signal: AbortSignal.timeout(1500) }); return r.ok && (await r.json()).app === 'voicescript'; }
  catch (e) { return false; }
}

async function main() {
  const major = +process.versions.node.split('.')[0];
  if (major < 18) throw new Error('Node.js 18 or newer is needed (found ' + process.versions.node + ').');
  const url = 'http://127.0.0.1:' + PORT + '/';
  if (await alreadyRunning(url)) {
    say('VoiceScript Studio is already running at ' + url + ' — opening it.');
    openBrowser(url);
    return;
  }
  if (args.setup || !exists(SETUP_FILE)) await setup();
  else if (!engineReady()) { say('Restoring the AI engine…'); await installEngine(); }

  const server = http.createServer((req, res) => { handle(req, res).catch(err => { console.error(err); try { res.destroy(); } catch (e) {} }); });
  server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once('error', (err) => reject(err.code === 'EADDRINUSE'
      ? new Error('Port ' + PORT + ' is used by another program. Close it, or start with --port=8766 (keep using the same port: the browser keeps your transcripts per address).')
      : err));
    server.listen(PORT, '127.0.0.1', resolve);
  });
  say('');
  say('  VoiceScript Studio is running at  ' + url);
  say('  Keep this window open while you use it. Close it (or press Ctrl+C) to stop.');
  say('  Models are saved in ' + MODELS_DIR);
  say('');
  openBrowser(url);
  // report downloads the page asks for, so the terminal shows what is happening
  const seen = new Set();
  setInterval(() => {
    for (const j of jobs.values()) if (j.started && j.size > 4 * MB && !seen.has(j)) {
      seen.add(j);
      say('  Downloading ' + j.file + ' (' + fmtSize(j.size) + ') — saved for next time');
      j.once('end', () => say('  ' + (j.error ? 'Download of ' + j.file + ' failed: ' + j.error.message : 'Saved ' + j.file)));
    }
  }, 1000).unref();
}

main().catch((err) => {
  endBar();
  console.error('\n  ERROR: ' + (err && err.message || err));
  if (/connection|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|fetch failed/i.test(String(err && err.message))) console.error('  The first launch needs internet access. Check the connection (or proxy: set HTTPS_PROXY), then start again.');
  process.exitCode = 1;
});
