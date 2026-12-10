// Lightpipe receiver: camera frames -> per-channel greyscale images ->
// ZXing decode (parallel workers) -> fountain decode -> verified file.
//
// Color separation: each frame, measure the camera's rendering of the
// reference colors (dark pixel, green pixel, magenta/blue pixel), then for
// each pixel solve a small least-squares system to get per-channel intensity.

const Receiver = (() => {

  // ---------- decode workers ----------
  // worker.js source inline so the app stays a flat static site
  const workerSrc = `
    // zxing-wasm returns rawBytes WITHOUT padding; the UMD @zxing/library
    // build corrupts binary payloads, so this is the only safe decoder
    let moduleReady = null;
    function ensureModule() {
      if (!moduleReady) {
        // serve the .wasm from our own vendor dir instead of the CDN default
        ZXingWASM.setZXingModuleOverrides({
          locateFile: (path, prefix) => path.endsWith('.wasm') ? '../vendor/zxing-wasm/dist/reader/' + path : prefix + path,
        });
        moduleReady = ZXingWASM.prepareZXingModule();
      }
      return moduleReady;
    }
    onmessage = async (e) => {
      const { imageData } = e.data;
      try {
        await ensureModule();
        const results = await ZXingWASM.readBarcodesFromImageData(imageData, {
          formats: ['QRCode'],
        });
        postMessage({ ok: results.length > 0, rawBytes: results[0] ? Array.from(results[0].bytes) : [] });
      } catch (err) {
        postMessage({ ok: false });
      }
    };  `;

  function makeWorker() {
    const blob = new Blob([workerSrc], { type: 'application/javascript' });
    return new Worker(URL.createObjectURL(blob));
  }

  // ---------- separation ----------
  // MULTIPLY compositing model: pixel = channelColor_A^a * channelColor_B^b
  // (white background, each QR's dark modules multiply its channel out).
  // Least squares in log space: log(obs) = a*log(A) + b*log(B), with
  // black as the zero-baseline. Solving in linear RGB also works for our
  // pure channel colors; we use linear-space least squares with clipping.
  function separate(imageData, refs, nChannels) {
    const { data, width, height } = imageData;
    const outs = Array.from({ length: nChannels }, () =>
      new ImageData(width, height));
    const m = refs.channels.map(c => [c[0] - refs.black[0], c[1] - refs.black[1], c[2] - refs.black[2]]);
    for (let p = 0; p < data.length; p += 4) {
      const o = [data[p] - refs.black[0], data[p + 1] - refs.black[1], data[p + 2] - refs.black[2]];
      const n = nChannels;
      const G = [], rhs = [];
      for (let i = 0; i < n; i++) {
        rhs[i] = m[i][0] * o[0] + m[i][1] * o[1] + m[i][2] * o[2];
        G[i] = [];
        for (let j = 0; j < n; j++)
          G[i][j] = m[i][0] * m[j][0] + m[i][1] * m[j][1] + m[i][2] * m[j][2];
      }
      // solve G w = rhs (n <= 3, direct elimination)
      const A = G.map((row, i) => [...row, rhs[i]]);
      for (let i = 0; i < n; i++) {
        let piv = i;
        for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
        if (Math.abs(A[piv][i]) < 1e-6) { A[i][n] = NaN; break; }
        [A[i], A[piv]] = [A[piv], A[i]];
        for (let r = i + 1; r < n; r++) {
          const f = A[r][i] / A[i][i];
          for (let c = i; c <= n; c++) A[r][c] -= f * A[i][c];
        }
      }
      const w = new Array(n).fill(0);
      let ok = true;
      for (let i = n - 1; i >= 0; i--) {
        if (Number.isNaN(A[i][n])) { ok = false; break; }
        let s = A[i][n];
        for (let j = i + 1; j < n; j++) s -= A[i][j] * w[j];
        w[i] = s / A[i][i];
      }
      for (let c = 0; c < n; c++) {
        const v = ok ? Math.max(0, Math.min(255, Math.round(255 * w[c]))) : 0;
        const q = c * 4 + p;
        outs[c].data[q] = v; outs[c].data[q + 1] = v; outs[c].data[q + 2] = v;
        outs[c].data[q + 3] = 255;
      }
    }
    return outs;
  }

  // ---------- reference sampling ----------
  // sender layout: single QR centered with white quiet zone; references are
  // sampled from dedicated marker strips drawn around the QR (see send.html)
  function sampleRefs(imageData, regions) {
    const { data, width } = imageData;
    function avg(x, y, w, h) {
      let r = 0, g = 0, b = 0, cnt = 0;
      for (let yy = y; yy < y + h; yy++) {
        for (let xx = x; xx < x + w; xx++) {
          const p = (yy * width + xx) * 4;
          r += data[p]; g += data[p + 1]; b += data[p + 2]; cnt++;
        }
      }
      return [r / cnt, g / cnt, b / cnt];
    }
    return {
      black: avg(...regions.black),
      channels: regions.channels.map(r => avg(...r)),
    };
  }

  // ---------- main receive loop ----------
  async function run(opts) {
    const { video, mode, onBlock, onProgress, shouldStop, log } = opts;
    const nChannels = mode === 'rgb' ? 3 : 2;

    // capture canvas
    const cap = document.createElement('canvas');
    const capCtx = cap.getContext('2d', { willReadFrequently: true });

    const blocks = new Map();
    currentBlocks = blocks;
    const workers = Array.from({ length: nChannels }, makeWorker);
    let frames = 0;

    let payloadLen = null;
    let K = null;

    function decodeWith(workerIdx, imageData) {
      return new Promise((resolve) => {
        const w = workers[workerIdx];
        const handler = (e) => {
          w.removeEventListener('message', handler);
          resolve(e.data);
        };
        w.addEventListener('message', handler);
        w.postMessage({ imageData }, [imageData.data.buffer]);
      });
    }

    async function processFrame(imageData, refs) {
      const planes = separate(imageData, refs, nChannels);
      const jobs = planes.map((plane, i) => (async () => {
        const res = await decodeWith(i, plane);
        if (res.ok && res.rawBytes && res.rawBytes.length > 16) {
          const bytes = new Uint8Array(res.rawBytes);
          const dv = new DataView(bytes.buffer, bytes.byteOffset);
          const idx = dv.getUint32(0, true);
          K = dv.getUint32(4, true);
          payloadLen = Number(dv.getBigUint64(8, true));
          if (!blocks.has(idx)) {
            blocks.set(idx, bytes.slice(16));
            onBlock && onBlock(idx, blocks.size, K, payloadLen);
          }
        }
      })());
      await Promise.all(jobs);
    }

    let regions = null;
    log('waiting for calibration markers…');

    await new Promise((resolve) => {
      function tick() {
        if (shouldStop()) return resolve();
        if (video.readyState < 2) return requestAnimationFrame(tick);
        const vw = video.videoWidth, vh = video.videoHeight;
        if (cap.width !== vw) { cap.width = vw; cap.height = vh; }
        capCtx.drawImage(video, 0, 0);
        const img = capCtx.getImageData(0, 0, vw, vh);
        frames++;

        // calibration: receiver finds marker strips by scanning for the
        // sender's fixed layout — black strip top, colored strips bottom
        // (regions are computed once the layout is detected)
        if (!regions) {
          regions = detectRegions(img, nChannels, log);
          if (regions) log('calibrated ✓');
        }
        if (regions) {
          const refs = sampleRefs(img, regions);
          processFrame(img, refs).then(() => {
            onProgress && onProgress(frames, blocks.size);
            requestAnimationFrame(tick);
          });
        } else {
          onProgress && onProgress(frames, blocks.size);
          requestAnimationFrame(tick);
        }
      }
      requestAnimationFrame(tick);
    });

    return { blocks, frames, payloadLen: () => payloadLen, K: () => K };
  }

  // Detect the sender's marker strips: a black strip and per-channel solid
  // color strips at fixed positions relative to the QR canvas edges.
  // Strategy: scan the top rows and bottom rows for uniform horizontal bands.
  function detectRegions(img, nChannels, log) {
    // simplified: assume the sender canvas fills most of the camera view;
    // markers occupy fixed strips: black at very top, channel strips below.
    // We probe rows 2-4% from top for black and 2-4% from bottom per channel.
    const { width, height, data } = img;
    function rowAvg(frac) {
      const y = Math.min(height - 1, Math.max(0, Math.floor(height * frac)));
      let r = 0, g = 0, b = 0;
      for (let x = Math.floor(width * 0.3); x < width * 0.7; x++) {
        const p = (y * width + x) * 4;
        r += data[p]; g += data[p + 1]; b += data[p + 2];
      }
      const n = width * 0.4;
      return [r / n, g / n, b / n];
    }
    const black = rowAvg(0.01);
    const isDark = black.every(v => v < 80);
    if (!isDark) return null;
    const regions = {
      black: [Math.floor(width * 0.3), Math.floor(height * 0.005), Math.floor(width * 0.4), 2],
      channels: [],
    };
    const chanFracs = nChannels === 3
      ? [0.985, 0.975, 0.965]
      : [0.985, 0.975];
    for (const f of chanFracs) {
      const y = Math.floor(height * f);
      regions.channels.push([Math.floor(width * 0.3), y, Math.floor(width * 0.4), 2]);
    }
    return regions;
  }

  // ---------- final decode ----------
  async function finalize(blocks, payloadLen, log) {
    const K = LP.blocksFor(payloadLen);
    log(`attempting decode with ${blocks.size}/${K} blocks…`);
    const payload = LP.decode(blocks, K, payloadLen);
    if (!payload) return null;
    const hdr = LP.parseHeader(payload);
    if (!hdr) { log('header corrupt'); return null; }
    const sha = await LP.sha256(hdr.body);
    if (LP.hex(sha) !== LP.hex(hdr.sha)) {
      log('SHA-256 mismatch — transfer corrupted');
      return null;
    }
    let body = hdr.body;
    if (hdr.gzipped) body = await LP.gunzip(body);
    return { name: hdr.name, bytes: body };
  }

  // live block map from the most recent run() (for UI assemble attempts)
  let currentBlocks = null;
  function currentBlocksFn() { return currentBlocks || new Map(); }

  return { run, finalize, currentBlocks: currentBlocksFn };
})();
