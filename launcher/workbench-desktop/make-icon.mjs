#!/usr/bin/env node
/**
 * 生成工作台图标（纯 Node 标准库）：深色圆角底 + 金色星 + 轨道环。
 * （原 make_icon.py 的 Node 等价实现，产物口径不变。）
 * 产物：assets/icon.png、assets/icon.ico、安卓 mipmap-* 图标。
 * 用法：node make-icon.mjs
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const S = 512;

function insideRounded(x, y, r = 112) {
  const cx = Math.min(Math.max(x, r), S - r);
  const cy = Math.min(Math.max(y, r), S - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function render() {
  const px = new Uint8Array(S * S * 4);
  const cx = S / 2, cy = S / 2;
  const inStar = (dx, dy, a = 168) =>
    Math.abs(dx) ** (2 / 3) + Math.abs(dy) ** (2 / 3) <= a ** (2 / 3);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      if (!insideRounded(x, y)) continue;
      const t = y / S;
      let r = Math.floor(13 + 10 * t);
      let g = Math.floor(17 + 12 * t);
      let b = Math.floor(28 + 26 * t);
      const dx = x - cx, dy = y - cy;
      const d = Math.hypot(dx, dy);
      const ex = dx * Math.cos(-0.42) - dy * Math.sin(-0.42);
      const ey = dx * Math.sin(-0.42) + dy * Math.cos(-0.42);
      const ring = Math.abs(Math.hypot(ex / 196, ey / 74) - 1.0);
      if (ring < 0.045) {
        const a = Math.max(0, 1 - ring / 0.045);
        r = Math.floor(r + (96 - r) * a);
        g = Math.floor(g + (165 - g) * a);
        b = Math.floor(b + (250 - b) * a);
      }
      if (Math.hypot(x - (cx + 168), y - (cy - 78)) < 17) { r = 147; g = 197; b = 253; }
      if (inStar(dx, dy)) {
        const glow = Math.max(0, 1 - d / 150);
        r = Math.floor(245 + 10 * glow);
        g = Math.floor(183 + 55 * glow);
        b = Math.floor(49 + 120 * glow);
      }
      const i = (y * S + x) * 4;
      px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255;
    }
  }
  return px;
}

function downscale(px, size) {
  const out = new Uint8Array(size * size * 4);
  const step = S / size;
  for (let oy = 0; oy < size; oy++) {
    for (let ox = 0; ox < size; ox++) {
      const x0 = Math.floor(ox * step), y0 = Math.floor(oy * step);
      const x1 = Math.max(x0 + 1, Math.floor((ox + 1) * step));
      const y1 = Math.max(y0 + 1, Math.floor((oy + 1) * step));
      const acc = [0, 0, 0, 0];
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * S + xx) * 4;
          for (let k = 0; k < 4; k++) acc[k] += px[i + k];
          n++;
        }
      }
      const o = (oy * size + ox) * 4;
      for (let k = 0; k < 4; k++) out[o + k] = Math.floor(acc[k] / n);
    }
  }
  return out;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(tag, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(tag, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(tag, "ascii"), data])), 0);
  return Buffer.concat([head, data, tail]);
}
function pngBytes(px, size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    raw[y * (1 + size * 4)] = 0;
    raw.set(px.subarray(y * size * 4, (y + 1) * size * 4), y * (1 + size * 4) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
function icoBytes(images) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = [], blobs = [];
  for (const [size, data] of images) {
    const e = Buffer.alloc(16);
    e[0] = size % 256; e[1] = size % 256;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8); e.writeUInt32LE(offset, 12);
    entries.push(e); blobs.push(data); offset += data.length;
  }
  return Buffer.concat([head, ...entries, ...blobs]);
}

const px = render();
const assets = join(HERE, "assets");
mkdirSync(assets, { recursive: true });
writeFileSync(join(assets, "icon.png"), pngBytes(px, S));
const ico = [256, 128, 64, 48, 32, 16].map((s) => [s, pngBytes(downscale(px, s), s)]);
writeFileSync(join(assets, "icon.ico"), icoBytes(ico));
const android = join(HERE, "..", "workbench-android", "res");
for (const [density, size] of [["mdpi", 48], ["hdpi", 72], ["xhdpi", 96], ["xxhdpi", 144], ["xxxhdpi", 192]]) {
  const d = join(android, `mipmap-${density}`);
  mkdirSync(d, { recursive: true });
  const png = pngBytes(downscale(px, size), size);
  writeFileSync(join(d, "ic_launcher.png"), png);
  writeFileSync(join(d, "ic_launcher_round.png"), png);
}
console.log("图标已生成：assets/icon.png、assets/icon.ico、安卓 mipmap-*");
