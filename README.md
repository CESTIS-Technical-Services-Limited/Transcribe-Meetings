# VoiceScript Studio 🎙️

**Private, production-ready AI transcription that runs entirely in your browser —
built for the ambitious jobs: day-long recordings, multi-speaker meetings, live
calls, and 99 languages.**

Upload audio/video files, capture an online meeting straight from a browser tab,
or record live with your microphone, and get accurate, timestamped, speaker-labelled
transcripts powered by OpenAI's Whisper and pyannote speaker models running **on
your own device** — no server, no account, no upload. Your recordings never leave
your computer.

## Features

- **Any length** — WAV and MP3 files are read straight from disk in chunks, so
  day-long recordings and multi-gigabyte files never have to fit in memory.
  Other formats (MP4, M4A, OGG/Opus, WebM, FLAC, AAC, MOV) are decoded once by
  the browser and kept as compact 16-bit audio.
- **Who said what** — on-device speaker identification (pyannote segmentation +
  WeSpeaker voice embeddings, clustered locally). Speakers are colour-coded,
  renamable with one click, and included in every export. Tell the app how many
  speakers to expect for the most accurate result, or let it detect the number.
- **Capture online meetings** — record a Chrome tab or your system audio (with or
  without your microphone) for Zoom, Meet, Teams and webinars.
- **Live captions while you record** — see a running preview of what is being
  said; the full-accuracy pass runs when you stop.
- **You can see it working** — words appear in the transcript as Whisper writes
  them, the progress bar and position move every few seconds (not once per
  two-minute window), and the panel shows speed, time left and whether the GPU or
  how many CPU threads are in use. A slow job says why it is slow and offers a
  one-click switch to a faster set-up that keeps what is already transcribed.
- **Resumable** — stop or lose a job hours in and pick it up where it left off.
  Progress is checkpointed after every piece (at most 28 s of audio), interrupted
  sessions are detected on reload, and the screen is kept awake while a job runs.
- **Accurate AI engine** — Whisper (Tiny → Large-v3) via
  [transformers.js](https://github.com/huggingface/transformers.js), with:
  - WebGPU acceleration (automatic) — usually many times faster than the CPU. If the
    GPU returns garbage the app tries the other weight precisions on the GPU
    before falling back to the CPU, and if it errors mid-job the CPU carries on
    from the piece where the GPU stopped;
    Settings → Advanced → *Use GPU acceleration* turns the GPU off entirely
  - multi-core CPU: when there is no usable GPU, Whisper runs on several CPU
    threads (2–3× faster than one). This needs a "cross-origin isolated" page,
    which the bundled `sw.js` service worker provides on any static host
  - two Web Workers: Whisper and speaker analysis run in parallel, the UI never freezes
  - audio conditioning: band-limited 16 kHz resampling, 80 Hz high-pass, level normalisation that
    boosts quiet or distant recordings by up to +36 dB
  - silence-aware windowing: long recordings are cut at pauses into pieces that
    fit one Whisper pass, with no overlap, so no audio is transcribed twice
  - full-precision weights where it matters (fp32 decoder on the GPU, fp32
    encoder on the CPU) — heavy 4-bit/8-bit quantisation garbles words, and the
    half-precision GPU decoder is avoided because it writes "!!!!" on many cards
  - repetition-loop collapsing plus hallucination/boilerplate filtering
  - any ONNX Whisper model from the Hugging Face Hub (English-only, distilled or
    domain fine-tuned variants) via Settings → Advanced, and a configurable model
    mirror for locked-down networks
- **99 languages** with real auto-detection (Whisper's own language ID on the
  loudest 30 s stretch, and on up to two more when it is not sure; the detected
  language is shown on the transcript), plus "translate to English" mode.
- **Transcript workspace** — timestamped segments, click a timestamp to jump the
  audio player, follow-along highlighting, playback speed, keyboard shortcuts
  (Ctrl+Enter play/pause, Ctrl+Shift+←/→ seek, Ctrl+Shift+↑ play from the line
  you are editing), in-place editing (autosaved), and full-text search.
- **Library** — every transcript (and its source audio) is stored locally in
  your browser (IndexedDB) and searchable from the sidebar. Export the whole
  library as one ZIP.
- **Exports** — TXT, Word (**real .docx**, dependency-free), PDF, SRT subtitles,
  WebVTT (with voice tags), CSV, JSON, and the original audio. Optional
  timestamps; speaker names everywhere.
- **AI assistant (optional)** — clean-up, summary, meeting minutes, action
  items, questions asked, speaker naming, translation or a custom prompt,
  powered by Claude Opus 5 with streamed output. Transcripts too long for one
  request are processed part by part and merged. Bring your own
  [Anthropic API key](https://console.anthropic.com/); it is stored only in your
  browser and used only when you run an action.
- **Models download once, for good** — model files are written to the browser's
  storage in pieces *while* they download. A dropped connection, a stalled
  transfer, a closed tab or a crashed page continues from the last saved piece
  (HTTP Range) instead of starting the 0.3–1 GB download again, and a finished
  file is never fetched twice. Settings → Advanced shows how much is saved and
  can delete it. What the app learns about your GPU (which weight precision
  works) is remembered too, so nothing is re-tried and re-downloaded each visit.
- **Looks after its storage** — a browser gives a site one allowance for
  everything (transcripts, recordings, saved models). When it runs short, models
  that are not in use make way, oldest first; weight files that turned out not
  to work on your GPU are removed; a model that cannot fit at all is not
  half-written first, and the app says so and offers a smaller one. A failed
  save never stops a job: it carries on from memory and tells you to export.
  Settings shows how much is used, how much the browser allows, and what the
  models take.
- **Damaged downloads repair themselves** — every large model file is checked
  once against the SHA-256 that Hugging Face publishes for it. A saved copy that
  a browser cut short, partly cleared or wrote damaged is downloaded again on its
  own. Before, such a copy made the model fail to start on every run. While a
  model loads, the panel says which step it is on: downloading, checking, reading
  the saved copy, or starting the model. If it stops moving for minutes, the
  panel offers to download the model again or to switch to a smaller one.
- **Works offline** — after one run (or Settings → Advanced → *Download models
  now*) the page, the AI engine and the models are all stored by the browser, so
  the app starts and transcribes with no network at all.
- **Resilient** — cancellable jobs, retry/resume from stored audio, live ETA,
  CDN fallbacks, friendly error messages, mobile layout.

## Getting started

The whole app is a single `index.html` plus a small optional service worker,
`sw.js` — there is no build step. Keep `sw.js` next to `index.html`: it is what
enables multi-core CPU transcription and offline use (see *Speed* below). Without
it the app still works, single-threaded.

### Option 1: Desktop launcher — download once, use offline (Windows, macOS, Linux)

Download the repository as a ZIP (**Code → Download ZIP** on GitHub), unzip it
anywhere, and start it:

| System  | Start with | First time |
|---------|------------|------------|
| Windows | double-click **`start-windows.bat`** | If SmartScreen warns you, choose *More info → Run anyway* |
| macOS   | double-click **`start-macos.command`** | Right-click → *Open* (it was downloaded from the internet) |
| Linux   | run **`./start-linux.sh`** in a terminal | or `bash start-linux.sh` |

A terminal window opens. **The first launch downloads what the app needs**, with
progress shown in that window, all into the unzipped folder. Nothing is installed
on the system and no administrator rights are needed.

1. **Node.js**: a private copy (about 30–50 MB) in `launcher/runtime`, checked
   against the checksums nodejs.org publishes. If Node.js 18 or newer is
   already installed, that one is used instead.
2. **The AI engine** (transformers.js + ONNX Runtime WebAssembly), checked against
   the integrity hash published on npm.
3. **The models you pick** for offline use (Fast, Balanced, Maximum or all
   three, plus the speaker models). Each large file is checked against its
   SHA-256 on Hugging Face. An interrupted download continues where it stopped
   next time.

The app then opens in your browser at **http://127.0.0.1:8765** and runs with
**no internet connection** from then on. Keep the terminal window open while
you use it. Closing it, or pressing Ctrl+C, stops the app.

Compared with the website or opening `index.html` as a file:

- **Faster on the CPU**: the launcher sends the headers that let the browser use
  several CPU cores (the panel shows *CPU × N threads*).
- **Models are plain files on disk** in `launcher/data/models`. They don't count
  against the browser's storage allowance, and the browser cannot clear them. A
  model you didn't pick at setup is downloaded once, the first time it is used
  online, and saved there too (so is the GPU version of a model, if your browser
  uses the graphics card).
- To copy a ready-to-use set-up to a computer without internet, copy the whole
  folder after the first launch. The Node.js in `launcher/runtime` only runs on
  the same kind of system it was downloaded for.

Options (add them after the script name, e.g. `start-windows.bat --setup`):
`--setup` runs the first-launch setup again (to save more models),
`--models=base,small,turbo,speakers` picks models without asking,
`--port=8766` uses another port and `--no-browser` doesn't open a browser.
Transcripts are kept by the browser for each address, so keep using the same
port. Behind a proxy, set `HTTPS_PROXY` before starting.

### Option 2: GitHub Pages

1. In this repository go to **Settings → Pages**.
2. Under *Build and deployment*, choose **Deploy from a branch**, select the
   `main` branch and the `/ (root)` folder, then save.
3. Open `https://<your-username>.github.io/Transcribe-Meetings/`.

### Option 3: Any static host / local server

```bash
# from the repository folder
python3 -m http.server 8080
# then open http://localhost:8080
```

Netlify, Vercel, Cloudflare Pages, S3 — anything that serves static files works.

### Option 4: Open the file directly

Double-clicking `index.html` works in Chrome/Edge for most features. Serving it
over HTTP(S) is more reliable (microphone, tab capture and workers behave best
in a secure context) and **faster when there is no GPU**: browsers do not run
service workers for local files, so CPU transcription stays on one core.

## Speed

How long a job takes depends almost entirely on what runs the model:

| Runs on | When | Speed, *Balanced* model |
|---|---|---|
| **GPU (WebGPU)** | Chrome / Edge 121+ with a graphics card and hardware acceleration on | fastest by far — usually many times real time, depending on the card |
| **CPU, several threads** | no usable GPU, page served over http(s) with `sw.js` | about 1.5–2× real time on a 4-core machine (measured: 1.8× with 3 threads) |
| **CPU, one thread** | opened as a local file, or `sw.js` missing | about 0.9× real time on the same machine |

The progress panel always shows which one is in use (`GPU`, `CPU × 3 threads`,
`CPU`), and Settings shows the reason. If a job is on the CPU:

- Check `chrome://gpu` shows *WebGPU: Hardware accelerated*, and that *Use
  graphics acceleration when available* is on in the browser's settings.
- Settings → Advanced → *Use GPU acceleration* must be ticked.
- Otherwise pick a smaller model: on the CPU, *Fast* is about 2.5× quicker than
  *Balanced*, and *Fastest* about 3.5×. The app offers this itself, mid-job,
  when it measures that a recording would take long.

Running offline does not change the speed — transcription never uses the
network — it only removes the start-up downloads.

## Taking on big jobs

| Job | How |
|---|---|
| A 10-hour recording | Save it as WAV or MP3 (any recorder or `ffmpeg -i in.m4a out.mp3`). Both are streamed from disk window by window, so length is limited only by patience, not memory. |
| A 3-hour Zoom/Teams `.m4a` or `.mp4` | Works as-is: the browser decodes it once (roughly 250 MB of RAM per hour of audio while decoding). Beyond ~4–5 hours convert to MP3 first. |
| A meeting with six people | Set **Speakers → Up to 6** (or leave on auto), then click any speaker label to rename it; names flow into every export and into the AI assistant. |
| An online call happening right now | Record → Source → *Microphone + tab/system audio*, pick the meeting tab and tick *Share audio*. Live captions show what is being said as it happens. |
| Maximum accuracy | Choose *Maximum (Large-v3 Turbo)*, or *Ultimate (Large-v3)* on a machine with a strong GPU. On CPU-only machines *Balanced* is the sweet spot. |
| A specialised domain or dialect | Settings → Advanced → paste any Hugging Face repo that ships ONNX Whisper weights (e.g. an English-only or fine-tuned model) and pick *Custom model* as the accuracy. |
| Offline use | Settings → Advanced → *Download models now* while online; the page, the engine and the models are stored by the browser afterwards, and the app then starts with no network. |
| A network that blocks huggingface.co | Settings → Advanced → point *Model host* at a mirror or your own server exposing the same paths. |

## How the engine works

1. The file is opened as a **streaming audio source**. WAV (including RF64 and
   8/16/24/32-bit, float) is parsed directly; MP3 is indexed frame by frame once,
   then decoded by byte range with the encoder/decoder delay compensated for
   accurate timestamps. Other formats are decoded by the browser once.
2. Audio is processed in ~2 minute windows, each cut at the quietest moment in the
   last 55 seconds so words are never chopped, then resampled to 16 kHz mono with
   a band-limited windowed-sinc filter, high-passed at 80 Hz and level-normalised.
   Only windows with no sound at all (below about −66 dBFS) are skipped, so quiet
   meeting-room recordings are still transcribed.
3. Each window goes to two workers in parallel: **Whisper** on the GPU when
   WebGPU is available (otherwise on several CPU threads), and **pyannote
   segmentation** (10 s chunks) on the CPU, which finds who is speaking when; a
   **WeSpeaker** embedding is computed for every local speaker. The Whisper
   worker cuts the window at its longest pauses into pieces of at most 28 s —
   one model pass each, no overlap — and reports every piece as soon as it is
   done, streaming the words and timestamps while they are being decoded.
   Repetition loops are collapsed after decoding.
4. After the last window, embeddings are clustered (weighted average-linkage,
   cosine distance) into global speakers — optionally capped at the number you
   chose — and each transcript line is labelled with the speaker who talked most
   during it.
5. Output is filtered for Whisper's classic failure modes (repetition loops,
   "thanks for watching" boilerplate) and streamed into the transcript view live;
   progress, speed and ETA are shown and checkpointed for resume.

The AI library itself only saves a model file after all of it has arrived, in
one piece, so the app replaces that part with its own store (`modelStore` in the
engine source): files are streamed into Cache Storage in 8 MB pieces with a
small progress record; an interrupted transfer is resumed with a `Range` request
(checked against the file's ETag, restarted cleanly if the server ignores
ranges or the file changed), and a connection that sends nothing for 45 s is
dropped and retried for as long as the job runs. "Downloading…" is only shown
while bytes really come from the network; loading a saved model says "Loading".
Before a download the store checks the browser's allowance (`navigator.storage
.estimate()`), clearing unused models if needed; private windows and nearly
full disks get a small allowance, in which case a large model is loaded from
the network into memory each time and the app explains why.

Model files download once from the Hugging Face Hub (~150 MB for Tiny, ~300 MB
Base, 0.5–1 GB Small, 1–2 GB Large-v3 Turbo, plus ~35 MB for the speaker models)
and are cached by the browser. The GPU builds are the larger ones.

## Browser support

| Browser | Transcription | GPU acceleration | Tab/system audio capture |
|---|---|---|---|
| Chrome / Edge 121+ | ✅ | ✅ WebGPU | ✅ |
| Firefox 141+ | ✅ | ✅ WebGPU (Windows; other platforms use CPU) | ❌ (microphone only) |
| Safari 17+ | ✅ | CPU (WASM) | ❌ (microphone only) |

Speaker identification always runs on the CPU, in its own worker alongside
Whisper. The "Ultimate" model needs WebGPU and several GB of free RAM.

## Privacy

- Audio, transcripts and settings are stored in your browser only (IndexedDB).
- Transcription and speaker identification are fully local. The only network
  traffic is downloading the engine/model files from CDNs (jsDelivr/unpkg +
  huggingface.co, or your configured mirror) on first use.
- The optional AI assistant sends transcript text directly from your browser
  to `api.anthropic.com`, only when you explicitly run it, using your own key.
- "Delete all data" in Settings wipes everything.

## Development

Everything lives in `index.html`: styles, markup, the app code, and the Web
Worker source for the engines (in a `<script type="text/plain" id="engine-src">`
block). Edit and refresh — no toolchain required. `sw.js` is the service worker:
it adds the `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` headers
to the page (WASM threads need them, and static hosts such as GitHub Pages cannot
send them) and keeps the page and the version-pinned CDN files for offline use.

The app exposes its internals on `window.__vs` for automated tests and console
debugging (audio sources, resampler, speaker assignment, exporters). The engine
workers can be swapped for mocks by replacing methods on `__vs.engine` and
`__vs.speakerEngine`, which is how the headless browser suite exercises the whole
pipeline (chunked decoders with sample-accurate timing checks, windowing, cancel
and resume, speaker labelling, exports, live captions, and the AI assistant's
streaming and chunking) without downloading model weights. The engine suites go
one level deeper: they run the real worker code against
`tests/mock-transformers.js`, a stand-in for the AI library, to check piece
cutting, streamed progress, per-piece resume, the GPU precision/CPU fallbacks and
the service worker (isolation, offline start). The download suite starts a small
file server that drops, stalls and changes files on purpose, and checks that
every download still ends byte-exact without fetching anything twice. The
storage suite simulates a full allowance (failing Cache Storage and IndexedDB
writes) and checks that room is made, nothing half-saved is left behind, and a
job never stops or gets stuck because of it.

### Running the tests

```bash
pip install numpy av lameenc          # encoders for the generated test media
python3 tests/gen_media.py            # writes tone-burst WAV/MP3/M4A/OGG/WebM/FLAC files to tests/media
npm install -g playwright http-server # Chromium via `npx playwright install chromium`
http-server . -p 8080 -c-1 &          # serve the repository root
node tests/e2e.js                     # optional filter: node tests/e2e.js decoders
```
