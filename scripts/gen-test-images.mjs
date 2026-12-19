// Gera imagens de teste em PNG, sem baixar nada (Fase 12).
// Uso: node scripts/gen-test-images.mjs <arquivo.png> <largura> <altura> [suave|foto] [semente]
//
// - `suave`: gradiente com círculos (comprime bem; vai para o repositório).
// - `foto`: textura com ruído, parecida com uma foto (pesada; só para medir).
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const [out, w = "1600", h = "1000", kind = "suave", seed = "1"] = process.argv.slice(2);
if (!out) {
  console.error("uso: node scripts/gen-test-images.mjs <arquivo.png> <largura> <altura> [suave|foto] [semente]");
  process.exit(1);
}
const width = Number(w);
const height = Number(h);

let state = Number(seed) >>> 0 || 1;
const random = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 4294967296;
};

const circles = Array.from({ length: 9 }, () => ({
  x: random() * width,
  y: random() * height,
  r: (0.1 + random() * 0.25) * Math.min(width, height),
  c: [random() * 255, random() * 255, random() * 255],
}));

const raw = Buffer.alloc((width * 3 + 1) * height);
for (let y = 0; y < height; y++) {
  const row = y * (width * 3 + 1);
  raw[row] = 0;
  for (let x = 0; x < width; x++) {
    let r = 40 + (180 * x) / width;
    let g = 60 + (120 * y) / height;
    let b = 140 + 60 * Math.sin((x + y) / 400);
    for (const c of circles) {
      const d = Math.hypot(x - c.x, y - c.y);
      const t = Math.max(0, 1 - d / c.r) ** 2;
      r += (c.c[0] - r) * t * 0.6;
      g += (c.c[1] - g) * t * 0.6;
      b += (c.c[2] - b) * t * 0.6;
    }
    if (kind === "foto") {
      const n = (random() - 0.5) * 46 + Math.sin(x / 7) * Math.cos(y / 5) * 18;
      r += n;
      g += n * 0.8;
      b += n * 1.1;
    }
    const at = row + 1 + x * 3;
    raw[at] = Math.max(0, Math.min(255, r));
    raw[at + 1] = Math.max(0, Math.min(255, g));
    raw[at + 2] = Math.max(0, Math.min(255, b));
  }
}

// Filtro Paeth em cada linha: o gradiente vira diferenças pequenas e comprime.
const stride = width * 3;
const filtered = Buffer.alloc(raw.length);
const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
for (let y = 0; y < height; y++) {
  const row = y * (stride + 1);
  const prev = row - (stride + 1);
  filtered[row] = 4;
  for (let i = 0; i < stride; i++) {
    const x = raw[row + 1 + i];
    const a = i >= 3 ? raw[row + 1 + i - 3] : 0;
    const b = y > 0 ? raw[prev + 1 + i] : 0;
    const c = i >= 3 && y > 0 ? raw[prev + 1 + i - 3] : 0;
    filtered[row + 1 + i] = (x - paeth(a, b, c)) & 0xff;
  }
}

const table = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(width, 0);
ihdr.writeUInt32BE(height, 4);
ihdr[8] = 8; // bits
ihdr[9] = 2; // RGB
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(filtered, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
writeFileSync(out, png);
console.log(`${out}: ${width}×${height}, ${(png.length / 1024).toFixed(1)} KB`);
