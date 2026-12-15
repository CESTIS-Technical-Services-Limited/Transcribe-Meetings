/* A stand-in for @huggingface/transformers, loaded by the real engine worker
   in the test suite (it is given this file's URL instead of the CDN's).
   It "transcribes" the tone bursts of the generated test media, streaming
   tokens the way the real library does, so the worker's own logic — pieces,
   streaming, progress, precision fallbacks — runs for real without model
   weights.

   Behaviour is set in the URL:
     ?delay=40        ms per streamed token (slows a piece down)
     ?bad=fp32,q4     decoder precisions that return "!!!!" on WebGPU
     ?throwAfter=3    on WebGPU, the 3rd call of a pipeline throws
     ?noload=webgpu   loading on that device fails
     ?file=<url>      a "model file" to load through env.customCache, as the real
                      library does for every file of a model
     ?touch=1         ask env.customCache for the weight files of the precision
                      being loaded (they must already be in the store)
     ?dangle=6        like Whisper with a sentence that does not finish in the
                      pass: nothing from the last 6 s of a full-length piece is
                      written, and the pass ends with two timestamps in a row   */
const P = new URL(import.meta.url).searchParams;
const DELAY = +(P.get('delay') || 0);
const BAD = (P.get('bad') || '').split(',').filter(Boolean);
const THROW_AFTER = +(P.get('throwAfter') || 0);
const NOLOAD = P.get('noload') || '';
const DANGLE = +(P.get('dangle') || 0);
const SR = 16000, TS0 = 50364;
const G = globalThis;
G.__mock = G.__mock || { loads: [], calls: [], threads: [], files: [], n: 0 };

export const env = { backends: { onnx: { wasm: { numThreads: 0, wasmPaths: 'https://cdn.jsdelivr.net/npm/x/' } } }, remoteHost: 'https://huggingface.co/', remotePathTemplate: '{model}/resolve/{revision}/' };   // the library's defaults
export class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }

function bursts(x) {
  const frame = SR / 100, out = []; let inB = false;
  for (let i = 0; i + frame <= x.length; i += frame) {
    let e = 0; for (let j = i; j < i + frame; j++) e += x[j] * x[j];
    const rms = Math.sqrt(e / frame);
    if (!inB && rms > 0.08) { inB = true; out.push(i / SR); } else if (inB && rms < 0.02) inB = false;
  }
  return out;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function pipeline(task, model, opts) {
  const dev = opts.device, dtype = opts.dtype || {};
  const dec = typeof dtype === 'string' ? dtype : dtype.decoder_model_merged;
  G.__mock.loads.push(dev + ':' + (typeof dtype === 'string' ? dtype : dtype.encoder_model + '/' + dec));
  G.__mock.threads.push(env.backends.onnx.wasm.numThreads);
  if (NOLOAD === dev) throw new Error('mock: no ' + dev + ' build of this model');
  if (P.get('touch') && env.customCache && typeof dtype !== 'string') {
    const SUF = { fp32: '', fp16: '_fp16', q8: '_quantized', q4: '_q4' };
    const base = env.remoteHost + env.remotePathTemplate.replace('{model}', model).replace('{revision}', 'main');
    for (const f of ['onnx/encoder_model' + SUF[dtype.encoder_model] + '.onnx', 'onnx/decoder_model_merged' + SUF[dec] + '.onnx']) {
      const r = await env.customCache.match(base + f);
      if (r) await r.arrayBuffer();
    }
  }
  if (P.get('file')) {
    // like the library's getModelFile(): ask the cache, read what it returns, report progress
    const url = P.get('file'), hit = env.useCustomCache && env.customCache ? await env.customCache.match(url) : undefined;
    const res = hit || await fetch(url);
    const bytes = (await res.arrayBuffer()).byteLength;
    G.__mock.files.push({ url, cached: !!hit, bytes });
    if (opts.progress_callback) opts.progress_callback({ status: 'progress', file: url.split('?')[0].split('/resolve/main/')[1], loaded: bytes, total: bytes });
  } else if (opts.progress_callback) {
    opts.progress_callback({ status: 'progress', file: 'onnx/model.onnx', loaded: 50, total: 100 });
  }
  let calls = 0;
  const pipe = async (audio, o) => {
    calls++;
    G.__mock.calls.push({ dev, dec, len: audio.length / SR, opts: Object.keys(o || {}).sort().join(',') });
    if (dev === 'webgpu' && THROW_AFTER && calls >= THROW_AFTER) throw new Error('mock: GPU device lost');
    if (dev === 'webgpu' && BAD.includes(dec)) return { text: '!!!!!!!!', chunks: [{ text: ' !!!!!!!!', timestamp: [0, 2] }] };
    const st = o && o.streamer, chunks = [];
    const stamps = !o || o.return_timestamps !== false;
    // an "unfinished sentence" starts `DANGLE` seconds before the end of a long piece
    const stop = DANGLE && stamps && audio.length / SR > 20 ? Math.round((audio.length / SR - DANGLE) * 50) / 50 : Infinity;
    if (!stamps) return { text: bursts(audio).map(() => ' Burst number ' + (++G.__mock.n)).join('') };
    if (st) st.put([[1n, 2n, 3n]]);                       // the prompt
    for (const b of bursts(audio)) {
      if (b + 0.5 >= stop) continue;
      const t0 = Math.round(b * 50) / 50, t1 = t0 + 0.5;
      const k = ++G.__mock.n, words = ['Burst', 'number', String(k)];   // unique, as the worker drops a line that repeats the previous one
      if (st) {
        st.put([[BigInt(TS0 + Math.round(t0 / 0.02))]]);
        for (let w = 0; w < words.length; w++) { if (DELAY) await sleep(DELAY); st.put([[BigInt(w < 2 ? 100 + w : 1000 + k)]]); }
        st.put([[BigInt(TS0 + Math.round(t1 / 0.02))]]);
      } else if (DELAY) await sleep(DELAY * words.length);
      chunks.push({ text: ' ' + words.join(' '), timestamp: [t0, t1] });
    }
    if (DELAY) await sleep(DELAY);
    if (st && stop !== Infinity) { const tk = BigInt(TS0 + Math.round(stop / 0.02)); st.put([[tk]]); st.put([[tk]]); st.put([[50257n]]); }
    if (st) st.end();
    return { text: chunks.map(c => c.text).join(''), chunks };
  };
  pipe.model = { generation_config: { is_multilingual: false, eos_token_id: 50257 } };
  pipe.tokenizer = { timestamp_begin: TS0, decode: (ids) => ids.map(i => i >= 1000 ? String(i - 1000) : ['Burst', 'number'][i - 100] || '?').join(' ') };
  pipe.processor = null;
  pipe.dispose = async () => {};
  return pipe;
}
