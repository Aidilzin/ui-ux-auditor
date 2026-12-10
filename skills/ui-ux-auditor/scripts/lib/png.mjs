/**
 * Zero-dependency PNG helpers (8-bit RGB/RGBA, non-interlaced: what Chromium/Playwright writes).
 * decodePng → { width, height, bpp, px }   toRgba → Uint8Array RGBA   encodePng(RGBA image) → Buffer
 * crop / pairImage build the native-resolution before/after tiles visual-triage.mjs hands the verifier.
 */
import zlib from 'node:zlib';

export function decodePng(buf) {
  let pos = 8;
  let width = 0, height = 0, colorType = 0, bitDepth = 0, interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) return null;
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 0xff;
    }
  }
  return { width, height, bpp, px };
}

/** Decoded PNG → { width, height, data: Uint8Array RGBA }. */
export function toRgba(img) {
  if (img.bpp === 4) return { width: img.width, height: img.height, data: new Uint8Array(img.px.buffer, img.px.byteOffset, img.px.length) };
  const data = new Uint8Array(img.width * img.height * 4);
  for (let i = 0, j = 0; i < img.px.length; i += 3, j += 4) {
    data[j] = img.px[i]; data[j + 1] = img.px[i + 1]; data[j + 2] = img.px[i + 2]; data[j + 3] = 255;
  }
  return { width: img.width, height: img.height, data };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** RGBA image → PNG bytes (colour type 6, filter 0 per row). */
export function encodePng({ width, height, data }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Native-resolution crop of an RGBA image (box is clamped to the image). */
export function crop(img, { x, y, width, height }) {
  const x0 = Math.max(0, Math.min(img.width, Math.round(x))), y0 = Math.max(0, Math.min(img.height, Math.round(y)));
  const w = Math.max(0, Math.min(img.width - x0, Math.round(width))), h = Math.max(0, Math.min(img.height - y0, Math.round(height)));
  const data = new Uint8Array(w * h * 4);
  for (let r = 0; r < h; r++) data.set(img.data.subarray(((y0 + r) * img.width + x0) * 4, ((y0 + r) * img.width + x0 + w) * 4), r * w * 4);
  return { width: w, height: h, data };
}

// 5×7 bitmap glyphs for the label strip (only the letters needed).
const GLYPHS = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
};
function fill(img, x, y, w, h, [r, g, b]) {
  for (let yy = Math.max(0, y); yy < Math.min(img.height, y + h); yy++) {
    for (let xx = Math.max(0, x); xx < Math.min(img.width, x + w); xx++) {
      const i = (yy * img.width + xx) * 4;
      img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = 255;
    }
  }
}
function text(img, str, x, y, scale, color) {
  for (const ch of str) {
    const g = GLYPHS[ch];
    if (g) g.forEach((row, ry) => [...row].forEach((bit, rx) => { if (bit === '1') fill(img, x + rx * scale, y + ry * scale, scale, scale, color); }));
    x += 6 * scale;
  }
}

export const PAIR = { divider: 8, strip: 22, maxWidth: 1568 };

/**
 * Side-by-side before | divider | after with a BEFORE/AFTER label strip on top.
 * Each side is at most 640 wide (triage tiles guarantee this), so the pair is ≤ 1288 < PAIR.maxWidth.
 */
export function pairImage(before, after) {
  const w = before.width + PAIR.divider + after.width;
  const h = PAIR.strip + Math.max(before.height, after.height);
  if (w > PAIR.maxWidth) throw new Error(`pair image ${w}px exceeds ${PAIR.maxWidth}px`);
  const img = { width: w, height: h, data: new Uint8Array(w * h * 4) };
  fill(img, 0, 0, w, h, [255, 255, 255]);
  fill(img, 0, 0, w, PAIR.strip, [17, 24, 39]);
  text(img, 'BEFORE', 6, 4, 2, [248, 250, 252]);
  text(img, 'AFTER', before.width + PAIR.divider + 6, 4, 2, [248, 250, 252]);
  fill(img, before.width, 0, PAIR.divider, h, [220, 38, 38]);
  const blit = (src, ox) => { for (let r = 0; r < src.height; r++) img.data.set(src.data.subarray(r * src.width * 4, (r + 1) * src.width * 4), ((PAIR.strip + r) * w + ox) * 4); };
  blit(before, 0);
  blit(after, before.width + PAIR.divider);
  return img;
}
