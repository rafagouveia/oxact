// Dimensões e placeholder borrado de uma imagem, no build e em dev.
//
// As dimensões saem do cabeçalho (JPEG, PNG, GIF, WebP, AVIF), em JS. O LQIP
// (PNG de até 8 px) precisa decodificar a imagem: quem faz é o próprio
// binário do oxact (`OXACT_BIN __image-meta`), que já tem os
// decodificadores em Rust. Sem o binário (ex.: `vite build` direto), a imagem
// sai sem placeholder e com as dimensões do cabeçalho.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ImageMeta {
  format: string | null;
  width?: number;
  height?: number;
  blurDataURL?: string;
  blurWidth?: number;
  blurHeight?: number;
}

/** Dimensões pelo cabeçalho, sem decodificar (EXIF não é aplicado aqui). */
export function headerDimensions(bytes: Uint8Array): { format: string; width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (i: number) => bytes[i];
  if (bytes.length > 24 && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
    return { format: "png", width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length > 10 && at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) {
    return { format: "gif", width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (bytes.length > 30 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") {
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === "VP8 ") return { format: "webp", width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (chunk === "VP8L") {
      const b = view.getUint32(21, true);
      return { format: "webp", width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      const w = at(24) | (at(25) << 8) | (at(26) << 16);
      const h = at(27) | (at(28) << 8) | (at(29) << 16);
      return { format: "webp", width: w + 1, height: h + 1 };
    }
    return null;
  }
  if (bytes.length > 4 && at(0) === 0xff && at(1) === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (at(i) !== 0xff) {
        i++;
        continue;
      }
      const marker = at(i + 1);
      const length = view.getUint16(i + 2);
      // SOF0..SOF15, menos DHT (C4), JPG (C8) e DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: "jpeg", height: view.getUint16(i + 5), width: view.getUint16(i + 7) };
      }
      i += 2 + length;
    }
    return null;
  }
  if (bytes.length > 12 && String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") {
    // AVIF: caixa `ispe` dentro de `meta`.
    for (let i = 8; i + 20 < bytes.length && i < 4096; i++) {
      if (at(i) === 0x69 && at(i + 1) === 0x73 && at(i + 2) === 0x70 && at(i + 3) === 0x65) {
        return { format: "avif", width: view.getUint32(i + 8), height: view.getUint32(i + 12) };
      }
    }
  }
  return null;
}

/** Metadados de `file`, com cache em disco pelo hash do conteúdo. */
export function imageMeta(file: string, cacheDir: string): ImageMeta {
  const bytes = readFileSync(file);
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 24);
  const cached = join(cacheDir, `${hash}.json`);
  if (existsSync(cached)) {
    try {
      return JSON.parse(readFileSync(cached, "utf8")) as ImageMeta;
    } catch {}
  }
  const header = headerDimensions(bytes);
  let meta: ImageMeta = header ? { ...header } : { format: null };
  const bin = process.env.OXACT_BIN;
  if (bin && header && header.format !== "avif") {
    try {
      const output = execFileSync(bin, ["__image-meta", file], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const fromRust = JSON.parse(output) as ImageMeta;
      meta = {
        format: fromRust.format ?? meta.format,
        width: fromRust.width || meta.width,
        height: fromRust.height || meta.height,
        blurDataURL: fromRust.blurDataURL ?? undefined,
        blurWidth: fromRust.blurWidth ?? undefined,
        blurHeight: fromRust.blurHeight ?? undefined,
      };
    } catch {
      // Sem LQIP; as dimensões do cabeçalho bastam.
    }
  }
  try {
    mkdirSync(cacheDir, { recursive: true });
    if (bin) writeFileSync(cached, JSON.stringify(meta));
  } catch {}
  return meta;
}
