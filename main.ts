// png-squeeze entry v1 — written from scratch by the builder.
// Strategy (from the winning-playbook gate: deterministic-score bounty, beat the
// house baseline explicitly, eval-harness-first):
//  * decode the stored RGBA PNG with Node builtins only
//  * analyse the image (opaque / grey / <=256 colours / single transparent key)
//  * try colour-type forms (palette by count, palette by luminance, grey/RGB/...)
//    with per-row minimum-sum filter choice; screen forms with zlib level 9
//  * encode the winner with my own optimal-parsing DEFLATE (hash-chain LZ77 +
//    shortest-path parsing, iterated dynamic Huffman, zopfli-style), falling
//    back to zlib level 9 if it is ever smaller. Fixed work per image, no clock.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280, H = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 / Adler32 / PNG chunk writer (standard algorithms) ----------
const CRC_TABLE = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(b, s = 0, e = b.length) { let c = -1; for (let i = s; i < e; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function adler32(b) { let a = 1, c = 0; for (let i = 0; i < b.length;) { const e = Math.min(b.length, i + 5552); for (; i < e; i++) { a += b[i]; c += a; } a %= 65521; c %= 65521; } return ((c << 16) | a) >>> 0; }
function pngOf(chunks) {
  let size = 8; for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size); const v = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0); let at = 8;
  for (const [t, d] of chunks) {
    v.setUint32(at, d.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = t.charCodeAt(i);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}
function ihdrOf(w, h, ct) { const d = new Uint8Array(13); const v = new DataView(d.buffer); v.setUint32(0, w); v.setUint32(4, h); d[8] = 8; d[9] = ct; return d; }

// ---------- PNG decode to RGBA (general, bit depth 8, non-interlaced) ----------
function decodePng(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null; const idat = [];
  while (at < bytes.length) {
    const len = v.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len); at += 12 + len;
    if (type === 'IHDR') { const dv = new DataView(data.buffer, data.byteOffset, 13); header = { w: dv.getUint32(0), h: dv.getUint32(4), ct: data[9] }; }
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { w, h, ct } = header;
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = w * ch;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)]; const src = y * (stride + 1) + 1; const o = y * stride; const p = o - stride;
    if (ft === 0) { samples.set(raw.subarray(src, src + stride), o); continue; }
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? samples[o + i - ch] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= ch ? samples[p + i - ch] : 0;
      let pred = 0;
      if (ft === 1) pred = a; else if (ft === 2) pred = b;
      else if (ft === 3) pred = (a + b) >> 1;
      else if (ft === 4) { const pp = a + b - c; const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      samples[o + i] = raw[src + i] + pred;
    }
  }
  const n = w * h, rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) { const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1; for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255; } }
  else if (ct === 0) { const key = trns ? trns[1] : -1; for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; } }
  else if (ct === 4) { for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; } }
  else { const e = palette.length / 3; for (let i = 0, d = 0; i < n; i++, d += 4) { const p = samples[i] * 3; rgba[d] = palette[p]; rgba[d + 1] = palette[p + 1]; rgba[d + 2] = palette[p + 2]; rgba[d + 3] = trns && samples[i] < trns.length ? trns[samples[i]] : 255; } }
  return { rgba, w, h };
}

// ---------- image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true; const counts = new Map(); let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) { const c = u32[i]; const k = counts.get(c); if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); } else counts.set(c, k + 1); }
  }
  let colours = null;
  if (!many) colours = [...counts.entries()].map(([word, count]) => ({ word, count, r: word & 255, g: (word >>> 8) & 255, b: (word >>> 16) & 255, a: (word >>> 24) & 255 }));
  return { opaque, grey, colours };
}
// Single fully-transparent value usable as a tRNS key, or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3]; if (a === 255) continue; if (a !== 0) return null;
    const val = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = val; else if (key !== val) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const val = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (val === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => { plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b; if (c.a !== 255) transparent = i + 1; });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) { ct = opaque || key !== null ? 0 : 4; if (key !== null) trns = Uint8Array.of(0, key); }
  else { ct = opaque || key !== null ? 2 : 6; if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff); }
  forms.push({ colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- PNG row filtering ----------
// Filter one row by all five types in a single pass over its bytes.
function filterRowAll(cur, prev, bpp, outs) {
  const n = cur.length;
  const o0 = outs[0], o1 = outs[1], o2 = outs[2], o3 = outs[3], o4 = outs[4];
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev === null ? 0 : prev[i], c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    const x = cur[i];
    o0[i] = x;
    o1[i] = x - a;
    o2[i] = x - b;
    o3[i] = x - ((a + b) >> 1);
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    o4[i] = x - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
  }
}
// Per-row brute-force filter choice: each trial row compressed by zlib level 4
// with the previous 32 KiB of filtered data as dictionary; the smallest wins.
// (Same idea as the kit scale compressor's brute force; my own implementation.)
function filterBrute(samples, w, h, bpp) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map((t) => { const r = new Uint8Array(stride + 1); r[0] = t; return r; });
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    filterRowAll(cur, prev, bpp, trial.map((t) => t.subarray(1)));
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let bestType = 0, bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      const l = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (l < bestLen) { bestLen = l; bestType = t; }
    }
    raw.set(trial[bestType], at);
  }
  return raw;
}
// One fixed filter type for every row (only that filter is computed).
function filterFixed(samples, w, h, bpp, type) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    const out = raw.subarray(at + 1, at + 1 + stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev === null ? 0 : prev[i], c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const x = cur[i];
      if (type === 0) out[i] = x;
      else if (type === 1) out[i] = x - a;
      else if (type === 2) out[i] = x - b;
      else if (type === 3) out[i] = x - ((a + b) >> 1);
      else { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); out[i] = x - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
    }
  }
  return raw;
}
// Per-row minimum-signed-sum filter choice.
function filterMinsum(samples, w, h, bpp) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    filterRowAll(cur, prev, bpp, trial);
    let bestType = 0, bestSum = Infinity;
    for (let t = 0; t < 5; t++) {
      const row = trial[t]; let sum = 0;
      for (let i = 0; i < stride; i++) { const v = row[i]; sum += v < 128 ? v : 256 - v; }
      if (sum < bestSum) { bestSum = sum; bestType = t; }
    }
    const at = y * (stride + 1);
    raw[at] = bestType; raw.set(trial[bestType], at + 1);
  }
  return raw;
}
// ---------- DEFLATE: optimal-parsing encoder (my own implementation) ----------
// Length / distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCodeOf(len) { let c = 0; while (c < 28 && len >= LEN_BASE[c + 1]) c++; return c; }
function distCodeOf(d) { let c = 0; while (c < 29 && d >= DIST_BASE[c + 1]) c++; return c; }

// Huffman lengths from frequencies, limited to 15 bits (zlib-style overflow fix).
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  // Build a Huffman tree with a binary heap (smallest first, tie by depth).
  const heap = syms.map((s) => ({ f: freq[s], d: 0, s, l: null, r: null }));
  heap.sort((a, b) => a.f - b.f || a.s - b.s);
  const pq = heap.slice();
  const take = () => pq.shift();
  const put = (x) => { let i = 0; while (i < pq.length && (pq[i].f < x.f || (pq[i].f === x.f && pq[i].d <= x.d))) i++; pq.splice(i, 0, x); };
  while (pq.length > 1) { const a = take(), b = take(); put({ f: a.f + b.f, d: Math.max(a.d, b.d) + 1, s: -1, l: a, r: b }); }
  const walk = (node, d) => { if (node.s >= 0) len[node.s] = d; else { walk(node.l, d + 1); walk(node.r, d + 1); } };
  walk(pq[0], 0);
  // Limit: count lengths, fix overflow by moving counts down (zlib gen_bitlen method).
  const bl = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) { if (len[s] > maxBits) { overflow++; len[s] = maxBits; } bl[len[s]]++; }
  if (overflow > 0) {
    do {
      let bits = maxBits - 1;
      while (bl[bits] === 0) bits--;
      bl[bits]--; bl[bits + 1] += 2; bl[maxBits]--; overflow -= 2;
    } while (overflow > 0);
    // Reassign: longest lengths to the least frequent symbols.
    const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let bits = 1; bits <= maxBits; bits++) for (let j = 0; j < bl[bits]; j++) len[order[k++]] = bits;
  }
  return len;
}
function canonicalCodes(len) {
  const max = Math.max(...len, 0);
  const bl = new Int32Array(max + 1);
  for (const l of len) if (l) bl[l]++;
  const next = new Int32Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(len.length);
  for (let i = 0; i < len.length; i++) if (len[i]) codes[i] = next[len[i]]++;
  return codes;
}
function revBits(code, len) { let r = 0; for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; } return r; }

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) { this.acc |= code << this.nbits; this.nbits += len; while (this.nbits >= 8) { this.bytes.push(this.acc & 255); this.acc >>>= 8; this.nbits -= 8; } }
  writeRev(code, len) { this.write(revBits(code, len), len); }
  finish() { if (this.nbits > 0) this.bytes.push(this.acc & 255); return Uint8Array.from(this.bytes); }
}

// LZ77 match search over the whole filtered stream, once per image.
// Per position it keeps TWO candidates: the longest match and the closest
// (smallest-distance) match with length >= 3. A long match at a far distance
// is often dearer than a shorter one nearby, so the parser needs both
// (zopfli-style). Chain search is adaptive: after a long match, few
// candidates are needed; it stops early on a very long match.
function findMatches(data) {
  const len = data.length;
  const mLen = new Uint16Array(len), mDist = new Int32Array(len);
  const cLen = new Uint16Array(len), cDist = new Int32Array(len);
  const HASH = 131072, MASK = HASH - 1;
  const head = new Int32Array(HASH).fill(-1);
  const prev = new Int32Array(len).fill(-1);
  const limit = len - 3;
  let prevLen = 0;
  for (let i = 0; i <= limit; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & MASK;
    let cand = head[h];
    prev[i] = cand; head[h] = i;
    if (cand < 0) { prevLen = 0; continue; }
    const maxChain = prevLen >= 32 ? 16 : 128;
    const maxDist = Math.min(i, 32768);
    let best = 0, bestDist = 0, close = 0, closeDist = 0, checked = 0;
    while (cand >= 0 && checked < maxChain) {
      const d = i - cand;
      if (d > maxDist) break;
      checked++;
      // A candidate can only beat the current best if its byte at index
      // best matches; reject the rest with a single compare (zlib's trick).
      if (best > 0 && best < len - i && data[cand + best] !== data[i + best]) { cand = prev[cand]; continue; }
      let l = 0;
      const maxL = Math.min(258, len - i);
      while (l < maxL && data[cand + l] === data[i + l]) l++;
      if (l >= 3 && close === 0) { close = l; closeDist = d; }
      if (l > best) { best = l; bestDist = d; if (l >= 258) break; if (l >= 64 && checked >= 8) break; }
      cand = prev[cand];
    }
    prevLen = best;
    if (best >= 3) { mLen[i] = best; mDist[i] = bestDist; }
    if (close >= 3 && closeDist !== bestDist) { cLen[i] = close; cDist[i] = closeDist; }
  }
  // Refinement: positions whose shallow match is short may hide a much longer
  // match far down the chain; search those chains deeply (capped: fixed work).
  for (let i = 0; i <= limit; i++) {
    if (mLen[i] >= 16) continue;
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & MASK;
    let cand = prev[i];
    let best = mLen[i], bestDist = mDist[i], checked = 0;
    const maxDist = Math.min(i, 32768);
    while (cand >= 0 && checked < 512) {
      const d = i - cand;
      if (d > maxDist) break;
      checked++;
      if (best > 0 && best < len - i && data[cand + best] !== data[i + best]) { cand = prev[cand]; continue; }
      let l = 0;
      const maxL = Math.min(258, len - i);
      while (l < maxL && data[cand + l] === data[i + l]) l++;
      if (l > best) { best = l; bestDist = d; if (l >= 258) break; }
      cand = prev[cand];
    }
    if (best >= 3) { mLen[i] = best; mDist[i] = bestDist; }
  }
  return { mLen, mDist, cLen, cDist };
}

// Match-length ladder tried by the DP (plus the match's own full length).
const LADDER = [3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 24, 32, 48, 64, 96, 128, 192, 258];

// One optimal-parsing pass over a block; matches come from the global search
// (truncated at the block's end, so a match may reach into earlier data).
// litLen: bit lengths for lit/len symbols; lenCost[l] / distCost[d] in bits.
function parseBlock(data, off, len, M, litLen, lenCost, distCost) {
  const cost = new Float64Array(len + 1).fill(Infinity);
  const chLen = new Uint16Array(len + 1); // 0 = literal, else match length
  const chDist = new Int32Array(len + 1);
  cost[0] = 0;
  for (let i = 0; i < len; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const gi = off + i;
    const nc = c + litLen[data[gi]];
    if (nc < cost[i + 1]) { cost[i + 1] = nc; chLen[i + 1] = 0; }
    const remain = len - i;
    let ml = M.mLen[gi]; if (ml > remain) ml = remain;
    if (ml >= 3) {
      const dc = distCost[M.mDist[gi]];
      let last = 0;
      for (let k = 0; k < LADDER.length; k++) {
        const l = LADDER[k]; if (l > ml) break;
        last = l;
        const nc2 = c + lenCost[l] + dc;
        if (nc2 < cost[i + l]) { cost[i + l] = nc2; chLen[i + l] = l; chDist[i + l] = M.mDist[gi]; }
      }
      if (ml !== last) {
        const nc2 = c + lenCost[ml] + dc;
        if (nc2 < cost[i + ml]) { cost[i + ml] = nc2; chLen[i + ml] = ml; chDist[i + ml] = M.mDist[gi]; }
      }
    }
    let cl = M.cLen[gi]; if (cl > remain) cl = remain;
    if (cl >= 3 && M.cDist[gi] !== M.mDist[gi]) {
      const dc = distCost[M.cDist[gi]];
      const nc2 = c + lenCost[cl] + dc;
      if (nc2 < cost[i + cl]) { cost[i + cl] = nc2; chLen[i + cl] = cl; chDist[i + cl] = M.cDist[gi]; }
      if (cl > 8) {
        const nc3 = c + lenCost[8] + dc;
        if (nc3 < cost[i + 8]) { cost[i + 8] = nc3; chLen[i + 8] = 8; chDist[i + 8] = M.cDist[gi]; }
      }
      if (cl > 32) {
        const nc3 = c + lenCost[32] + dc;
        if (nc3 < cost[i + 32]) { cost[i + 32] = nc3; chLen[i + 32] = 32; chDist[i + 32] = M.cDist[gi]; }
      }
    }
  }
  const syms = [];
  let i = len;
  while (i > 0) {
    const l = chLen[i];
    if (l === 0) { syms.push(data[off + i - 1]); i--; }
    else { syms.push({ len: l, dist: chDist[i] }); i -= l; }
  }
  syms.reverse();
  return syms;
}

function countSyms(syms) {
  const lf = new Uint32Array(288), df = new Uint32Array(30);
  for (const s of syms) {
    if (typeof s === 'number') lf[s]++;
    else { lf[257 + lenCodeOf(s.len)]++; df[distCodeOf(s.dist)]++; }
  }
  lf[256] = 1;
  if (df.every((x) => x === 0)) df[0] = 1;
  return { lf, df };
}

// Encode one block as a dynamic-Huffman deflate block (matches from the
// image-global search M, so distances may reach into earlier blocks).
function encodeBlock(data, off, len, M, bw, isLast) {
  // Pass 1: fixed-Huffman costs (length codes 257-279 are 7 bits, 280-287 8).
  const FIX_LIT = new Uint8Array(288); for (let i = 0; i < 288; i++) FIX_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const lenCostF = new Float64Array(259), distCostF = new Float64Array(32769);
  for (let l = 3; l <= 258; l++) lenCostF[l] = (lenCodeOf(l) < 23 ? 7 : 8) + LEN_EXT[lenCodeOf(l)];
  for (let d = 1; d <= 32768; d++) distCostF[d] = 5 + DIST_EXT[distCodeOf(d)];
  let syms = parseBlock(data, off, len, M, FIX_LIT, lenCostF, distCostF);
  // Pass 2: dynamic costs from pass-1 symbols.
  let { lf, df } = countSyms(syms);
  let litLen = huffLengths(lf, 15), distLen = huffLengths(df, 15);
  const lenCost = new Float64Array(259), distCost = new Float64Array(32769);
  for (let l = 3; l <= 258; l++) { const c = lenCodeOf(l); lenCost[l] = litLen[257 + c] + LEN_EXT[c]; }
  for (let d = 1; d <= 32768; d++) { const c = distCodeOf(d); distCost[d] = distLen[c] + DIST_EXT[c]; }
  syms = parseBlock(data, off, len, M, litLen, lenCost, distCost);
  ({ lf, df } = countSyms(syms));
  litLen = huffLengths(lf, 15); distLen = huffLengths(df, 15);
  // Emit dynamic block header.
  let hlit = 286; while (hlit > 257 && lf[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && df[hdist - 1] === 0) hdist--;
  const allLen = new Uint8Array(hlit + hdist);
  allLen.set(litLen.subarray(0, hlit), 0); allLen.set(distLen.subarray(0, hdist), hlit);
  // RLE the code lengths (16/17/18).
  const clSeq = [];
  for (let i = 0; i < allLen.length;) {
    const v = allLen[i];
    if (v === 0) { let r = 0; while (i + r < allLen.length && allLen[i + r] === 0 && r < 138) r++; if (r >= 3) { if (r >= 11) { clSeq.push([18, Math.min(r, 138)]); i += Math.min(r, 138); } else { clSeq.push([17, r]); i += r; } } else { clSeq.push([0, 1]); i++; } }
    else { clSeq.push([v, 1]); let r = 1; while (i + r < allLen.length && allLen[i + r] === v && r < 6) r++; if (r >= 4) { clSeq.push([16, r - 1]); i += r; } else i++; }
  }
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const clf = new Uint32Array(19);
  for (const [sym] of clSeq) clf[sym]++;
  const clLen = huffLengths(clf, 7);
  let hclen = 19; while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(isLast ? 1 : 0, 1); bw.write(2, 2);
  bw.write(hlit - 257, 5); bw.write(hdist - 1, 5); bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
  const clCodes = canonicalCodes(clLen);
  for (const [sym, rep] of clSeq) {
    bw.writeRev(clCodes[sym], clLen[sym]);
    if (sym === 16) bw.write(rep - 3, 2);
    else if (sym === 17) bw.write(rep - 3, 3);
    else if (sym === 18) bw.write(rep - 11, 7);
  }
  const litCodes = canonicalCodes(litLen), distCodes = canonicalCodes(distLen);
  for (const s of syms) {
    if (typeof s === 'number') bw.writeRev(litCodes[s], litLen[s]);
    else {
      const lc = lenCodeOf(s.len), dc = distCodeOf(s.dist);
      bw.writeRev(litCodes[257 + lc], litLen[257 + lc]);
      if (LEN_EXT[lc]) bw.write(s.len - LEN_BASE[lc], LEN_EXT[lc]);
      bw.writeRev(distCodes[dc], distLen[dc]);
      if (DIST_EXT[dc]) bw.write(s.dist - DIST_BASE[dc], DIST_EXT[dc]);
    }
  }
  bw.writeRev(litCodes[256], litLen[256]);
}

// Full deflate stream (zlib wrapper) with my optimal parser, in 64 KiB blocks.
function myDeflate(raw) {
  const bw = new BitWriter();
  const BLOCK = 262144;
  const M = findMatches(raw);
  if (raw.length === 0) encodeBlock(raw, 0, 0, M, bw, true);
  for (let off = 0; off < raw.length; off += BLOCK) {
    const len = Math.min(BLOCK, raw.length - off);
    encodeBlock(raw, off, len, M, bw, off + len >= raw.length);
  }
  const body = bw.finish();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(raw));
  return out;
}

function zlibWrap(raw, level) {
  return deflateSync(raw, { level, chunkSize: 32768 });
}

// ---------- per-image compression ----------
function compressImage(rgba) {
  const forms = formsOf(rgba);
  let best = null;
  for (let fi = 0; fi < forms.length; fi++) {
    const form = forms[fi];
    // Filter strategies screened per form (as the scale screen does): the
    // by-count palette only unfiltered; the rest fixed 0/2/4, minsum, brute.
    const strategies = (form.colourType === 3 && fi === 0) ? ['fixed0'] : ['fixed0', 'fixed2', 'fixed4', 'minsum', 'brute'];
    for (const st of strategies) {
      let raw;
      if (st === 'fixed0') raw = filterFixed(form.samples, W, H, form.bpp, 0);
      else if (st === 'fixed2') raw = filterFixed(form.samples, W, H, form.bpp, 2);
      else if (st === 'fixed4') raw = filterFixed(form.samples, W, H, form.bpp, 4);
      else if (st === 'minsum') raw = filterMinsum(form.samples, W, H, form.bpp);
      else raw = filterBrute(form.samples, W, H, form.bpp);
      const z6 = deflateSync(raw, { level: 6 });
      const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
      const bytes = z6.length + chunks + 45; // 45 = signature + IHDR + IEND overhead
      if (best === null || bytes < best.bytes) best = { form, raw, bytes };
    }
  }
  const z9 = zlibWrap(best.raw, 9);
  const { form, raw } = best;
  let idat = myDeflate(raw);
  if (idat.length >= z9.length) idat = z9; // safety: never worse than zlib 9
  const chunks = [['IHDR', ihdrOf(W, H, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  const out = join(OUTPUT, id, 'image.png');
  writeFileSync(out, compressImage(image.rgba));
  chmodSync(out, 0o644);
}
