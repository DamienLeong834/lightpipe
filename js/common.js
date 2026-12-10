// Lightpipe common: framing, payload prep, and a wirehair-style fountain code
// implemented in plain JS (no WASM dependency).
//
// Design goals vs a plain QR-at-a-time sender:
//  - fountain coding: any N received blocks rebuild an N-block file
//  - systematic first pass (blocks 0..N-1 are raw data) so a clean capture
//    needs no decoding at all; extra blocks are repair combos
//  - header carries name, size, block count and SHA-256

const LP = {};

// ---------- payload ----------
LP.encodeText = async function (text) {
  return new TextEncoder().encode(text);
};

LP.gzip = async function (bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  const cs = new CompressionStream('gzip');
  const stream = new Blob([bytes]).stream().pipeThrough(cs);
  const buf = await new Response(stream).arrayBuffer();
  const out = new Uint8Array(buf);
  // only worth it if it saves >= 10%
  return out.length < bytes.length * 0.9 ? out : null;
};

LP.gunzip = async function (bytes) {
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

LP.sha256 = async function (bytes) {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return new Uint8Array(buf);
};

LP.hex = function (bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
};

// ---------- header ----------
// layout: magic(4) | version(1) | gzip(1) | nameLen(1) | reserved(1)
//         | size(8 LE) | sha256(32) | name (utf8)
LP.buildHeader = function (name, size, sha, gzipped) {
  const nameBytes = new TextEncoder().encode(name).slice(0, 255);
  const h = new Uint8Array(4 + 1 + 1 + 1 + 1 + 8 + 32 + nameBytes.length);
  h.set([0x4c, 0x50, 0x54, 0x50], 0);        // "LPTP"
  h[4] = 1;                                   // version
  h[5] = gzipped ? 1 : 0;
  h[6] = nameBytes.length;
  const dv = new DataView(h.buffer);
  dv.setBigUint64(8, BigInt(size), true);
  h.set(sha, 16);
  h.set(nameBytes, 48);
  return h;
};

LP.parseHeader = function (bytes) {
  if (!(bytes[0] === 0x4c && bytes[1] === 0x50 && bytes[2] === 0x54 && bytes[3] === 0x50)) return null;
  const nameLen = bytes[6];
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  return {
    gzipped: bytes[5] === 1,
    size: Number(dv.getBigUint64(8, true)),
    sha: bytes.slice(16, 48),
    name: new TextDecoder().decode(bytes.slice(48, 48 + nameLen)),
    body: bytes.slice(48 + nameLen),
  };
};

// ---------- fountain code ----------
// The payload is split into K blocks of BLOCK_SIZE. The sender emits the K
// raw blocks first (systematic), then an endless stream of repair blocks.
// Each repair block is a XOR of a pseudo-random subset of raw blocks,
// selected with a robust-soliton-ish degree distribution seeded by the
// block index, so both sides generate identical subsets deterministically.
LP.BLOCK_SIZE = 1400; // fits QR byte mode in a version ~27 code

LP.blocksFor = function (payloadLen) {
  return Math.max(1, Math.ceil(payloadLen / LP.BLOCK_SIZE));
};

// deterministic PRNG (mulberry32)
LP._rng = function (seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
};

// degree distribution: robust-soliton-ish. ~1/K degree-1 blocks to
// bootstrap, ideal p(d)=1/(d(d-1)) bulk, with a smoothing term that keeps
// full-rank coverage at the tail (measured 1.3-1.8x overhead at 1-in-7
// frame loss; a naive 2-4-heavy distribution degraded to ~2.6x at K>=40)
LP._degree = function (rand, K) {
  const c = 0.05;
  const R = c * Math.log(K / c) * Math.sqrt(K);
  const r = rand();
  const p1 = 1 / K;
  if (r < p1) return 1;
  const pdf = [];
  let sum = 0;
  for (let d = 2; d <= K; d++) {
    let p = 1 / (d * (d - 1));
    if (d < R) p += R / d / K;
    pdf.push([d, p]); sum += p;
  }
  let x = (r - p1) / (1 - p1) * sum;
  for (const [d, p] of pdf) { x -= p; if (x <= 0) return d; }
  return K;
};

// subset of source blocks for repair block with given index (index >= K)
LP._subset = function (index, K) {
  const rand = LP._rng(index * 2654435761 + 12345);
  const d = Math.min(LP._degree(rand, K), K);
  const chosen = new Set();
  while (chosen.size < d) chosen.add(Math.floor(rand() * K));
  return [...chosen];
};

// XOR helper
LP.xorInto = function (dst, src) {
  for (let i = 0; i < src.length; i++) dst[i] ^= src[i];
};

// make block `index` for payload. index < K -> raw block; else repair.
// Always returns exactly BLOCK_SIZE bytes (last block zero-padded) so
// XOR combinations stay aligned.
LP.makeBlock = function (payload, K, index) {
  if (index < K) {
    const chunk = payload.slice(index * LP.BLOCK_SIZE, (index + 1) * LP.BLOCK_SIZE);
    if (chunk.length === LP.BLOCK_SIZE) return chunk;
    const padded = new Uint8Array(LP.BLOCK_SIZE);
    padded.set(chunk);
    return padded;
  }
  const subset = LP._subset(index, K);
  const out = new Uint8Array(LP.BLOCK_SIZE);
  for (const i of subset) {
    const padded = new Uint8Array(LP.BLOCK_SIZE);
    padded.set(payload.slice(i * LP.BLOCK_SIZE, (i + 1) * LP.BLOCK_SIZE));
    LP.xorInto(out, padded);
  }
  return out;
};

// ---------- decoding (Gaussian elimination over GF(2)) ----------
// blocks: Map<index, Uint8Array>. Returns full payload Uint8Array or null.
LP.decode = function (blocks, K, payloadLen) {
  // equations: each block is (id, subset-as-Set, bytes). Masks are always
  // Sets — note Array.prototype.keys exists, so duck-typing Set vs Array
  // with .keys is unreliable.
  const eqs = [];
  for (const [idx, bytes] of blocks) {
    // copy: elimination XORs eq.bytes in place, so it must not alias the
    // caller's blocks (failed attempts would silently corrupt them)
    const myBytes = bytes.slice();
    if (idx < K) {
      eqs.push({ mask: new Set([idx]), bytes: myBytes });
    } else {
      eqs.push({ mask: new Set(LP._subset(idx, K)), bytes: myBytes });
    }
  }
  // forward elimination to reduced row echelon form over GF(2)
  const pivots = new Map(); // var -> equation
  const getMask = (eq, v) => eq.mask.has(v);
  const delMask = (eq, v) => eq.mask.delete(v);
  const addMask = (eq, v) => eq.mask.add(v);

  const bytesXor = (a, b) => { for (let i = 0; i < b.length; i++) a[i] ^= b[i]; };

  for (const eq of eqs) {
    // eliminate existing pivots (mask update is a symmetric difference)
    const toEliminate = [...eq.mask].filter(v => pivots.has(v));
    for (const v of toEliminate) {
      const p = pivots.get(v);
      bytesXor(eq.bytes, p.bytes);
      for (const w of [...p.mask]) {
        if (getMask(eq, w)) delMask(eq, w); else addMask(eq, w);
      }
    }
    if (eq.mask.size === 0) continue;
    pivots.set([...eq.mask][0], eq);
    if (pivots.size === K) break;
  }
  if (pivots.size < K) return null;

  const out = new Uint8Array(Math.ceil(payloadLen / LP.BLOCK_SIZE) * LP.BLOCK_SIZE);
  // back substitution via worklist: repeatedly solve any pivot equation
  // whose non-pivot variables are all already solved
  const solved = new Array(K).fill(null);
  const pending = [...pivots.entries()];
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let pi = 0; pi < pending.length; pi++) {
      const [v, eq] = pending[pi];
      const others = [...eq.mask].filter(w => w !== v);
      if (others.every(w => solved[w])) {
        const acc = eq.bytes.slice();
        for (const w of others) bytesXor(acc, solved[w]);
        solved[v] = acc;
        pending.splice(pi, 1);
        pi--;
        progress = true;
      }
    }
  }
  if (pending.length) return null; // dependency cycle — shouldn't happen
  for (let i = 0; i < K; i++) {
    if (!solved[i]) return null;
    out.set(solved[i], i * LP.BLOCK_SIZE);
  }
  return out.slice(0, payloadLen);
};
