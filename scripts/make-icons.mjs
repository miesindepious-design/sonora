// Generates the PWA PNG icons (no dependencies) from the same waveform mark
// used by public/favicon.svg. Run: node scripts/make-icons.mjs
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public', 'icons');
fs.mkdirSync(OUT, { recursive: true });

// --- tiny PNG encoder -------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePNG(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- vector mark in 64x64 design units --------------------------------------
const WAVE = [
  [14, 32], [17, 32], [21, 21], [27, 43], [33, 15],
  [39, 37], [43, 26], [46, 32], [50, 32],
];
const STROKE = 5;

const STOPS = [
  [0.0, [0x7c, 0x3a, 0xed]],
  [0.55, [0xc0, 0x26, 0xd3]],
  [1.0, [0xf4, 0x3f, 0x5e]],
];

function gradColor(t) {
  t = Math.min(1, Math.max(0, t));
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i][0]) {
      const [t0, c0] = STOPS[i - 1];
      const [t1, c1] = STOPS[i];
      const k = (t - t0) / (t1 - t0);
      return [0, 1, 2].map((j) => c0[j] + (c1[j] - c0[j]) * k);
    }
  }
  return STOPS[STOPS.length - 1][1];
}

function distSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy || 1)));
  const dx = px - (ax + vx * t);
  const dy = py - (ay + vy * t);
  return Math.hypot(dx, dy);
}

function distRoundRect(px, py, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2 - r;
  const hy = (y1 - y0) / 2 - r;
  const dx = Math.abs(px - cx) - hx;
  const dy = Math.abs(py - cy) - hy;
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - r;
}

function distWave(px, py, scale, off) {
  // stroke centerline distance in design units; scale around (32,32)
  const sx = (px - off) / scale;
  const sy = (py - off) / scale;
  let d = Infinity;
  for (let i = 1; i < WAVE.length; i++) {
    const [ax, ay] = WAVE[i - 1];
    const [bx, by] = WAVE[i];
    d = Math.min(d, distSeg(sx, sy, ax, ay, bx, by));
  }
  return d - STROKE / 2;
}

function renderIcon(size, { maskable = false, rounded = true } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const SS = 3; // supersampling grid
  const scale = maskable ? 0.72 : 1; // keep glyph inside the 80% safe zone
  const off = (1 - scale) * 32;
  const radius = rounded && !maskable ? 16 : 0;
  const aa = 1 / size; // 1 pixel feather in design units (~64/size per pixel)
  const edge = 0.9; // feather width in design units

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bgCov = 0;
      let fgCov = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      let wsum = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const ux = ((x + (sx + 0.5) / SS) / size) * 64;
          const uy = ((y + (sy + 0.5) / SS) / size) * 64;
          let inside;
          if (radius > 0) {
            inside = Math.max(0, Math.min(1, 0.5 - distRoundRect(ux, uy, 0, 0, 64, 64, radius) / edge));
          } else {
            inside = 1;
          }
          bgCov += inside;
          const dw = distWave(ux, uy, scale, off);
          const fg = Math.max(0, Math.min(1, 0.5 - dw / edge));
          fgCov += fg * inside;
          const t = (ux + uy) / 128;
          const [cr, cg, cb] = gradColor(t);
          // blend white glyph over gradient
          const fr = cr + (255 - cr) * fg;
          const fgG = cg + (255 - cg) * fg;
          const fb = cb + (255 - cb) * fg;
          r += fr * inside;
          g += fgG * inside;
          b += fb * inside;
          wsum += inside;
        }
      }
      const n = SS * SS;
      const alpha = bgCov / n;
      const i = (y * size + x) * 4;
      if (wsum > 0) {
        buf[i] = Math.round(r / wsum);
        buf[i + 1] = Math.round(g / wsum);
        buf[i + 2] = Math.round(b / wsum);
      }
      buf[i + 3] = Math.round(alpha * 255);
    }
  }
  return encodePNG(size, size, buf);
}

const targets = [
  ['icon-192.png', 192, { rounded: true }],
  ['icon-512.png', 512, { rounded: true }],
  ['icon-maskable-512.png', 512, { maskable: true }],
  ['icon-180.png', 180, { rounded: false }],
];

for (const [name, size, opts] of targets) {
  const png = renderIcon(size, opts);
  fs.writeFileSync(path.join(OUT, name), png);
  console.log(`wrote public/icons/${name} (${size}x${size}, ${png.length} bytes)`);
}
