# WaveTrx Web: phone-to-phone chat over sound

This adds a browser version of WaveTrx to the repository. The protocol is still
your original Rust code: `wavetrx` is compiled to WebAssembly, and a small web
page does the speaker, the microphone and the chat UI.

## What is in this zip

This is a standalone repo: it contains its own copy of the `wavetrx` library (with the small web patches), so your `wavetrx-rs` repo stays untouched.

| Path | What it is |
|---|---|
| `wavetrx-web/` | New crate: thin wasm-bindgen layer over `wavetrx` |
| `web/` | The page: `index.html`, `style.css`, `app.js`, `tap-worklet.js` |
| `.github/workflows/pages.yml` | Builds the wasm and publishes `web/` to GitHub Pages on every push |
| `Cargo.toml` | Workspace: `wavetrx-web` added to `members` |
| `wavetrx/Cargo.toml` | `cpal` made optional behind a default `device` feature |
| `wavetrx/src/audio/mod.rs` | `player` and `recorder` only built with `device` |
| `wavetrx/src/protocol/rx/receiver.rs` | `analyze_buffer()` now returns the decoded text; new `bits_received()` and `is_locked()` |
| `wavetrx/src/utils.rs` | `bits_to_string` uses `from_utf8_lossy`, so a corrupted byte can't panic |
| `PATCHES.diff` | The exact changes to your existing files |

The desktop transmitter and receiver binaries still build and behave the same:
`device` is on by default, and they ignore the new return value.

## Put it online (GitHub Pages)

1. Unzip into the repo root, then commit and push to `main` (or `master`).
2. On GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Open the **Actions** tab and wait for "Deploy WaveTrx web to GitHub Pages"
   to finish (the first run takes a few minutes, because it installs
   `wasm-bindgen-cli`).
4. Open `https://syn-chromatic.github.io/wavetrx-web/` on both phones.

Pages are served over HTTPS, which phones require before a page may use the
microphone.

## Build it locally (optional)

```bash
rustup target add wasm32-unknown-unknown
cargo build -p wavetrx-web --release --target wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version <same version as in Cargo.lock>
wasm-bindgen --target web --no-typescript --out-dir web/pkg \
  target/wasm32-unknown-unknown/release/wavetrx_web.wasm
cd web && python3 -m http.server 8000   # then open http://localhost:8000
```

`localhost` counts as secure on a computer, so the microphone works there. On
phones, use the GitHub Pages address.

## Using it

- Tap **POWER ON** and allow the microphone.
- Pick the **same speed on both phones**. Every speed uses the 1, 3, 5, 7 and
  9 kHz tones except VOICE, which moves them to 1–3 kHz.

| Speed | Tone | Gap | Bit rate |
|---|---|---|---|
| TURBO | 1 ms | 0 ms | 500 bit/s |
| FAST (library FastProfile) | 1 ms | 0.1 ms | 454 bit/s |
| NORMAL (library DefaultProfile) | 1 ms | 2 ms | 166 bit/s |
| ROBUST | 2 ms | 2 ms | 125 bit/s |
| SLOW | 4 ms | 4 ms | 62 bit/s |
| VOICE (1, 1.5, 2, 2.5, 3 kHz) | 4 ms | 2 ms | 83 bit/s |

- The page always listens, except while it is playing your own message (plus
  0.3 s for the echo to die away).
- The five lamps light up when that tone is heard, or, while sending, when
  that tone is being played.

## Tips for two phones

- Start with NORMAL, volume high, phones 10 to 30 cm apart, speakers facing the
  other phone's microphone.
- The faster speeds have little or no gap, so room echo can spill into the next
  pulse. If FAST fails, step down.
- The page asks the browser to turn off echo cancellation, noise suppression and
  automatic gain, because those would remove or distort the tones. Some phones
  still apply some processing.
- iPhone Safari puts the microphone in voice-processing mode whenever it is
  open, even with echo cancellation off: the input is low-passed and its
  sample rate drops. Use **VOICE** with an iPhone (it is the default there):
  its tones sit at 1–3 kHz, inside the band that survives. 4 ms tones give
  250 Hz FFT bins, so 500 Hz spacing keeps the same two-bin separation as
  the original plan.
- On iPhone the page works half-duplex: it closes the microphone before
  sending, switches the audio session to playback for a full-quality
  loudspeaker, then reopens the microphone. Safari may ask for microphone
  permission again; choose Allow for the site to stop that.
- The SPECTRUM view (0–12 kHz) shows what the microphone actually hears, with
  the current tones marked. The line under it shows the microphone's reported
  sample rate and the page's audio clock.

## How the web layer works

- `web/tap-worklet.js` collects microphone samples in 1024-sample chunks.
- `WebReceiver::push` (in `wavetrx-web/src/lib.rs`) applies an input gain, then
  calls the library's `Receiver::add_samples` and `analyze_buffer`. The gain is
  needed because a phone hears another phone far more quietly than the desktop
  loopback does, and the library's 0.1 noise floor is an absolute level.
- `WebTransmitter::encode` calls `Transmitter::create`, and the page plays the
  samples with the Web Audio API.
- The audio context runs at 48 kHz on both phones, so their sample counts per
  pulse match.
