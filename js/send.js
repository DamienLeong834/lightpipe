// Lightpipe sender: file -> header+gzip -> fountain blocks -> QR frames.
// Each frame carries one QR per color channel (green+magenta or RGB).
// Blocks are 1400 bytes, ~40% denser than Huecast's 1000.

const Sender = (() => {

// ---- QR encoding (qrcode-generator, vendored) ----
// pass raw bytes through unchanged; default UTF-8 string encoding would
// silently corrupt binary fountain blocks
qrcode.stringToBytes = (b) => b;

function qrBytes(bytes) {
    const qr = qrcode(0, 'L'); // type 0 = auto version, low ECC
    qr.addData(bytes, 'Byte');
    qr.make();
    return qr;
  }

  function drawQR(canvas, qr, scale, margin, color) {
    const n = qr.getModuleCount();
    const size = (n + margin * 2) * scale;
    const ctx = canvas.getContext('2d');
    canvas.width = size; canvas.height = size;
    // channel-color background = "this channel's QR is light";
    // black modules = "dark". Additive compositing then yields:
    // light+light = white, dark+light = the lit channel's color.
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#000';
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (qr.isDark(y, x)) {
          ctx.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale);
        }
      }
    }
  }

  // ---- frame composition ----
  // two channels: A (green) and B (magenta); RGB adds C (blue)
  function compose(canvas, canvA, canvB, canvC, chA, chB, chC) {
    const ctx = canvas.getContext('2d');
    const w = canvA.width, h = canvA.height;
    canvas.width = w; canvas.height = h;
    // calibration markers: black strip at top, solid channel strips at bottom
    const strip = Math.max(4, Math.round(h * 0.012));
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, strip);
    ctx.fillStyle = chA; ctx.fillRect(0, h - strip, w, strip);
    ctx.fillStyle = chB; ctx.fillRect(0, h - strip * 2, w, strip);
    if (canvC) { ctx.fillStyle = chC; ctx.fillRect(0, h - strip * 3, w, strip); }
    // paint the QR zone white FIRST so margins/quiet zone aren't transparent;
    // then ADD the channel planes (screen light is additive: green+magenta
    // overlap = white, single-dark regions show the other channel's color)
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, strip * 3, w, h - strip * 6);
    ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(canvA, 0, 0);
    ctx.globalCompositeOperation = 'lighter';
    ctx.drawImage(canvB, 0, 0);
    if (canvC) ctx.drawImage(canvC, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
  }

  // channel colors chosen so camera channels separate cleanly:
  // gm  -> green + magenta (2 codes/frame)
  // rgb -> pure red, green, blue (3 codes/frame)
  const CH_A_GM = '#00ff00';
  const CH_B_GM = '#ff00ff';
  const CH_A_RGB = '#ff0000';
  const CH_B_RGB = '#00ff00';
  const CH_C_RGB = '#0000ff';

  async function run(opts) {
    const {
      file,            // {name, bytes}
      canvas,          // display canvas
      fps,             // frames per second
      mode,            // 'gm' | 'rgb'
      text,            // optional text instead of file
      onProgress,      // (sentFrames, totalBlocks) -> {}
      shouldStop,      // () -> bool
    } = opts;

    const log = opts.log || (() => {});

    // 1. build payload
    let bytes = text != null ? new TextEncoder().encode(text) : file.bytes;
    let gzipped = false;
    const gz = await LP.gzip(bytes);
    if (gz) { bytes = gz; gzipped = true; log(`gzip: ${bytes.length} bytes`); }
    const sha = await LP.sha256(bytes);
    const name = text != null ? 'text.txt' : file.name;
    const header = LP.buildHeader(name, bytes.length, sha, gzipped);
    const payload = new Uint8Array(header.length + bytes.length);
    payload.set(header); payload.set(bytes, header.length);

    // 2. fountain blocks
    const K = LP.blocksFor(payload.length);
    log(`payload ${payload.length} B -> ${K} blocks of ${LP.BLOCK_SIZE} B`);
    const totalFrames = K; // one wave of K codes = ceil(K/channels) frames
    const channels = mode === 'rgb' ? 3 : 2;

    // 3. render loop
    const offA = document.createElement('canvas');
    const offB = document.createElement('canvas');
    const offC = document.createElement('canvas');

    let codeIndex = 0;   // fountain block index
    let frames = 0;
    let cycles = 0;      // how many full passes over the block stream

    // emit systematic blocks first (0..K-1), then repair blocks K..
    // repair index space: we just keep counting; receiver collects by index.
    // IMPORTANT: repair indices must be stable across passes -> use
    // passCount * BIG + i scheme for repairs so receiver can dedupe.
    const REPAIR_BASE = 1 << 20;

    function nextIndices(count) {
      const out = [];
      for (let i = 0; i < count; i++) {
        const sysIdx = codeIndex - cycles * K;
        let idx;
        if (sysIdx < K) {
          idx = sysIdx;
        } else {
          idx = REPAIR_BASE + cycles * K + (sysIdx - K);
        }
        out.push(idx);
        codeIndex++;
      }
      return out;
    }

    const frameMs = 1000 / fps;
    let lastT = 0;

    return new Promise((resolve) => {
      function tick(t) {
        if (shouldStop()) return resolve({ frames, K, cycles });
        if (t - lastT < frameMs * 0.9) return requestAnimationFrame(tick);
        lastT = t;

        const idxs = nextIndices(channels);
        const codes = idxs.map(idx => {
          const block = LP.makeBlock(payload, K, idx);
          // prefix: blockIndex(4 LE) | K(4 LE) | payloadLen(8 LE) | block
          const buf = new Uint8Array(16 + block.length);
          const dv = new DataView(buf.buffer);
          dv.setUint32(0, idx, true);
          dv.setUint32(4, K, true);
          dv.setBigUint64(8, BigInt(payload.length), true);
          buf.set(block, 16);
          return { idx, buf };
        });

        const chA = mode === 'rgb' ? CH_A_RGB : CH_A_GM;
        const chB = mode === 'rgb' ? CH_B_RGB : CH_B_GM;
        drawQR(offA, qrBytes(codes[0].buf), 4, 4, chA);
        drawQR(offB, qrBytes(codes[1].buf), 4, 4, chB);
        let offCArg = null;
        if (channels === 3 && codes[2]) {
          drawQR(offC, qrBytes(codes[2].buf), 4, 4, CH_C_RGB);
          offCArg = offC;
        }
        compose(canvas, offA, offB, offCArg, chA, chB, CH_C_RGB);

        // debug probe: log center pixel + histogram every 30 frames
        if (frames % 30 === 0) {
          const px = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
          let white = 0, black = 0, other = 0;
          for (let p = 0; p < px.length; p += 4) {
            const r = px[p], g = px[p + 1], b = px[p + 2];
            if (r > 240 && g > 240 && b > 240) white++;
            else if (r < 15 && g < 15 && b < 15) black++;
            else other++;
          }
          log(`probe f${frames}: white=${white} black=${black} other=${other} canvas=${canvas.width}x${canvas.height} offA=${offA.width}x${offA.height}`);
        }

        frames++;
        onProgress && onProgress(frames, K, cycles);
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
  }

  return { run };
})();
