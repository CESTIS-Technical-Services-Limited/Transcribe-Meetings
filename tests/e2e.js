/* Headless-Chromium test suite for VoiceScript Studio.
   Run: node e2e.js [filter]
   No model weights are needed: most suites mock the Whisper / speaker
   engines in the page, and the engine suites run the real worker code
   against tests/mock-transformers.js (a stand-in for the AI library).
   Everything else (decoders, windowing, pieces, streaming, resume,
   speakers, service worker, UI, exports, AI streaming) is real. */
const { chromium } = (() => { try { return require('playwright'); } catch (e) { return require('/opt/node22/lib/node_modules/playwright'); } })();
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const http = require('http');

// A file server that can misbehave on request, for the model-download tests:
// drops or stalls connections after N bytes, ignores Range, changes the file.
const FAULT_PORT = 8082, FAULT = 'http://127.0.0.1:' + FAULT_PORT;
function startFaultServer() {
  const fresh = () => ({ log: [], drop: 0, stall: 0, after: 0, noRange: 0, etag: 'v1', rate: 0, status: 0 });
  let st = fresh();
  const byteAt = (i, seed) => (i * 31 + seed * 7 + (i >> 8)) & 255;
  const srv = http.createServer((req, res) => {
    const u = new (require('url').URL)(req.url, FAULT);
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': '*', 'Access-Control-Allow-Headers': 'Range', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (u.pathname === '/ctl') {
      if (u.searchParams.has('reset')) st = fresh();
      for (const [k, v] of u.searchParams) if (k !== 'reset') st[k] = isNaN(+v) ? v : +v;
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      return res.end(JSON.stringify(st));
    }
    const size = +(u.searchParams.get('size') || 0);
    if (!size || st.status) { res.writeHead(st.status || 404, cors); return res.end('no'); }
    const seed = st.etag.charCodeAt(st.etag.length - 1);
    const r = /bytes=(\d+)-/.exec(req.headers.range || ''), ranged = !!r && !st.noRange, start = ranged ? +r[1] : 0;
    const entry = { range: req.headers.range || '', path: u.pathname, start, sent: 0 }; st.log.push(entry);
    const h = Object.assign({ 'Content-Type': 'application/octet-stream', 'ETag': '"' + st.etag + '"', 'Accept-Ranges': 'bytes', 'Content-Length': size - start }, cors);
    if (ranged) h['Content-Range'] = 'bytes ' + start + '-' + (size - 1) + '/' + size;
    res.writeHead(ranged ? 206 : 200, h);
    const mode = st.drop > 0 ? (st.drop--, 'drop') : st.stall > 0 ? (st.stall--, 'stall') : '';
    const stopAt = mode ? start + st.after : Infinity, CH = 262144;
    let pos = start;
    const step = () => {
      if (res.destroyed) return;
      if (pos >= size) return res.end();
      if (pos >= stopAt) { if (mode === 'drop') res.destroy(); return; }      // 'stall': keep the socket open and send nothing
      const n = Math.min(CH, size - pos, stopAt - pos), b = Buffer.allocUnsafe(n);
      for (let i = 0; i < n; i++) b[i] = byteAt(pos + i, seed);
      pos += n; entry.sent += n;
      res.write(b, () => st.rate ? setTimeout(step, st.rate) : setImmediate(step));
    };
    step();
  });
  return new Promise(resolve => srv.listen(FAULT_PORT, '127.0.0.1', () => resolve(srv)));
}

const URL = 'http://127.0.0.1:8080/index.html';
const MEDIA = path.join(__dirname, 'media');
const BT = [1, 5, 9, 13, 17, 21, 25];
const filter = process.argv[2] || '';
let passed = 0, failed = 0;
const results = [];
function check(name, cond, detail) {
  if (cond) { passed++; results.push('  ✔ ' + name); }
  else { failed++; results.push('  ✘ ' + name + (detail !== undefined ? ' — ' + detail : '')); }
}
function close(a, b, tol) { return Math.abs(a - b) <= tol; }

// Injected into the page: burst detector + engine mocks.
const PAGE_HELPERS = `
window.__detectBursts = function (x, sr) {
  sr = sr || 16000; const frame = sr / 100; const times = []; let inB = false;
  for (let i = 0; i + frame <= x.length; i += frame) {
    let e = 0; for (let j = i; j < i + frame; j++) e += x[j] * x[j];
    const rms = Math.sqrt(e / frame);
    if (!inB && rms > 0.08) { inB = true; times.push(i / sr); } else if (inB && rms < 0.02) inB = false;
  }
  return times;
};
window.__mockEngines = function (opts) {
  opts = opts || {};
  const e = __vs.engine, d = __vs.speakerEngine;
  window.__calls = { transcribe: [], diarize: [], speakers: [] };
  e.ensureLoaded = async (m, cb) => { if (cb) cb({ file: 'x', loaded: 50, total: 100 }); e.device = 'wasm'; e.loadedKey = e._key(m); return 'wasm'; };
  e.transcribe = async (audio, offset) => {
    __calls.transcribe.push(offset);
    if (opts.delay) await new Promise(r => setTimeout(r, opts.delay));
    if (opts.fail && offset >= opts.fail) throw new Error('mock engine failure');
    return __detectBursts(audio).map(b => ({ start: offset + b, end: offset + b + 0.5, text: 'Burst at ' + Math.round(offset + b) + ' seconds' }));
  };
  e.reset = () => {};
  d.ensureSpeakersLoaded = async () => { if (opts.noSpeakers) throw new Error('no speaker models'); };
  d.resetSpeakers = async () => {};
  d.diarize = async (audio, offset) => { __calls.diarize.push(offset); };
  d.speakers = async (max) => { __calls.speakers.push(max); return { turns: opts.turns || [{ start: 0, end: 12, spk: 0 }, { start: 12, end: 99999, spk: 1 }], count: 2 }; };
  d.reset = () => {};
};
// Real Whisper engine code, fed by the mock AI library; speaker engine mocked.
window.__useMockLib = function (query, turns) {
  __vs.CDN_SOURCES.splice(0, 99, location.origin + '/tests/mock-transformers.js' + (query ? '?' + query : ''));
  const d = __vs.speakerEngine;
  window.__calls = { diarize: [], speakers: [] };
  d.ensureSpeakersLoaded = async () => {};
  d.resetSpeakers = async () => {};
  d.diarize = async (audio, offset) => { __calls.diarize.push(offset); };
  d.speakers = async (max) => ({ turns: turns || [{ start: 0, end: 99999, spk: 0 }], count: 1 });
  d.reset = () => {};
};
`;

async function waitStatus(page, status, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 60000)) {
    const s = await page.evaluate(() => __vs.state.transcripts[0] && __vs.state.transcripts[0].status);
    if (s === status) return true;
    await page.waitForTimeout(150);
  }
  return false;
}
async function freshPage(browser, opts) {
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  if (opts && opts.init) await page.addInitScript(opts.init);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|mock engine failure/.test(m.text())) errors.push(m.text()); });
  await page.goto(URL);
  // the first visit reloads once so the service worker can isolate the page
  await page.waitForFunction(() => window.crossOriginIsolated && window.__vs && document.querySelector('#dropzone'), null, { timeout: 15000 }).catch(() => {});
  await page.waitForFunction(() => window.__vs && document.querySelector('#dropzone'));
  await page.evaluate(PAGE_HELPERS);
  return { ctx, page, errors };
}
async function until(fn, timeout, every) {      // poll an async condition from the test side
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 15000)) { if (await fn()) return true; await new Promise(r => setTimeout(r, every || 60)); }
  return false;
}
async function waitJob(page, timeout) {   // wait for a job to start, then finish
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (await page.evaluate(() => !!__vs.state.job)) break;
    await page.waitForTimeout(50);
  }
  while (Date.now() - t0 < (timeout || 60000)) {
    if (!(await page.evaluate(() => !!__vs.state.job))) return await page.evaluate(() => __vs.state.transcripts[0].status);
    await page.waitForTimeout(150);
  }
  return 'timeout';
}

const suites = {};

/* 1. Audio sources against generated media */
suites.decoders = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  const files = [
    ['burst_44k_s16_stereo.wav', 'wav'], ['burst_16k_s16_mono.wav', 'wav'], ['burst_48k_s24_stereo.wav', 'wav'],
    ['burst_48k_f32_stereo.wav', 'wav'], ['burst_11k_u8_mono.wav', 'wav'],
    ['burst_44k_cbr128.mp3', 'mp3'], ['burst_16k_mono.mp3', 'mp3'], ['burst_44k_id3.mp3', 'mp3'],
    ['burst_48k.ogg', 'full'], ['burst_48k.webm', 'full'], ['burst_44k.flac', 'full'], ['burst_44k.m4a', 'full'],
  ];
  for (const [name, kind] of files) {
    if (!fs.existsSync(path.join(MEDIA, name))) { check(name + ' exists', false, 'missing'); continue; }
    const buf = fs.readFileSync(path.join(MEDIA, name));
    const r = await page.evaluate(async ({ name, b64 }) => {
      const bin = atob(b64); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const file = new File([u8], name, { type: '' });
      const t0 = performance.now();
      try {
        const src = await __vs.openAudioSource(file);
        const full = await src.read(0, src.durationSec);
        const sub = await src.read(8.5, 14.2);
        const edge = await src.read(4.9, 5.3);
        return { kind: src.kind, dur: src.durationSec, fullLen: full.length, bursts: __detectBursts(full), sub: __detectBursts(sub), subLen: sub.length, edgeLen: edge.length, edgeBursts: __detectBursts(edge), ms: performance.now() - t0 };
      } catch (e) { return { error: e.message }; }
    }, { name, b64: buf.toString('base64') });
    if (r.error) {
      // Chromium (open-source) has no AAC decoder; anything else failing is a bug.
      check(name + ' decodes', name.endsWith('.m4a') && /decoded as audio/.test(r.error), r.error);
      continue;
    }
    check(name + ' uses ' + kind + ' reader', r.kind === kind, r.kind);
    check(name + ' duration ≈ 28 s', close(r.dur, 28, 0.15), r.dur);
    check(name + ' output length matches duration', close(r.fullLen, r.dur * 16000, 200), r.fullLen);
    const tol = kind === 'mp3' ? 0.06 : 0.03;
    const ok = r.bursts.length === BT.length && r.bursts.every((b, i) => close(b, BT[i], tol));
    check(name + ' burst timing (±' + tol * 1000 + ' ms)', ok, JSON.stringify(r.bursts));
    check(name + ' window 8.5–14.2 s', r.sub.length === 2 && close(r.sub[0], 0.5, tol) && close(r.sub[1], 4.5, tol) && close(r.subLen, 5.7 * 16000, 2), JSON.stringify([r.sub, r.subLen]));
    check(name + ' window 4.9–5.3 s', r.edgeLen === Math.round(0.4 * 16000) && r.edgeBursts.length === 1 && close(r.edgeBursts[0], 0.1, tol), JSON.stringify([r.edgeLen, r.edgeBursts]));
  }
  // long files: read a window deep inside without decoding everything
  for (const name of ['long_40min.mp3', 'long_40min_16k.wav']) {
    const p = path.join(MEDIA, name);
    if (!fs.existsSync(p)) { check(name + ' exists', false, 'missing'); continue; }
    const r = await page.evaluate(async ({ url, name }) => {
      const resp = await fetch(url); const blob = await resp.blob();
      const file = new File([blob], name);
      const t0 = performance.now();
      const src = await __vs.openAudioSource(file, () => {});
      const opened = performance.now() - t0;
      const w = await src.read(1500, 1675);
      const tail = await src.read(src.durationSec - 100, src.durationSec);
      return { kind: src.kind, dur: src.durationSec, opened, bursts: __detectBursts(w), tail: __detectBursts(tail), tailLen: tail.length };
    }, { url: 'http://127.0.0.1:8080/__media/' + name, name });
    check(name + ' streams (' + r.kind + ') and indexes quickly', r.kind !== 'full' && r.opened < 8000, JSON.stringify([r.kind, Math.round(r.opened) + ' ms']));
    check(name + ' duration ≈ 40 min', close(r.dur, 2400, 0.2), r.dur);
    check(name + ' mid-file window bursts at 1530/1590/1650 s', r.bursts.length === 3 && close(r.bursts[0], 30, 0.05) && close(r.bursts[1], 90, 0.05) && close(r.bursts[2], 150, 0.05), JSON.stringify(r.bursts));
    check(name + ' tail window bursts', r.tail.length === 2 && close(r.tail[0], 10, 0.07) && close(r.tail[1], 70, 0.07) && close(r.tailLen, 100 * 16000, 2), JSON.stringify([r.tail, r.tailLen]));
  }
  // pure functions
  const pf = await page.evaluate(() => {
    const out = {};
    // resampler: a 440 Hz tone at 44.1k stays 440 Hz at 16k, unit gain
    const sr = 44100, n = sr; const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = Math.sin(2 * Math.PI * 440 * i / sr);
    const y = __vs.resampleTo16k(x, sr);
    let zc = 0; for (let i = 1 + 800; i < y.length - 800; i++) if ((y[i - 1] < 0) !== (y[i] < 0)) zc++;
    let peak = 0; for (let i = 800; i < y.length - 800; i++) peak = Math.max(peak, Math.abs(y[i]));
    out.rsLen = y.length; out.rsHz = zc / 2 / ((y.length - 1600) / 16000); out.rsPeak = peak;
    // aliasing: 12 kHz tone must be attenuated after downsampling (above 8 kHz Nyquist)
    const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = Math.sin(2 * Math.PI * 12000 * i / sr);
    const ya = __vs.resampleTo16k(a, sr); let ap = 0; for (let i = 800; i < ya.length - 800; i++) ap = Math.max(ap, Math.abs(ya[i]));
    out.aliasPeak = ap;
    // upsampling 8k -> 16k
    const u = new Float32Array(8000); for (let i = 0; i < 8000; i++) u[i] = Math.sin(2 * Math.PI * 300 * i / 8000);
    out.upLen = __vs.resampleTo16k(u, 8000).length;
    // quietestCut picks the silent gap
    const q = new Float32Array(16000 * 4); for (let i = 0; i < q.length; i++) q[i] = (i > 16000 * 1.5 && i < 16000 * 2.5) ? 0 : 0.3 * Math.sin(i);
    out.cut = __vs.quietestCut(q, 16000, q.length) / 16000;
    // conditionWindow normalises quiet audio but not silence
    const rmsFrom = (x, from) => { let e = 0; for (let i = from; i < x.length; i++) e += x[i] * x[i]; return Math.sqrt(e / (x.length - from)); };
    const quiet = new Float32Array(16000); for (let i = 0; i < quiet.length; i++) quiet[i] = 0.05 * Math.sin(2 * Math.PI * 300 * i / 16000);
    __vs.conditionWindow(quiet); out.normRms = rmsFrom(quiet, 2000);
    // a distant talker: -45 dBFS speech for 6 s inside a 2-minute window of silence
    const far = new Float32Array(16000 * 120);
    for (let i = 16000 * 50; i < 16000 * 56; i++) far[i] = 0.0056 * Math.sin(2 * Math.PI * 220 * i / 16000) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * i / 16000));
    out.farSilentBefore = __vs.isSilent(far);
    __vs.conditionWindow(far); out.farSilent = __vs.isSilent(far);
    let fp = 0; for (let i = 0; i < far.length; i++) fp = Math.max(fp, Math.abs(far[i])); out.farPeak = fp;
    // digital silence and dither-level noise stay silent and untouched
    const zero = new Float32Array(16000 * 10); __vs.conditionWindow(zero); out.zeroSilent = __vs.isSilent(zero);
    const dither = new Float32Array(16000 * 10); for (let i = 0; i < dither.length; i++) dither[i] = (Math.random() - 0.5) * 6e-5;
    __vs.conditionWindow(dither); out.ditherSilent = __vs.isSilent(dither);
    let dp = 0; for (let i = 0; i < dither.length; i++) dp = Math.max(dp, Math.abs(dither[i])); out.ditherPeak = dp;
    // one loud click must not stop quiet speech being boosted, and nothing clips
    const click = new Float32Array(16000 * 10);
    for (let i = 0; i < click.length; i++) click[i] = 0.01 * Math.sin(2 * Math.PI * 300 * i / 16000);
    for (let i = 80000; i < 80040; i++) click[i] = 0.99;
    __vs.conditionWindow(click); out.clickRms = rmsFrom(click, 2000);
    let cp = 0; for (let i = 0; i < click.length; i++) cp = Math.max(cp, Math.abs(click[i])); out.clickPeak = cp;
    // assignSpeakers majority overlap + nearest fallback
    const segs = [{ start: 0, end: 4, text: 'a b c d' }, { start: 4.5, end: 9, text: 'e f' }, { start: 20, end: 21, text: 'g' }, { start: 22, end: 23, text: 'h i j k' }, { start: 30, end: 31, text: 'far' }];
    __vs.assignSpeakers(segs, [{ start: 0, end: 5, spk: 0 }, { start: 5, end: 10, spk: 1 }, { start: 19, end: 20.9, spk: 1 }, { start: 22, end: 23, spk: 0 }]);
    out.spk = segs.map(s => s.spk);
    out.split = __vs.splitTranscriptText('a\nbb\nccc\ndddd', 6).length;
    return out;
  });
  check('resampler 44.1k→16k length', close(pf.rsLen, 16000, 2), pf.rsLen);
  check('resampler keeps 440 Hz', close(pf.rsHz, 440, 3), pf.rsHz);
  check('resampler unit gain', close(pf.rsPeak, 1, 0.03), pf.rsPeak);
  check('resampler rejects >Nyquist (aliasing)', pf.aliasPeak < 0.05, pf.aliasPeak);
  check('resampler upsamples 8k→16k', pf.upLen === 16000, pf.upLen);
  check('quietestCut finds the gap', pf.cut > 1.5 && pf.cut < 2.5, pf.cut);
  check('conditionWindow normalises level', close(pf.normRms, 0.25, 0.02), pf.normRms);
  check('quiet distant speech is not treated as silence', !pf.farSilentBefore && !pf.farSilent, pf.farSilentBefore + '/' + pf.farSilent);
  check('quiet distant speech is boosted', pf.farPeak > 0.2 && pf.farPeak <= 1, pf.farPeak);
  check('digital silence is skipped', pf.zeroSilent);
  check('dither noise is skipped and not amplified', pf.ditherSilent && pf.ditherPeak < 1e-4, pf.ditherSilent + ' ' + pf.ditherPeak);
  check('a click does not block the boost', pf.clickRms > 0.1, pf.clickRms);
  check('limiter keeps samples in range', pf.clickPeak <= 1, pf.clickPeak);
  check('assignSpeakers', JSON.stringify(pf.spk) === JSON.stringify([0, 1, 1, 0, null]), JSON.stringify(pf.spk));
  check('splitTranscriptText keeps lines whole', pf.split === 3, pf.split);
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 2. Full pipeline with mocked engines: upload, speakers, UI, exports */
suites.pipeline = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  await page.evaluate(() => __mockEngines({}));
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_44k_cbr128.mp3'));
  check('job shows progress panel', await page.waitForSelector('#proc-panel', { timeout: 10000 }).then(() => true).catch(() => false));
  check('transcript finishes', await waitStatus(page, 'ready', 60000));
  const t = await page.evaluate(() => JSON.parse(JSON.stringify(__vs.state.transcripts[0])));
  check('7 segments from bursts', t.segments.length === 7, t.segments.length);
  check('segment times correct', t.segments.every((s, i) => close(s.start, BT[i], 0.1)), JSON.stringify(t.segments.map(s => s.start)));
  check('duration recorded', close(t.durationSec, 28, 0.15), t.durationSec);
  check('processedSec reaches end', close(t.processedSec, t.durationSec, 0.01), t.processedSec);
  check('speakers assigned by overlap', t.segments.map(s => s.spk).join('') === '0001111', t.segments.map(s => s.spk).join(''));
  check('speakerCount stored', t.speakerCount === 2 && t.diarized === true);
  check('diarize called per window', (await page.evaluate(() => __calls.diarize.length)) === 1);
  check('UI shows speaker labels', (await page.$$eval('.seg-spk', els => els.map(e => e.textContent))).join(',') === 'Speaker 1,Speaker 2');
  check('7 segment rows rendered', (await page.$$('.seg')).length === 7);
  // rename a speaker
  await page.click('.seg-spk');
  await page.fill('#pd-in', 'Alice');
  await page.click('#pd-yes');
  await page.waitForTimeout(200);
  check('speaker renamed everywhere', (await page.$$eval('.seg-spk', els => els.map(e => e.textContent))).join(',') === 'Alice,Speaker 2');
  // exports
  const ex = await page.evaluate(() => {
    const t = __vs.state.transcripts[0];
    return { txt: __vs.transcriptFullText(t, true), srt: __vs.toSrt(t), vtt: __vs.toVtt(t), csv: __vs.toCsv(t), json: JSON.parse(__vs.toJsonExport(t)) };
  });
  check('TXT has timestamps and speakers', /^\[00:01\] Alice: Burst at 1 seconds$/m.test(ex.txt), ex.txt.split('\n')[0]);
  check('SRT numbered with speakers', /^1\n00:00:01,0\d\d --> 00:00:01,5\d\d\nAlice: Burst at 1 seconds/.test(ex.srt), ex.srt.slice(0, 60));
  check('VTT uses voice tags', ex.vtt.startsWith('WEBVTT') && ex.vtt.includes('<v Alice>Burst at 1 seconds</v>'));
  check('CSV has speaker column', ex.csv.split('\n')[0] === 'start,end,speaker,text' && ex.csv.includes('"Alice","Burst at 1 seconds"'));
  check('JSON has speakers map', ex.json.speakers['0'] === 'Alice' && ex.json.segments[6].speaker === 'Speaker 2');
  // DOCX download is a valid zip with the speaker name in it
  await page.click('.tv-actions .btn-primary');
  check('export menu opens', await page.$eval('.menu', el => el.classList.contains('open')));
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('.menu-item:has-text(".docx")')]);
  const dlPath = path.join(__dirname, 'out.docx');
  await dl.saveAs(dlPath);
  let docxOk = false;
  try { docxOk = execSync(`python3 -c "import zipfile,sys; z=zipfile.ZipFile('${dlPath}'); assert z.testzip() is None; d=z.read('word/document.xml').decode(); assert 'Alice' in d and 'Burst at 25 seconds' in d; print('ok')"`).toString().trim() === 'ok'; } catch (e) { docxOk = false; }
  check('DOCX is a valid zip with speakers', docxOk);
  // bulk export zip
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => App.exportAll())]);
  const zipPath = path.join(__dirname, 'out.zip');
  await dl2.saveAs(zipPath);
  let zipOk = false;
  try { zipOk = execSync(`python3 -c "import zipfile; z=zipfile.ZipFile('${zipPath}'); n=z.namelist(); assert len(n)==3 and any(x.endswith('.srt') for x in n); print('ok')"`).toString().trim() === 'ok'; } catch (e) {}
  check('Export-all ZIP valid', zipOk);
  // search + player + speed
  await page.fill('#tv-search', 'at 9');
  await page.waitForTimeout(400);
  check('search highlights', (await page.textContent('#tv-count')) === '1 match');
  check('player attached', await page.$eval('#player-bar', el => el.style.display !== 'none'));
  await page.selectOption('.player-extra select', '1.5');
  check('playback speed persisted', (await page.evaluate(() => __vs.state.settings.playbackRate)) === 1.5);
  // sidebar meta
  check('sidebar shows speakers', (await page.textContent('.lib-sub')).includes('2 spk'));
  // keyboard shortcuts drive the player
  await page.click('.seg-x[data-i="3"]');
  await page.keyboard.press('Control+Shift+ArrowUp');
  await page.waitForTimeout(300);
  check('Ctrl+Shift+Up seeks to the edited line', close(await page.evaluate(() => document.querySelector('#player').currentTime), 12.9, 1.2), await page.evaluate(() => document.querySelector('#player').currentTime));
  await page.keyboard.press('Control+Enter');
  await page.waitForTimeout(100);
  check('Ctrl+Enter pauses', await page.evaluate(() => document.querySelector('#player').paused));
  await page.keyboard.press('Control+Shift+ArrowRight');
  check('Ctrl+Shift+Right seeks +5 s', close(await page.evaluate(() => document.querySelector('#player').currentTime), 17.9, 1.5));
  await page.keyboard.press('Escape');
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 3. Long file: windowing, cancel, resume, interrupted-session recovery */
suites.resume = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  await page.evaluate(() => __mockEngines({ delay: 250 }));
  await page.setInputFiles('#file-input', path.join(MEDIA, 'long_40min_16k.wav'));
  // stop after a few windows
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    const p = await page.evaluate(() => (__vs.state.transcripts[0] || {}).processedSec || 0);
    if (p > 400) break;
    await page.waitForTimeout(100);
  }
  await page.click('text=Stop transcription');
  check('stopped with partial transcript', await waitStatus(page, 'ready', 15000));
  const part = await page.evaluate(() => { const t = __vs.state.transcripts[0]; return { n: t.segments.length, p: t.processedSec, calls: __calls.transcribe.length, dur: t.durationSec }; });
  check('windows are ~2 min and cut at quiet points', part.calls >= 3 && part.p > 300 && part.p < 700, JSON.stringify(part));
  check('resume box shown', await page.$('.resume-box') !== null);
  const expectedPartial = Math.floor((part.p - 30) / 60) + 1;
  check('partial segments match processed range', part.n === expectedPartial, part.n + ' vs ' + expectedPartial);
  // resume
  await page.evaluate(() => { __calls.transcribe = []; __calls.diarize = []; });
  await page.evaluate(() => __mockEngines({ delay: 0 }));
  await page.click('.resume-box .btn-primary');
  check('resume finishes', (await waitJob(page, 120000)) === 'ready');
  const done = await page.evaluate(() => {
    const t = __vs.state.transcripts[0];
    const starts = t.segments.map(s => Math.round(s.start));
    return { n: t.segments.length, p: t.processedSec, dur: t.durationSec, sorted: starts.every((v, i) => i === 0 || v > starts[i - 1]), first: starts[0], last: starts[starts.length - 1], firstT: __calls.transcribe[0], firstD: __calls.diarize[0], spk: t.speakerCount };
  });
  check('all 40 bursts after resume, no duplicates', done.n === 40 && done.sorted && done.first === 30 && done.last === 2370, JSON.stringify(done));
  check('resume skipped already-transcribed audio', done.firstT >= part.p - 1, done.firstT + ' vs ' + part.p);
  check('speakers re-analysed from the start on resume', done.firstD === 0, done.firstD);
  check('processedSec at end', close(done.p, done.dur, 0.01));
  // interrupted-session recovery: mark processing in DB, reload
  await page.evaluate(async () => { const t = __vs.state.transcripts[0]; t.status = 'processing'; t.processedSec = 1000; await __vs.saveTranscript(t); });
  await page.reload();
  await page.waitForFunction(() => window.__vs && __vs.state.transcripts.length);
  await page.evaluate(PAGE_HELPERS);
  const rec = await page.evaluate(() => { const t = __vs.state.transcripts[0]; return { s: t.status, e: t.error }; });
  check('interrupted job recovered as resumable', rec.s === 'error' && /Resume below/.test(rec.e), JSON.stringify(rec));
  await page.evaluate(() => App.go('t/' + __vs.state.transcripts[0].id));
  await page.waitForSelector('.err-box');
  check('resume button offered', (await page.textContent('.err-box')).includes('Resume from 16:40'));
  // failure path: engine error → friendly error, retry possible
  await page.evaluate(() => __mockEngines({ fail: 100 }));
  await page.click('.err-box .btn:not(.btn-primary)');   // start over
  check('failure surfaces as error status', (await waitJob(page, 60000)) === 'error');
  const errT = await page.evaluate(() => __vs.state.transcripts[0].error);
  check('error message kept', /mock engine failure/.test(errT), errT);
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 4. Speaker models unavailable → transcription still succeeds */
suites.graceful = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  await page.evaluate(() => __mockEngines({ noSpeakers: true }));
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  check('finishes without speakers', await waitStatus(page, 'ready', 60000));
  const t = await page.evaluate(() => { const t = __vs.state.transcripts[0]; return { n: t.segments.length, spk: t.segments.map(s => s.spk), count: t.speakerCount }; });
  check('segments present, no speaker labels', t.n === 7 && t.spk.every(s => s == null) && !t.count, JSON.stringify(t));
  check('no speaker UI', (await page.$$('.seg-spk')).length === 0);
  // real worker boots (loads the engine source) even though the CDNs are unreachable
  await page.evaluate(() => __vs.CDN_SOURCES.splice(0, 99, 'http://127.0.0.1:9/blocked-1.js', 'http://127.0.0.1:9/blocked-2.js'));
  const boot = await page.evaluate(async () => {
    const E = __vs.engine.constructor; const e = new E('probe');
    try { await e._request({ type: 'ping' }); return 'booted'; } catch (err) { return 'error: ' + err.message; }
  });
  check('worker script boots and answers', boot === 'booted', boot);
  const load = await page.evaluate(async () => {
    const E = __vs.engine.constructor; const e = new E('probe2');
    try { await e.ensureLoaded('onnx-community/whisper-tiny'); return 'loaded'; } catch (err) { return err.message; }
  });
  check('blocked CDN gives a friendly engine error', /Could not download the AI engine/.test(load), load);
  // GPU trouble (garbage output or an exception) switches the engine to the CPU and redoes the window
  const fb = await page.evaluate(async () => {
    const E = __vs.engine.constructor;
    const run = async (mode) => {
      const e = new E('gpu-' + mode), loads = [], calls = [];
      __vs.state.settings.gpuSkip = {};       // what an earlier run learnt about the GPU is remembered; start clean
      e.worker = { postMessage() {}, terminate() {} };
      e._request = async (msg) => {
        if (msg.type === 'load') { loads.push(msg.forceDevice || 'auto'); return { device: msg.forceDevice === 'wasm' ? 'wasm' : 'webgpu' }; }
        calls.push({ device: e.device, n: msg.audio.length, detect: msg.detect });
        if (e.device === 'webgpu') { if (mode === 'throw') throw new Error('GPUBuffer destroyed'); return { cues: [], suspect: true }; }
        return { cues: [{ start: 0, end: 1, text: 'hello there' }], language: 'fr' };
      };
      await e.ensureLoaded('onnx-community/whisper-tiny');
      const cues = await e.transcribe(new Float32Array(16000).fill(0.1), 0, null, 'transcribe');
      const again = await e.ensureLoaded('onnx-community/whisper-tiny');
      return { text: cues.map(c => c.text).join(' '), loads, calls, cpuOnly: e.cpuOnly, device: e.device, again, lang: e.lastLanguage };
    };
    const prev = __vs.state.gpu;
    const out = { suspect: await run('suspect'), thrown: await run('throw') };
    __vs.state.gpu = prev; __vs.state.settings.gpuSkip = {};
    return out;
  });
  for (const k of ['suspect', 'thrown']) {
    const r = fb[k];
    check('GPU ' + k + ' output falls back to CPU', r.text === 'hello there' && r.cpuOnly && r.device === 'wasm' && r.again === 'wasm', JSON.stringify(r));
    check('GPU ' + k + ': CPU reload forced and window re-sent intact', JSON.stringify(r.loads) === '["auto","wasm"]' && r.calls.length === 2 && r.calls[1].n === 16000 && r.calls[1].device === 'wasm', JSON.stringify(r));
  }
  check('auto language asks the engine to detect it', fb.suspect.calls[0].detect === true && fb.suspect.lang === 'fr', JSON.stringify(fb.suspect));
  const cpuPref = await page.evaluate(async () => {
    const E = __vs.engine.constructor; const e = new E('cpu-pref'); const loads = [];
    e.worker = { postMessage() {}, terminate() {} };
    e._request = async (msg) => { loads.push(msg.forceDevice || 'auto'); return { device: msg.forceDevice === 'wasm' ? 'wasm' : 'webgpu' }; };
    __vs.state.settings.useGpu = false;
    const d = await e.ensureLoaded('m');
    __vs.state.settings.useGpu = true;
    return { d, loads };
  });
  check('"Use GPU" off forces the CPU', cpuPref.d === 'wasm' && cpuPref.loads[0] === 'wasm', JSON.stringify(cpuPref));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 5. Recording with a fake microphone + live captions */
suites.recording = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  await page.evaluate(() => __mockEngines({}));
  await page.evaluate(() => App.setOpt('liveCaptions', true));
  await page.click('.rec-btn');
  await page.waitForSelector('#rec-timer', { timeout: 10000 });
  check('recording started', await page.evaluate(() => __vs.state.settings.recSource === 'mic' && document.querySelector('#live-cap') !== null));
  await page.waitForTimeout(13500);
  const live = await page.evaluate(() => ({ chunks: __calls.transcribe.length }));
  check('live caption chunk sent to engine', live.chunks >= 1, JSON.stringify(live));
  await page.click('text=Pause');
  check('paused state', (await page.textContent('.rec-state')).includes('paused'));
  await page.click('text=Resume');
  await page.click('text=Stop & transcribe');
  check('recording transcribed', await waitStatus(page, 'ready', 60000));
  const t = await page.evaluate(() => { const t = __vs.state.transcripts[0]; return { title: t.title, dur: t.durationSec, src: t.sourceName }; });
  check('recording saved as transcript', /^Recording/.test(t.title) && t.dur > 10 && t.dur < 20, JSON.stringify(t));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 6. AI assistant: streamed SSE, chunked long transcripts, refusal */
suites.ai = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  await page.evaluate(() => __mockEngines({}));
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  await waitStatus(page, 'ready', 60000);
  const requests = [];
  await page.route('https://api.anthropic.com/v1/messages', async (route) => {
    const body = JSON.parse(route.request().postData());
    requests.push({ headers: route.request().headers(), body });
    const text = body.messages[0].content;
    const isMerge = /partial results/.test(text);
    const reply = isMerge ? 'MERGED(' + (text.match(/RESULT FOR PART/g) || []).length + ')' : 'OUT[' + text.length + ']';
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","usage":{}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"' + reply.slice(0, 3) + '"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"' + reply.slice(3) + '"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse });
  });
  await page.evaluate(() => App.setOpt('apiKey', 'sk-ant-test'));
  await page.evaluate(() => App.openAI(__vs.state.transcripts[0].id));
  await page.click('.chip[data-k="summary"]');
  await page.click('#ai-run');
  await page.waitForSelector('.ai-out', { timeout: 15000 });
  const aiText = await page.evaluate(() => __vs.state.transcripts[0].ai.text);
  check('single-request result saved and shown', /^OUT\[\d+\]$/.test(aiText) && (await page.textContent('.ai-out')).includes(aiText), aiText);
  const r0 = requests[0];
  check('uses Claude Opus 5, streaming, fallbacks', r0.body.model === 'claude-opus-5' && r0.body.stream === true && r0.body.fallbacks === 'default' && r0.headers['anthropic-beta'] === 'server-side-fallback-2026-07-01' && r0.headers['anthropic-dangerous-direct-browser-access'] === 'true', JSON.stringify(r0.body.model));
  check('transcript with speakers sent', /Speaker 1: Burst at 1 seconds/.test(r0.body.messages[0].content));
  // long transcript → parts + merge
  await page.evaluate(async () => {
    const t = __vs.state.transcripts[0];
    t.segments = []; for (let i = 0; i < 9000; i++) t.segments.push({ start: i, end: i + 1, text: 'This is a fairly long sentence number ' + i + ' used to inflate the transcript for chunking tests, lorem ipsum dolor sit amet.', spk: i % 2 });
    await __vs.saveTranscript(t); App.go(''); App.go('t/' + t.id);
  });
  await page.waitForSelector('.tv-actions');
  requests.length = 0;
  await page.evaluate(() => App.openAI(__vs.state.transcripts[0].id));
  check('long transcript notice', (await page.textContent('.modal')).includes('processed in'));
  await page.click('.chip[data-k="minutes"]');
  await page.click('#ai-run');
  await page.waitForFunction(() => __vs.state.transcripts[0].ai && /^MERGED/.test(__vs.state.transcripts[0].ai.text), null, { timeout: 30000 });
  const merged = await page.evaluate(() => __vs.state.transcripts[0].ai.text);
  const parts = requests.length - 1;
  check('long transcript chunked then merged', parts >= 3 && merged === 'MERGED(' + parts + ')', merged + ' from ' + requests.length + ' requests');
  check('parts respect the chunk size', requests.slice(0, -1).every(r => r.body.messages[0].content.length < 360000));
  // map-only preset just concatenates
  requests.length = 0;
  await page.evaluate(() => App.openAI(__vs.state.transcripts[0].id));
  await page.click('.chip[data-k="clean"]');
  await page.click('#ai-run');
  await page.waitForFunction(() => __vs.state.transcripts[0].ai && /^OUT/.test(__vs.state.transcripts[0].ai.text), null, { timeout: 30000 });
  check('clean-up concatenates parts without a merge call', requests.length === parts && (await page.evaluate(() => __vs.state.transcripts[0].ai.text.split('\n\n').length)) === parts);
  // refusal
  await page.unroute('https://api.anthropic.com/v1/messages');
  await page.route('https://api.anthropic.com/v1/messages', route => route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal","stop_details":{"type":"refusal","category":"other"}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n' }));
  await page.evaluate(async () => { const t = __vs.state.transcripts[0]; t.segments = t.segments.slice(0, 5); await __vs.saveTranscript(t); });
  await page.evaluate(() => App.openAI(__vs.state.transcripts[0].id));
  await page.click('#ai-run');
  await page.waitForFunction(() => /declined/.test(document.querySelector('#ai-status').textContent), null, { timeout: 10000 });
  check('refusal reported', true);
  // 401
  await page.unroute('https://api.anthropic.com/v1/messages');
  await page.route('https://api.anthropic.com/v1/messages', route => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":{"message":"invalid x-api-key"}}' }));
  await page.click('#ai-run');
  await page.waitForFunction(() => /rejected \(401\)/.test(document.querySelector('#ai-status').textContent), null, { timeout: 10000 });
  check('401 explained', true);
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 6b. Speaker clustering + filters inside the worker source */
suites.speakers = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  const r = await page.evaluate(() => {
    const fake = { postMessage() {}, navigator };
    new Function('self', document.getElementById('engine-src').textContent)(fake);
    const W = fake.__internals;
    // deterministic pseudo-random unit vectors
    let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
    const unit = (v) => { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s); return Float32Array.from(v, x => x / s); };
    const dim = 32, bases = [0, 1, 2].map(() => unit(Float32Array.from({ length: dim }, rnd)));
    const emb = (k, noise) => unit(Float32Array.from(bases[k], (x, i) => x + noise * rnd()));
    const out = {};
    // 3 speakers, 40 items each, interleaved in time; some without embeddings
    W.D.items.length = 0; W.D.segs.length = 0;
    for (let i = 0; i < 120; i++) {
      const k = i % 3, t0 = i * 10;
      W.D.items.push({ time: t0, emb: i % 17 === 5 ? null : emb(k, 0.35), dur: 3 + (i % 4) });
      W.D.segs.push({ start: t0, end: t0 + 4, item: i });
      W.D.segs.push({ start: t0 + 4.2, end: t0 + 6, item: i });   // gap < 0.4 s merges into one turn
    }
    const auto = W.finalizeSpeakers({ maxSpeakers: 0 });
    out.autoCount = auto.count;
    out.autoTurns = auto.turns.length;
    // every embedded item must land in the cluster of its ground-truth speaker (un-embedded ones follow a neighbour)
    const byTruth = [new Set(), new Set(), new Set()];
    auto.turns.forEach(t => { const i = Math.round(t.start / 10); if (W.D.items[i].emb) byTruth[i % 3].add(t.spk); });
    out.autoConsistent = byTruth.every(s => s.size === 1) && new Set(byTruth.map(s => [...s][0])).size === 3;
    out.firstIds = auto.turns.slice(0, 3).map(t => t.spk);
    out.merged = auto.turns.every(t => Math.abs((t.end - t.start) - 6) < 0.01);
    const two = W.finalizeSpeakers({ maxSpeakers: 2 });
    out.capCount = two.count;
    const one = W.finalizeSpeakers({ maxSpeakers: 1 });
    out.oneCount = one.count;
    out.oneAllSame = one.turns.every(t => t.spk === 0);
    // no embeddings at all → single speaker, no crash
    W.D.items.forEach(it => { it.emb = null; });
    const none = W.finalizeSpeakers({ maxSpeakers: 0 });
    out.noneOk = none.turns.length > 0 && none.turns.every(t => t.spk === 0);
    // hallucination filters
    out.hallu = W.isHallucinated('the the the the the the the the the the the the the the the the the the');
    out.notHallu = W.isHallucinated('This is a perfectly normal sentence with varied words in it, thank you very much.');
    out.boiler = ['Thanks for watching!', 'Subtitles by the Amara.org community', 'you', '...', '♪♪'].map(W.isBoilerplate);
    out.notBoiler = ['Thank you, that helps.', 'You should see this.'].map(W.isBoilerplate);
    out.collapse = ['we can we can we can we can go', "I don't know, I don't know.", 'no no no no', 'the cat sat'].map(W.collapseRepeats);
    out.dtypes = { tinyCpu: W.whisperDtypes('onnx-community/whisper-tiny', 'wasm')[0], gpu: W.whisperDtypes('onnx-community/whisper-small', 'webgpu') };
    return out;
  });
  check('auto clustering finds 3 speakers', r.autoCount === 3, r.autoCount);
  check('turns consistent with ground truth', r.autoConsistent);
  check('speakers numbered by first appearance', JSON.stringify(r.firstIds) === '[0,1,2]', JSON.stringify(r.firstIds));
  check('adjacent turns merged', r.merged && r.autoTurns === 120, r.autoTurns);
  check('maximum of 2 speakers respected', r.capCount === 2, r.capCount);
  check('single speaker cap', r.oneCount === 1 && r.oneAllSame);
  check('no embeddings handled', r.noneOk);
  check('hallucination loop detected', r.hallu === true && r.notHallu === false);
  check('repetition loops collapsed, natural repeats kept', JSON.stringify(r.collapse) === JSON.stringify(['we can we can go', "I don't know, I don't know.", 'no no', 'the cat sat']), JSON.stringify(r.collapse));
  check('no 4-bit or 8-bit-encoder weights by default', r.dtypes.tinyCpu.encoder_model === 'fp32' && r.dtypes.gpu.every(d => d.decoder_model_merged !== 'q4' || d !== r.dtypes.gpu[0]), JSON.stringify(r.dtypes));
  check('boilerplate filtered', r.boiler.every(Boolean) && r.notBoiler.every(x => !x), JSON.stringify([r.boiler, r.notBoiler]));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 7. Settings & misc UI */
suites.ui = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  check('home renders 4 option fields', (await page.$$('.opts-row .field')).length === 4);
  check('language list is complete', (await page.$$('#opt-lang option')).length >= 99);
  await page.selectOption('#opt-spk', '3');
  check('speaker option persists', await page.evaluate(() => __vs.state.settings.speakers === true && __vs.state.settings.maxSpeakers === 3));
  await page.selectOption('#opt-spk', 'off');
  check('speakers can be turned off', await page.evaluate(() => __vs.state.settings.speakers === false));
  await page.click('text=Settings');
  await page.waitForSelector('.modal');
  check('settings has advanced section', (await page.textContent('.modal')).includes('Custom Whisper model'));
  await page.click('details.adv summary');
  await page.fill('input[placeholder^="e.g. onnx-community"]', 'someone/whisper-finetune');
  await page.keyboard.press('Tab');
  await page.selectOption('.modal select', 'custom');
  check('custom model id used', await page.evaluate(() => window.__vs && __vs.state.settings.customModel === 'someone/whisper-finetune' && __vs.state.settings.quality === 'custom'));
  await page.click('.x-btn');
  await page.reload();
  await page.waitForFunction(() => window.__vs && document.querySelector('#dropzone'));
  check('settings persist across reload', await page.evaluate(() => __vs.state.settings.customModel === 'someone/whisper-finetune' && __vs.state.settings.speakers === false));
  await page.selectOption('.rec-opts select', 'mic+system');
  check('record source persists', await page.evaluate(() => __vs.state.settings.recSource === 'mic+system'));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 9. The real engine worker (mock AI library): pieces, streaming, per-piece resume */
suites.engine = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  // piece splitting: cuts land in pauses, pieces fit one Whisper pass, nothing is lost
  const sp = await page.evaluate(() => {
    const fake = { postMessage() {}, navigator };
    new Function('self', document.getElementById('engine-src').textContent)(fake);
    const W = fake.__internals, SR = 16000;
    let seed = 3; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
    const mk = (sec, gaps) => { const x = new Float32Array(sec * SR); for (let i = 0; i < x.length; i++) { const t = i / SR; const g = gaps.some(([a, b]) => t >= a && t < b); x[i] = (g ? 0.002 : 0.5) * rnd(); } return x; };
    const gaps = [[9, 9.4], [21, 21.6], [26.5, 27], [44, 44.5], [52, 52.8], [70, 70.3], [79.5, 80], [101, 101.5], [118, 118.6], [131, 131.4], [140, 140.5], [150, 150.5]];
    const a = W.splitPieces(mk(160, gaps));
    const inGap = a.slice(0, -1).every(([, e]) => gaps.some(([g0, g1]) => e / SR >= g0 && e / SR <= g1));
    const noGaps = W.splitPieces(mk(95, []));
    const shortTail = W.splitPieces(mk(31, []));
    return {
      n: a.length, inGap, max: Math.max(...a.map(([s, e]) => (e - s) / SR)), cuts: a.map(([, e]) => +(e / SR).toFixed(1)),
      contiguous: a.every(([s], i) => s === (i ? a[i - 1][1] : 0)) && a[a.length - 1][1] === 160 * SR,
      one: W.splitPieces(mk(20, [])).length, empty: W.splitPieces(new Float32Array(0)).length,
      noGapsMax: Math.max(...noGaps.map(([s, e]) => (e - s) / SR)), noGapsN: noGaps.length,
      tailMin: Math.min(...shortTail.map(([s, e]) => (e - s) / SR)), tailN: shortTail.length,
    };
  });
  check('pieces are cut inside pauses', sp.inGap, JSON.stringify(sp.cuts));
  check('pieces fit one Whisper pass (≤ 29 s)', sp.max <= 29 && sp.noGapsMax <= 29, sp.max + ' / ' + sp.noGapsMax);
  check('pieces cover the window with no gap or overlap', sp.contiguous);
  check('long pieces are preferred (few passes)', sp.n <= 7 && sp.noGapsN === 4, sp.n + ' / ' + sp.noGapsN);
  check('short audio is one piece; empty audio none', sp.one === 1 && sp.empty === 0);
  check('no tiny last piece', sp.tailN === 2 && sp.tailMin > 9, sp.tailN + ' / ' + sp.tailMin);

  // a real run: text and progress arrive while a window is still being worked on
  await page.evaluate(() => { __useMockLib('delay=120'); __vs.state.settings.speakers = true; });
  await page.setInputFiles('#file-input', path.join(MEDIA, 'long_40min_16k.wav'));
  const seen = { pcts: new Set(), procs: new Set(), preview: '', firstSeg: null, phase: '' };
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    const s = await page.evaluate(() => { const j = __vs.state.job, t = __vs.state.transcripts[0]; const pv = document.querySelector('#seg-live .seg-live-x'); return { pct: j && j.pct, p: t && t.processedSec, n: t ? t.segments.length : 0, pv: pv ? pv.textContent : '', phase: j ? j.phase : '', ui: (document.querySelector('#proc-pct') || {}).textContent, stats: (document.querySelector('#proc-stats') || {}).textContent, sub: (document.querySelector('#lib-sub-proc') || {}).textContent }; });
    if (/^Transcribing/.test(s.phase)) {
      if (s.p < 170) { if (s.pct != null) seen.pcts.add(s.pct); if (s.p > 0) seen.procs.add(s.p); }
      if (s.pv) seen.preview = s.pv;
      if (s.n && seen.firstSeg == null) seen.firstSeg = s.p;
      seen.phase = s.phase; seen.ui = s.ui; seen.stats = s.stats; seen.sub = s.sub;
    }
    if (s.p > 215 && s.p < 330) break;
    await page.waitForTimeout(40);
  }
  check('progress moves inside the first window', seen.pcts.size >= 4, [...seen.pcts].join(','));
  check('checkpoints are saved per piece', seen.procs.size >= 3, [...seen.procs].join(','));
  check('first text appears before the first window ends', seen.firstSeg != null && seen.firstSeg < 100, seen.firstSeg);
  check('words are previewed while being written', /Burst/.test(seen.preview), seen.preview);
  check('percentage shows tenths on long recordings', /^\d+\.\d%$/.test(seen.ui || ''), seen.ui);
  check('stats show a ticking clock and the device', /\d:\d\d elapsed/.test(seen.stats || '') && /CPU/.test(seen.stats || ''), seen.stats);
  check('sidebar shows the percentage', /Transcribing… \d/.test(seen.sub || ''), seen.sub);
  check('CPU engine is multi-threaded when isolated', await page.evaluate(() => self.crossOriginIsolated && __vs.engine.threads === __vs.cpuThreads('whisper') && __vs.engine.threads > 1), await page.evaluate(() => __vs.engine.threads));
  // stop in the middle of a window, then resume: the rest of that window only
  await page.click('text=Stop transcription');
  check('stopped with partial transcript', await waitStatus(page, 'ready', 15000));
  const part = await page.evaluate(() => { const t = __vs.state.transcripts[0]; return { n: t.segments.length, p: t.processedSec }; });
  check('stopped mid-window', part.p > 175 && part.p < 340 && part.n >= 3, JSON.stringify(part));
  await page.evaluate(() => __useMockLib(''));
  await page.click('.resume-box .btn-primary');
  check('resume finishes', (await waitJob(page, 120000)) === 'ready');
  const done = await page.evaluate(() => {
    const t = __vs.state.transcripts[0];
    const starts = t.segments.map(s => s.start);
    return { n: t.segments.length, sorted: starts.every((v, i) => i === 0 || v > starts[i - 1] + 1), ok: starts.every((v, i) => Math.abs(v - (30 + 60 * i)) < 0.1), ends: t.segments.every(s => s.end > s.start && s.end - s.start < 1), text: t.segments[0].text + ' / ' + t.segments[39].text, p: t.processedSec, dur: t.durationSec, spk: t.speakerCount, diar0: __calls.diarize[0], live: !!document.querySelector('#seg-live') };
  });
  check('all 40 bursts, none duplicated or lost across the resume', done.n === 40 && done.sorted && done.ok, JSON.stringify(done));
  check('cue times and text come through', done.ends && /^Burst number \d+ \/ Burst number \d+$/.test(done.text), done.text);
  check('speakers re-analysed from the start on resume', done.diar0 === 0 && done.spk === 1, done.diar0);
  check('preview row removed when finished', !done.live);
  // Whisper leaves a sentence unwritten when it does not finish inside a pass: the next pass must start there
  const dg = await page.evaluate(async () => {
    __useMockLib('dangle=6'); __vs.state.settings.speakers = false;
    const e = __vs.engine; e.reset();
    await e.ensureLoaded('onnx-community/whisper-tiny');
    const SR = 16000, x = new Float32Array(150 * SR);
    let seed = 9; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
    for (let i = 0; i < x.length; i++) x[i] = 0.001 * rnd();
    const at = [5, 24, 26.5, 40, 51, 54.5, 77, 80, 99, 108.5, 126, 133, 146, 148.5];   // several fall in the last seconds of a 28 s pass
    for (const b of at) for (let i = Math.round(b * SR); i < Math.round((b + 0.5) * SR); i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / SR);
    const dones = [];
    const cues = await e.transcribe(x, 1000, 'en', 'transcribe', (p) => { if (p.stage === 'piece') dones.push(+(p.done - 1000).toFixed(2)); });
    return { starts: cues.map(c => +(c.start - 1000).toFixed(1)), at, dones };
  });
  check('unfinished sentences are picked up by the next pass (nothing lost or doubled)', dg.starts.length === dg.at.length && dg.starts.every((v, i) => close(v, dg.at[i], 0.6)), JSON.stringify(dg));
  check('…which restarts where the last sentence ended', dg.dones.length >= 6 && dg.dones.every((d, i) => d > (i ? dg.dones[i - 1] : 0)) && dg.dones[dg.dones.length - 1] === 150 && dg.dones.slice(0, -1).every((d, i) => d - (i ? dg.dones[i - 1] : 0) <= 22.5), JSON.stringify(dg.dones));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 10. GPU trouble: other precisions are tried before the CPU, nothing is transcribed twice */
suites.gpu = async (browser) => {
  // a fake WebGPU adapter, and no Worker so the engine runs in the page where the mock library can be inspected
  const init = `Object.defineProperty(navigator, 'gpu', { configurable: true, value: { requestAdapter: async () => ({ features: { has: (f) => f === 'shader-f16' } }) } }); window.Worker = function () { throw new Error('no workers in this test'); };`;
  const run = async (query, file) => {
    const { ctx, page, errors } = await freshPage(browser, { init });
    await page.evaluate((q) => { __useMockLib(q); __vs.state.settings.speakers = false; }, query);
    await page.setInputFiles('#file-input', path.join(MEDIA, file));
    const status = await waitJob(page, 120000);
    const r = await page.evaluate(() => {
      const t = __vs.state.transcripts[0], starts = t.segments.map(s => s.start);
      return { n: t.segments.length, starts, loads: __mock.loads, calls: __mock.calls, device: __vs.engine.device, cpuOnly: __vs.engine.cpuOnly, gpu: __vs.state.gpu, avail: __vs.state.gpuAvailable, err: t.error, threads: __mock.threads };
    });
    await ctx.close();
    return Object.assign(r, { status, errors });
  };
  let r = await run('', 'burst_16k_s16_mono.wav');
  check('GPU is used when available', r.status === 'ready' && r.device === 'webgpu' && r.n === 7 && r.avail, JSON.stringify([r.status, r.device, r.n, r.err]));
  check('GPU starts with a full-precision decoder (never fp16)', r.loads.length === 1 && r.loads[0] === 'webgpu:fp32/fp32', r.loads.join(' '));
  r = await run('bad=fp32', 'burst_16k_s16_mono.wav');
  check('garbage from the GPU → next precision on the GPU', r.status === 'ready' && r.device === 'webgpu' && !r.cpuOnly && r.loads.join(' ') === 'webgpu:fp32/fp32 webgpu:fp32/q4', r.loads.join(' ') + ' ' + r.device);
  check('…and the window is redone correctly', r.n === 7 && r.starts.every((v, i) => close(v, BT[i], 0.1)), JSON.stringify(r.starts));
  r = await run('bad=fp32,q4', 'burst_16k_s16_mono.wav');
  check('every GPU precision bad → CPU', r.status === 'ready' && r.device === 'wasm' && r.cpuOnly && r.gpu === 'wasm' && /^webgpu:fp32\/fp32 webgpu:fp32\/q4 webgpu:fp16\/q4 wasm:/.test(r.loads.join(' ')), r.loads.join(' '));
  check('…with the full transcript', r.n === 7, r.n);
  r = await run('throwAfter=3', 'long_40min_16k.wav');
  const gpuSec = r.calls.filter(c => c.dev === 'webgpu').slice(0, 2).reduce((a, c) => a + c.len, 0), cpuSec = r.calls.filter(c => c.dev === 'wasm').reduce((a, c) => a + c.len, 0);
  check('GPU error mid-window → CPU carries on', r.status === 'ready' && r.device === 'wasm' && r.cpuOnly, JSON.stringify([r.status, r.device, r.err]));
  check('…from where the GPU stopped (nothing transcribed twice)', close(gpuSec + cpuSec, 2400, 1) && gpuSec > 30, gpuSec + ' + ' + cpuSec);
  check('…with all 40 bursts once', r.n === 40 && r.starts.every((v, i) => close(v, 30 + 60 * i, 0.1)), r.n);
  r = await run('noload=webgpu', 'burst_16k_s16_mono.wav');
  check('GPU cannot load the model → clean CPU restart', r.status === 'ready' && r.device === 'wasm' && r.cpuOnly && r.n === 7, JSON.stringify([r.status, r.device, r.loads]));
  check('…multi-threaded', r.threads[r.threads.length - 1] > 1, r.threads.join(','));
  check('no page errors', r.errors.length === 0, r.errors.join(' | '));
  // what was learnt about this GPU is remembered on the next visit (no repeated failures and downloads)
  for (const [query, want, dev] of [['bad=fp32', 'webgpu:fp32/q4', 'webgpu'], ['bad=fp32,q4', 'wasm:fp32/q8', 'wasm']]) {
    const { ctx, page } = await freshPage(browser, { init });
    await page.evaluate((q) => { __useMockLib(q); __vs.state.settings.speakers = false; }, query);
    await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
    await waitJob(page, 60000);
    await page.evaluate(() => App.go(''));
    await page.reload();
    await page.waitForFunction(() => window.__vs && document.querySelector('#dropzone'));
    await page.evaluate(PAGE_HELPERS);
    await page.evaluate((q) => { __useMockLib(q); window.__mock = undefined; }, query);
    await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
    const status = await waitJob(page, 60000);
    const v = await page.evaluate(() => ({ loads: __mock.loads, device: __vs.engine.device, n: __vs.state.transcripts[0].segments.length, skip: Object.values(__vs.state.settings.gpuSkip) }));
    check('next visit goes straight to ' + want, status === 'ready' && v.n === 7 && v.device === dev && v.loads.join(' ') === want, JSON.stringify(v));
    if (dev === 'wasm') {
      await page.evaluate(() => App.go(''));
      await page.click('text=Settings');
      await page.click('details.adv summary');
      check('settings explain the CPU fallback', /returned unusable text with this model before/.test(await page.textContent('.modal')));
      await page.click('button:has-text("Reset GPU choices")');
      check('GPU choices can be reset', await page.evaluate(() => Object.keys(__vs.state.settings.gpuSkip).length === 0 && !__vs.engine.cpuOnly));
    }
    await ctx.close();
  }
};

/* 11. Service worker: isolation (multi-core) and offline start; speed tip */
suites.offline = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  check('page is cross-origin isolated via the service worker', await page.evaluate(() => self.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function'));
  check('worker threads are planned', await page.evaluate(() => __vs.cpuThreads('whisper') > 1 && __vs.cpuThreads('speakers') >= 1));
  check('multi-core can be switched off', await page.evaluate(() => { __vs.state.settings.multiThread = false; const n = __vs.cpuThreads('whisper'); __vs.state.settings.multiThread = true; return n === 1; }));
  await page.reload();
  await page.waitForFunction(() => window.__vs && document.querySelector('#dropzone'));
  await ctx.setOffline(true);
  let ok = true;
  try { await page.reload({ timeout: 15000 }); await page.waitForFunction(() => window.__vs && document.querySelector('#dropzone'), null, { timeout: 10000 }); } catch (e) { ok = false; }
  check('app starts with no network', ok);
  check('…and is still isolated', ok && await page.evaluate(() => self.crossOriginIsolated === true));
  await ctx.setOffline(false);
  await page.reload();
  await page.waitForFunction(() => window.__vs && document.querySelector('#dropzone'));
  await page.evaluate(PAGE_HELPERS);

  // speed tip: a slow CPU job offers a faster level and continues from the checkpoint
  await page.evaluate(() => { __mockEngines({ delay: 200 }); __vs.state.settings.quality = 'small'; });
  await page.setInputFiles('#file-input', path.join(MEDIA, 'long_40min_16k.wav'));
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) { if (await page.evaluate(() => ((__vs.state.transcripts[0] || {}).processedSec || 0) > 300)) break; await page.waitForTimeout(100); }
  const tip = await page.evaluate(() => {
    const j = __vs.state.job, t = __vs.getT(j.tid);
    __vs.maybeSpeedTip(j, t); const early = !!j.tip;
    j.workMs = 30000; j.speed = 0.7; j.eta = 2 * 3600; j.tipChecked = false;
    __vs.maybeSpeedTip(j, t); __vs.updateProcUI();
    const el = document.querySelector('#proc-tip');
    return { early, text: el.textContent, shown: getComputedStyle(el).display !== 'none', btn: !!el.querySelector('button') };
  });
  check('no tip before the speed is measured', !tip.early);
  check('slow CPU job explains itself and offers a faster level', tip.shown && tip.btn && /0\.7× real time/.test(tip.text) && /Fast/.test(tip.text) && /no usable GPU/.test(tip.text), tip.text);
  await page.click('#proc-tip button');
  await page.waitForFunction(() => __vs.state.job && __vs.getT(__vs.state.job.tid).quality === 'base', null, { timeout: 15000 }).catch(() => {});
  check('switch restarts the job on the faster level', await page.evaluate(() => __vs.state.settings.quality === 'base' && !!__vs.state.job && __vs.state.job.resumeFrom > 300));
  await page.evaluate(() => __mockEngines({ delay: 0 }));
  check('switched job finishes', (await waitJob(page, 120000)) === 'ready');
  const done = await page.evaluate(() => { const t = __vs.state.transcripts[0], st = t.segments.map(s => Math.round(s.start)); return { n: st.length, ok: st.every((v, i) => v === 30 + 60 * i), q: t.quality, lib: __vs.state.transcripts.length }; });
  check('…keeping what was already transcribed, with no duplicates', done.n === 40 && done.ok && done.q === 'base' && done.lib === 1, JSON.stringify(done));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 12. Model downloads: saved while they arrive, resumed after any interruption, never repeated */
suites.downloads = async (browser) => {
  const { ctx, page, errors } = await freshPage(browser);
  const MB = 1 << 20;
  const ctl = (q) => page.evaluate(async (u) => (await fetch(u)).json(), FAULT + '/ctl?' + q);
  // the store from the engine source, with short waits; `__get` downloads through it and checks every byte
  const HELP = `
    window.__store = function () {
      if (window.__S) return window.__S;
      const fake = { postMessage(m) { (window.__msgs = window.__msgs || []).push(m); }, navigator };
      new Function('self', document.getElementById('engine-src').textContent)(fake);
      const S = fake.__internals.modelStore; S.retryMs = 20; S.stallMs = 1200;
      return (window.__S = S);
    };
    window.__get = async function (url, seedChar) {
      const r = await __store().match(url);
      if (!r) return { hit: false };
      const b = new Uint8Array(await r.arrayBuffer()), seed = (seedChar || '1').charCodeAt(0);
      let bad = -1;
      for (let i = 0; i < b.length; i++) if (b[i] !== ((i * 31 + seed * 7 + (i >> 8)) & 255)) { bad = i; break; }
      return { hit: true, len: b.length, bad, clen: r.headers.get('content-length') };
    };`;
  await page.evaluate(HELP);
  const file = (name, size) => FAULT + '/acme/model/resolve/main/onnx/' + name + '?size=' + size;
  const log = async () => (await ctl('')).log;

  // 1. a clean download is stored and never fetched again
  await ctl('reset=1');
  let u = file('clean.onnx', 20 * MB), r = await page.evaluate(([u]) => __get(u), [u]);
  check('file downloads intact', r.hit && r.len === 20 * MB && r.bad === -1 && r.clen === String(20 * MB), JSON.stringify(r));
  r = await page.evaluate(([u]) => __get(u), [u]);
  let lg = await log();
  check('second load comes from this device (no request)', r.len === 20 * MB && r.bad === -1 && lg.length === 1, lg.length + ' requests');
  check('progress is reported with the file name', await page.evaluate(() => __msgs.some(m => m.type === 'download' && m.file === 'onnx/clean.onnx' && m.loaded > 0 && m.total === 20 * 1048576)));

  // 2. connection dropped twice: continues from where it stopped
  await ctl('reset=1&drop=2&after=' + 7 * MB);
  u = file('drops.onnx', 24 * MB); r = await page.evaluate(([u]) => __get(u), [u]);
  lg = await log();
  const sent = lg.reduce((a, e) => a + e.sent, 0);
  check('dropped connections are resumed', r.hit && r.len === 24 * MB && r.bad === -1, JSON.stringify(r));
  check('…with Range requests from the saved position', lg.length === 3 && lg[0].range === '' && lg[1].start >= 4 * MB && lg[2].start >= lg[1].start + 4 * MB, JSON.stringify(lg));
  // (bytes that were on the wire when the connection broke are fetched again, nothing more)
  check('…so nothing that arrived is downloaded twice', sent >= 24 * MB && sent < 30 * MB, sent);
  check('…and the user is told', await page.evaluate(() => __msgs.some(m => /retrying/.test(m.note || '')) && __msgs.some(m => /continued from/.test(m.note || ''))));

  // 3. stalled connection: given up on and resumed
  await ctl('reset=1&stall=1&after=' + 3 * MB);
  u = file('stall.onnx', 10 * MB); r = await page.evaluate(([u]) => __get(u), [u]);
  lg = await log();
  check('a stalled connection is abandoned and resumed', r.hit && r.len === 10 * MB && r.bad === -1 && lg.length === 2 && lg[1].start >= 1 * MB, JSON.stringify([r, lg]));

  // 4. page closed mid-download: the next visit continues
  await ctl('reset=1&rate=25');
  u = file('closed.onnx', 40 * MB);
  await page.evaluate(([u]) => { __get(u); }, [u]);
  await until(() => page.evaluate(async (u) => { const c = await caches.open('voicescript-models-v1'); const m = await c.match(u + '&vs-meta'); return !!m && (await m.json()).have >= 16 * 1048576; }, u), 30000);
  await page.reload();
  await page.waitForFunction(() => window.__vs && document.querySelector('#dropzone'));
  await page.evaluate(PAGE_HELPERS);
  await page.evaluate(HELP);
  await ctl('rate=0');
  await page.click('text=Settings');
  await page.waitForSelector('#saved-models', { state: 'attached' });
  const smText = await page.textContent('#saved-models');
  check('a part-finished download is kept when the page closes, and shown in settings', /MB of AI model files are saved/.test(smText) && /1 partly downloaded/.test(smText), smText);
  await page.click('.x-btn');
  r = await page.evaluate(([u]) => __get(u), [u]);
  lg = await log();
  check('…and the next visit continues it', r.hit && r.len === 40 * MB && r.bad === -1 && lg.length === 2 && lg[1].start >= 16 * MB, JSON.stringify([r, lg.map(e => [e.start, e.sent])]));

  // 5. server ignores Range → starts again and still ends up right
  await ctl('reset=1&drop=1&after=' + 9 * MB + '&noRange=1');
  u = file('norange.onnx', 18 * MB); r = await page.evaluate(([u]) => __get(u), [u]);
  check('a server without Range support still works (restart)', r.hit && r.len === 18 * MB && r.bad === -1, JSON.stringify(r));

  // 6. the file changed on the server between the two halves → the stale half is discarded
  await ctl('reset=1&drop=1&after=' + 9 * MB);
  u = file('changed.onnx', 18 * MB);
  await page.evaluate(() => { __store().retryMs = 400; });
  const pending = page.evaluate(([u]) => __get(u, '2'), [u]);
  await until(async () => { const l = await log(); return l.length >= 1 && l[0].sent >= 9 * MB; }, 20000, 15);
  await ctl('etag=v2');
  r = await pending;
  await page.evaluate(() => { __store().retryMs = 20; });
  check('a file that changed mid-download is fetched afresh, not stitched together', r.hit && r.len === 18 * MB && r.bad === -1, JSON.stringify(r));

  // 7. missing file, storage hand-over, copies saved by earlier versions
  r = await page.evaluate((u) => __get(u), FAULT + '/acme/model/resolve/main/missing.json');
  check('a file that is not on the server is left to the library', r.hit === false);
  r = await page.evaluate(async (u) => {
    const S = __store(), data = new Uint8Array(3 * 1048576).map((_, i) => (i * 31 + 49 * 7 + (i >> 8)) & 255);
    await S.put(u, new Response(data));
    return __get(u);
  }, FAULT + '/acme/model/resolve/main/handed.onnx');
  check('a file handed over by the library is stored', r.hit && r.len === 3 * MB && r.bad === -1, JSON.stringify(r));
  r = await page.evaluate(async (u) => {
    await (await caches.open('transformers-cache')).put(u, new Response(new Uint8Array(1000).map((_, i) => (i * 31 + 49 * 7 + (i >> 8)) & 255)));
    return __get(u);
  }, FAULT + '/acme/model/resolve/main/legacy.onnx');
  check('a model saved by an earlier version is reused, not downloaded again', r.hit && r.len === 1000 && r.bad === -1 && (await log()).every(e => !/legacy/.test(e.path)), JSON.stringify(r));

  // 8. through the real worker: honest labels, and no download on the second job
  await ctl('reset=1&drop=1&after=' + 6 * MB + '&rate=10');
  u = file('job.onnx', 16 * MB);
  await page.evaluate((u) => { __useMockLib('file=' + encodeURIComponent(u)); __vs.state.settings.speakers = false; }, u);
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  const seen = { phase: '', live: '' };
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    const j = await page.evaluate(() => __vs.state.job && { phase: __vs.state.job.phase, live: __vs.state.job.live });
    if (!j) { if (Date.now() - t0 > 1500) break; } else { if (/^Downloading/.test(j.phase)) seen.phase = j.phase; if (/retrying|continued/.test(j.live)) seen.live = j.live; }
    await page.waitForTimeout(30);
  }
  const first = await page.evaluate(() => { const t = __vs.state.transcripts[0]; return { s: t.status, n: t.segments.length, e: t.error }; });
  check('job finishes after an interrupted model download', first.s === 'ready' && first.n === 7, JSON.stringify(first));
  check('the download is shown as a download, with the interruption', /^Downloading AI model/.test(seen.phase) && /retrying|continued from/.test(seen.live), JSON.stringify(seen));
  await page.evaluate(() => { App.go(''); __vs.engine.reset(); });
  const before = (await log()).length;
  await page.evaluate(() => { window.__phases = []; setInterval(() => { if (__vs.state.job) __phases.push(__vs.state.job.phase); }, 5); });
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  check('second job finishes', (await waitJob(page, 60000)) === 'ready');
  check('…without any download', (await log()).length === before, (await log()).length - before);
  check('…and is not labelled as one', await page.evaluate(() => __phases.length > 0 && !__phases.some(p => /^Downloading/.test(p))), await page.evaluate(() => [...new Set(__phases)].join(' | ')));
  // delete from settings
  await page.click('text=Settings');
  await page.waitForSelector('#saved-models', { state: 'attached' });
  await page.click('details.adv summary');
  await page.click('text=Delete saved models');
  await page.click('#cf-yes');
  await until(() => page.evaluate(async () => !(await caches.keys()).includes('voicescript-models-v1')), 5000);
  check('saved models can be deleted', await page.evaluate(async () => !(await caches.keys()).includes('voicescript-models-v1')));

  // 9. a saved copy is checked against the SHA-256 Hugging Face publishes: a damaged
  //    one (the cause of a model that fails to start on every run) is downloaded again
  const HFU = 'https://huggingface.co/acme/sums/resolve/main/onnx/w.onnx', API = 'https://huggingface.co/api/models/acme/sums/revision/main?blobs=true';
  const SZ = 3 * MB, hf = { file: 0, api: 0, bad: 0, apiDown: false };
  const pattern = () => { const b = Buffer.alloc(SZ); for (let i = 0; i < SZ; i++) b[i] = (i * 31 + 49 * 7 + (i >> 8)) & 255; return b; };
  const good = pattern(), sha = require('crypto').createHash('sha256').update(good).digest('hex');
  await page.route(API, (route) => { hf.api++; return hf.apiDown ? route.abort('internetdisconnected') : route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ siblings: [{ rfilename: 'onnx/w.onnx', lfs: { sha256: sha, size: SZ } }, { rfilename: 'config.json' }] }) }); });
  await page.route(HFU, (route) => { hf.file++; const b = hf.bad > 0 ? (hf.bad--, Buffer.alloc(SZ, 7)) : good; return route.fulfill({ status: 200, headers: { 'Content-Length': String(SZ), 'Access-Control-Allow-Origin': '*', 'ETag': '"xet-hash-not-a-sha"' }, body: b }); });
  const damage = (u) => page.evaluate(async (u) => {
    const c = await caches.open('voicescript-models-v1');
    await c.put(u + '?vs-part=0', new Response(new Uint8Array(3 * 1048576).fill(9)));     // same size, wrong bytes
    const m = await (await c.match(u + '?vs-meta')).json(); m.ok = false;
    await c.put(u + '?vs-meta', new Response(JSON.stringify(m)));
  }, u);
  r = await page.evaluate((u) => __get(u), HFU);
  let meta = await page.evaluate(async (u) => (await (await caches.open('voicescript-models-v1')).match(u + '?vs-meta')).json(), HFU);
  check('a downloaded model file is checked against the published SHA-256', r.hit && r.bad === -1 && meta.ok === true && meta.sha === sha && hf.file === 1, JSON.stringify({ r, meta, hf }));
  r = await page.evaluate((u) => __get(u), HFU);
  check('…a checked copy is not checked or fetched again', r.hit && r.bad === -1 && hf.file === 1 && hf.api === 1, JSON.stringify(hf));
  await damage(HFU);
  page.evaluate(() => { window.__msgs = []; });
  r = await page.evaluate((u) => __get(u), HFU);
  const warned = await page.evaluate(() => (window.__msgs || []).some(m => m.warn === 'damaged'));
  check('a damaged saved copy is detected and downloaded again', r.hit && r.bad === -1 && hf.file === 2 && warned, JSON.stringify({ r, hf, warned }));
  await page.evaluate(async (u) => { const S = __store(), c = await caches.open('voicescript-models-v1'); await S.drop(c, u, await S.meta(c, u)); }, HFU);
  hf.bad = 2;
  const twice = await page.evaluate(async (u) => { try { await __store().match(u); return 'no error'; } catch (e) { return e.message; } }, HFU);
  check('a file that arrives damaged twice is reported, not stored', /arrived damaged twice/.test(twice) && hf.file === 4 &&
    (await page.evaluate(async (u) => !(await (await caches.open('voicescript-models-v1')).match(u + '?vs-meta')), HFU)), twice + ' ' + JSON.stringify(hf));
  // offline: nothing to check against → the saved copy is used, and the lookup is not retried on every file
  r = await page.evaluate((u) => __get(u), HFU);
  await damage(HFU);
  hf.apiDown = true; const apiBefore = hf.api;
  await page.evaluate(() => { const S = __store(); S.shas.clear(); S.shaFail.clear(); });
  const tOff = Date.now();
  r = await page.evaluate((u) => __get(u), HFU);
  await page.evaluate((u) => __get(u), HFU);
  check('offline, a saved copy is used without waiting for the checksum lookup', r.hit && hf.api - apiBefore === 1 && Date.now() - tOff < 5000, JSON.stringify({ hf, ms: Date.now() - tOff }));
  await page.unroute(API); await page.unroute(HFU);

  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

/* 13. Storage: a full browser allowance must not stop, strand or silently repeat anything */
suites.storage = async (browser) => {
  const init = `Object.defineProperty(navigator, 'gpu', { configurable: true, value: { requestAdapter: async () => ({ features: { has: (f) => f === 'shader-f16' } }) } }); window.Worker = function () { throw new Error('no workers in this test'); };`;
  const { ctx, page, errors } = await freshPage(browser, { init });
  const MB = 1 << 20;
  const ctl = (q) => page.evaluate(async (u) => (await fetch(u)).json(), FAULT + '/ctl?' + q);
  // a switchable "storage is full" for Cache Storage and IndexedDB
  await page.evaluate(() => {
    const quota = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    const cput = Cache.prototype.put;
    Cache.prototype.put = function (req, res) { const u = typeof req === 'string' ? req : req.url; return window.__cacheFull && window.__cacheFull(u) ? Promise.reject(quota()) : cput.call(this, req, res); };
    const iput = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (v, k) { if (window.__idbFull && window.__idbFull(this.name)) throw quota(); return iput.apply(this, arguments); };
    window.__store = function () {
      if (window.__S) return window.__S;
      const fake = { postMessage(m) { (window.__msgs = window.__msgs || []).push(m); }, navigator };
      new Function('self', document.getElementById('engine-src').textContent)(fake);
      const S = fake.__internals.modelStore; S.retryMs = 20; S.stallMs = 1200;
      return (window.__S = S);
    };
    window.__has = async (url) => { const c = await caches.open('voicescript-models-v1'); return !!(await c.match(url + (url.includes('?') ? '&' : '?') + 'vs-meta')); };
    window.__age = async (url, ms) => { const c = await caches.open('voicescript-models-v1'), k = url + (url.includes('?') ? '&' : '?') + 'vs-meta'; const m = await (await c.match(k)).json(); m.t = Date.now() - ms; await c.put(k, new Response(JSON.stringify(m))); };
  });
  const file = (name, size) => FAULT + '/acme/model/resolve/main/onnx/' + name + '?size=' + size;

  // 1. full while downloading → the oldest unused model makes way
  await ctl('reset=1');
  const A = file('old-model.onnx', 6 * MB), A2 = file('recent-model.onnx', 2 * MB), B = file('new-model.onnx', 20 * MB);
  let r = await page.evaluate(async ([A, A2, B]) => {
    const S = __store();
    await (await S.match(A)).arrayBuffer(); await (await S.match(A2)).arrayBuffer();
    S.session.clear();                                    // as if saved in an earlier visit
    await __age(A, 3600e3);                               // A was last used an hour ago, A2 just now
    window.__blocked = true;                              // "full" until A has been deleted
    window.__cacheFull = (u) => /new-model/.test(u) && window.__blocked;
    const cdel = Cache.prototype.delete;
    Cache.prototype.delete = function (req) { const u = typeof req === 'string' ? req : req.url; if (/old-model.*vs-meta/.test(u)) window.__blocked = false; return cdel.apply(this, arguments); };
    const res = await S.match(B), len = res ? (await res.arrayBuffer()).byteLength : 0;
    Cache.prototype.delete = cdel; window.__cacheFull = null;
    return { len, a: await __has(A), a2: await __has(A2), b: await __has(B), noSpace: S.noSpace };
  }, [A, A2, B]);
  check('storage full during a download → an unused model is deleted and the download is saved', r.len === 20 * MB && !r.a && r.b && !r.noSpace, JSON.stringify(r));
  check('…the recently used one is kept', r.a2);

  // 2. no room at all → no half-files left behind, clear message, model still usable this session
  const C = file('too-big.onnx', 12 * MB);
  r = await page.evaluate(async ([C]) => {
    const S = __store(); window.__msgs = [];
    window.__cacheFull = (u) => /too-big/.test(u);
    const res = await S.match(C);
    window.__cacheFull = null;
    const c = await caches.open('voicescript-models-v1');
    return { hit: !!res, left: (await c.keys()).filter(q => /too-big/.test(q.url)).length, warned: __msgs.some(m => m.warn === 'storage'), noSpace: S.noSpace };
  }, [C]);
  check('model that cannot be stored: nothing half-saved is left behind', !r.hit && r.left === 0, JSON.stringify(r));
  check('…and the user is told why it will download again', r.warned && r.noSpace);
  await page.evaluate(() => { __store().noSpace = false; });

  // 2b. the allowance is checked before downloading: a model that can never fit is not half-written first
  await ctl('reset=1&rate=20');
  const D = file('never-fits.onnx', 30 * MB), E = file('fits-after-clearing.onnx', 18 * MB), F = file('stale.onnx', 25 * MB);
  r = await page.evaluate(async ([D, E, F]) => {
    const S = __store(), real = navigator.storage.estimate.bind(navigator.storage);
    await (await S.match(F)).arrayBuffer(); S.session.clear(); await __age(F, 3600e3);
    const c = await caches.open('voicescript-models-v1');
    const count = async (re) => (await c.keys()).filter(q => re.test(q.url)).length;
    navigator.storage.estimate = async () => ({ quota: 1000 * 1048576, usage: 990 * 1048576 });      // 10 MB free
    S.session.add(F);                                       // nothing may be cleared: F is "in use"
    const d = await S.match(D), dParts = await count(/never-fits/);
    S.noSpace = false; S.session.delete(F);                 // now F (25 MB, unused for an hour) can make way: 35 MB free
    const e = await S.match(E), eLen = e ? (await e.arrayBuffer()).byteLength : 0;
    navigator.storage.estimate = real;
    return { d: !!d, dParts, eLen, f: await __has(F) };
  }, [D, E, F]);
  const sentD = (await ctl('rate=0')).log.filter(e => /never-fits/.test(e.path)).reduce((a, e) => a + e.sent, 0);
  check('a model that cannot fit is not downloaded into storage first', !r.d && r.dParts === 0 && sentD < 30 * MB, JSON.stringify(r) + ' sent ' + sentD);
  check('…one that fits once an unused model is cleared is saved', r.eLen === 18 * MB && !r.f, JSON.stringify(r));

  // 2c. in a job: the model cannot be kept → it still runs, and a smaller model is offered
  await ctl('reset=1&rate=15');
  await page.evaluate((u) => {
    window.__realEst = navigator.storage.estimate.bind(navigator.storage);
    navigator.storage.estimate = async () => ({ quota: 1000 * 1048576, usage: 995 * 1048576 });
    __useMockLib('file=' + encodeURIComponent(u)); __vs.state.settings.speakers = false; __vs.state.settings.quality = 'turbo';
  }, file('maximum.onnx', 16 * MB));
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  await page.waitForFunction(() => __vs.state.job && __vs.state.job.tip, null, { timeout: 15000 }).catch(() => {});
  const tip = await page.evaluate(() => { const el = document.querySelector('#proc-tip'); return el ? el.innerText : ''; });
  check('model too big for the storage allowance → said plainly, smaller model offered', /“Maximum” model does not fit/.test(tip) && /Switch to “Balanced” and continue/.test(tip), tip);
  check('…and the job still finishes this time', (await waitJob(page, 60000)) === 'ready' && (await page.evaluate(() => __vs.state.transcripts[0].segments.length)) === 7);
  await page.evaluate(() => { navigator.storage.estimate = window.__realEst; __vs.engine.reset(); __vs.engine.noSpace = false; __store().noSpace = false; App.go(''); });

  // 3. weights that returned garbage on this GPU are removed once a working precision is found
  const HF = 'https://huggingface.co/onnx-community/whisper-small/resolve/main/onnx/';
  await page.evaluate(async (HF) => {
    const S = __store();
    for (const f of ['encoder_model.onnx', 'decoder_model_merged.onnx', 'decoder_model_merged_q4.onnx']) await S.put(HF + f, new Response(new Uint8Array(2048)));
    await (await caches.open('voicescript-models-v1')).put(HF.replace('whisper-small', 'whisper-base') + 'encoder_model.onnx?vs-meta', new Response(JSON.stringify({ size: 1, have: 1, parts: 0, complete: true, t: 1 })));
    window.__mock = undefined;
    __useMockLib('bad=fp32&touch=1'); __vs.state.settings.speakers = false; __vs.state.settings.quality = 'small';
  }, HF);
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  check('job on the GPU finishes after a precision change', (await waitJob(page, 60000)) === 'ready');
  await page.waitForTimeout(300);
  r = await page.evaluate(async (HF) => ({ enc: await __has(HF + 'encoder_model.onnx'), bad: await __has(HF + 'decoder_model_merged.onnx'), good: await __has(HF + 'decoder_model_merged_q4.onnx'), loads: __mock.loads.join(' ') }), HF);
  check('the unusable weight file is deleted', r.bad === false && r.loads === 'webgpu:fp32/fp32 webgpu:fp32/q4', JSON.stringify(r));
  check('…the files of the working set are kept', r.enc && r.good, JSON.stringify(r));

  // 4. the recording does not fit → unused models make way; if still not, the job runs anyway
  await page.evaluate(() => { App.go(''); __mockEngines({}); __vs.state.settings.quality = 'small'; __vs.state.settings.speakers = true; });
  await page.evaluate(() => { let n = 0; window.__idbFull = (name) => name === 'audio' && n++ < 1; });      // fails once: room is made, then it fits
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  check('job runs when the recording only fits after making room', (await waitJob(page, 60000)) === 'ready');
  r = await page.evaluate(async (HF) => { const t = __vs.state.transcripts[0]; return { n: t.segments.length, other: await __has(HF.replace('whisper-small', 'whisper-base') + 'encoder_model.onnx'), mine: await __has(HF + 'encoder_model.onnx'), mem: !!__vs.state.memAudio, audio: !!(await new Promise(res => { const q = indexedDB.open('voicescript'); q.onsuccess = () => { try { const g = q.result.transaction('audio').objectStore('audio').get(t.id); g.onsuccess = () => res(g.result); g.onerror = () => res(null); } catch (e) { res('err'); } }; q.onerror = () => res(null); })) }; }, HF);
  check('…models of other accuracy levels were cleared, the one in use kept', r.n === 7 && !r.other && r.mine, JSON.stringify(r));
  check('…and the recording is stored', r.audio === true && !r.mem, JSON.stringify(r));

  await page.evaluate(() => { App.go(''); window.__idbFull = (name) => name === 'audio'; });               // never fits
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  await page.waitForFunction(() => __vs.state.job && __vs.state.job.warn, null, { timeout: 10000 }).catch(() => {});
  const warn4 = await page.evaluate(() => __vs.state.job ? __vs.state.job.warn : '(no job)');
  check('recording cannot be stored → job still runs, with a warning', (await waitJob(page, 60000)) === 'ready' && /recording itself could not be stored/.test(warn4), warn4);
  await page.waitForTimeout(400);
  r = await page.evaluate(() => { const t = __vs.state.transcripts[0], p = document.querySelector('#player'); return { n: t.segments.length, mem: !!__vs.state.memAudio, player: p ? p.src.slice(0, 5) : '' }; });
  check('…transcript complete, audio playable from memory', r.n === 7 && r.mem && r.player === 'blob:', JSON.stringify(r));

  // 5. nothing can be saved at all → still no dead job: it runs from memory and says so
  await page.evaluate(() => { App.go(''); window.__idbFull = (name) => name === 'audio' || name === 'transcripts'; });
  await page.setInputFiles('#file-input', path.join(MEDIA, 'burst_16k_s16_mono.wav'));
  await page.waitForFunction(() => __vs.state.job && __vs.state.job.warn, null, { timeout: 10000 }).catch(() => {});
  const warn5 = await page.evaluate(() => __vs.state.job ? __vs.state.job.warn : '(no job)');
  check('storage completely full → the job starts anyway', (await waitJob(page, 60000)) === 'ready' && /only kept while this page stays open/.test(warn5), warn5);
  r = await page.evaluate(() => { const t = __vs.state.transcripts[0]; return { s: t.status, n: t.segments.length, job: !!__vs.state.job, toasts: document.body.innerText.includes('could not be saved') }; });
  check('…finishes with the transcript on screen and a prompt to export', r.s === 'ready' && r.n === 7 && !r.job && r.toasts, JSON.stringify(r));
  await page.evaluate(() => { window.__idbFull = null; });

  // 6. a transcript marked "transcribing" with nothing running is shown as stopped, with a way forward
  await page.evaluate(() => { const t = __vs.state.transcripts[0]; t.status = 'processing'; App.go(''); App.go('t/' + t.id); });
  await page.waitForSelector('.err-box', { timeout: 5000 }).catch(() => {});
  r = await page.evaluate(() => ({ panel: !!document.querySelector('#proc-panel'), err: (document.querySelector('.err-box') || {}).innerText || '', side: document.querySelector('.lib-item .lib-sub').textContent }));
  check('no empty "Transcribing…" panel without a job', !r.panel && /did not finish|stopped at/.test(r.err) && /Retry|Resume/.test(r.err), JSON.stringify(r));
  check('…sidebar no longer says Transcribing', !/Transcribing/.test(r.side), r.side);

  // 7. settings show the allowance
  await page.evaluate(() => App.go(''));
  await page.click('text=Settings');
  await page.waitForSelector('#storage-line');
  const line = await page.textContent('#storage-line');
  check('settings show how much storage the browser allows', /used of the .* this browser allows the site — .* free/.test(line), line);
  check('saved models are listed outside "Advanced"', await page.isVisible('#saved-models'));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
};

(async () => {
  // expose media over http for the long-file tests
  const link = path.join(__dirname, '..', '__media');
  try { fs.rmSync(link, { force: true }); } catch (e) {}
  fs.symlinkSync(MEDIA, link);
  const faultServer = await startFaultServer();
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  try {
    for (const name of Object.keys(suites)) {
      if (filter && !name.includes(filter)) continue;
      results.push('▶ ' + name);
      const t0 = Date.now();
      try { await suites[name](browser); } catch (e) { failed++; results.push('  ✘ suite crashed: ' + (e.stack || e)); }
      results.push('  (' + ((Date.now() - t0) / 1000).toFixed(1) + ' s)');
    }
  } finally {
    await browser.close();
    faultServer.close();
    try { fs.unlinkSync(link); } catch (e) {}
  }
  console.log(results.join('\n'));
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
