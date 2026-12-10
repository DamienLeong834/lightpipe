# Lightpipe

Move files from a computer screen to a phone camera using nothing but light —
no network, no cable, no pairing, no app. Everything runs offline in the browser.

Built as a from-scratch take on the same idea as
[Huecast](https://mannnfiqq.github.io/huecast/), pushed toward **bigger files**.

## How it works

**Sender** (`send.html` / `js/send.js`)

1. File (or pasted text) is gzipped when that saves ≥ 10%, then wrapped in a
   header: magic bytes, name, size, SHA-256.
2. The payload feeds a **custom fountain code** (systematic first pass + XOR
   repair blocks with a robust-soliton-ish degree distribution, deterministic
   per block index). Any ~K received blocks rebuild the file — dropped frames
   never need retransmission (measured ~1.3–1.8× overhead at 1-in-7 frame
   loss).
3. Each 1400-byte block becomes a QR code, **two per frame** rendered in
   different colors (green + magenta; RGB mode carries three) with
   calibration marker strips at the screen edges. 1400 B/block is ~40%
   denser than Huecast's 1000 B.

**Receiver** (`receive.html` / `js/receive.js`)

1. Per-frame calibration from the marker strips, then **least-squares color
   separation** splits each pixel into per-channel intensity — recovering two
   greyscale QR images from one camera frame.
2. Codes decode with **zxing-wasm** (raw bytes, no padding corruption — the
   UMD @zxing/library build mangles binary payloads).
3. Blocks feed the fountain decoder (GF(2) Gaussian elimination + worklist
   back-substitution); the file is rebuilt and **verified against SHA-256**
   before saving.

## Bigger files, how?

vs. flashing one QR at a time:

| lever | effect |
|---|---|
| 2–3 QR codes per frame (color channels) | 2–3× raw throughput |
| 1400 B blocks (vs ~1000) | +40% per code |
| fountain coding | zero retransmission overhead on lossy capture |
| zxing-wasm in Web Workers | parallel decode per channel |

At 10 fps with 2 codes/frame the ceiling is ~28 KB/s; RGB mode ~42 KB/s.
A 5 MB payload (3745 blocks) decodes in ~3 s of CPU once captured.

## Verified

- Fountain roundtrip: 50 KB and 5 MB payloads with 10–15% simulated frame
  loss, decode in seconds (`node /tmp` test scripts, see `js/common.js`).
- Binary QR roundtrip: byte-exact through zxing-wasm including all-NUL and
  all-0xFF blocks (`test.html`).
- Full simulated transfer: 30 KB through color-multiplexed composited frames
  with 1-in-7 frames dropped — rebuilt and SHA-verified (`test.html`).

`test.html` runs all of these in the browser.

## Run

Any static server:

```
python -m http.server 8777
```

- Open `send.html` on the computer, pick a file, press Start, go fullscreen.
- Open `receive.html` on the phone (same page works offline), Start camera,
  point at the screen 20–30 cm away.
- Wait for "verified", save.

## Desktop app (fully offline)

`../lightpipe-desktop/` — Electron wrapper (`electron@33`), no network access:

- serves the app over a private `lightpipe://` protocol (workers + camera work,
  external navigation blocked, path-traversal guarded)
- camera permission auto-granted; `backgroundThrottling: false` so an
  occluded/minimized sender keeps flashing at full rate
- run dev: `npx electron .`
- portable exe: `npx electron-builder --win portable` → `dist/Lightpipe 1.0.0.exe`

Verified: page assets load offline, sender engine sustains 10+ fps, blob
workers run, and the draw→decode QR pipeline is byte-exact inside Electron.

## Android app (APK)

`../lightpipe-android/` — pure WebView app (no AndroidX, no dependencies):

- `MainActivity` enables JS + file access (Workers on `file://`), auto-requests
  camera permission, and grants WebView camera requests without prompts
- build: `./gradlew.bat assembleDebug` (set `ANDROID_HOME`; Gradle 8.10.2
  wrapper auto-downloads)
- APK: `app/build/outputs/apk/debug/app-debug.apk` (~1.8 MB)

Verified on an emulator (API 35): app renders offline, camera permission
dialog granted, receive page streams camera frames (1600+ frames processed),
receiver loop stable.

## Libraries (vendored)

- qrcode-generator 1.4.4 (MIT) — QR drawing
- zxing-wasm 3.1.8 (MIT) — decoding (its `bytes` output is exact binary)
- Everything else is plain browser APIs: camera, canvas, Web Workers,
  Web Crypto, CompressionStream.

MIT licensed.
