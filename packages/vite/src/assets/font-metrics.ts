// Métricas de uma fonte (TTF, OTF, WOFF e WOFF2) para calcular a fonte de
// fallback ajustada: com `size-adjust` e `ascent/descent/line-gap-override`,
// a troca da fallback pela fonte real não move o texto (zero CLS).

import { brotliDecompressSync, inflateSync } from "node:zlib";

export interface FontMetrics {
  unitsPerEm: number;
  ascent: number;
  descent: number;
  lineGap: number;
  /** Largura média ponderada pela frequência das letras em textos comuns. */
  xWidthAvg: number;
}

/** Métricas das fallbacks do sistema (as mesmas que o capsize e o Next usam). */
export const SYSTEM_FALLBACKS: Record<string, FontMetrics> = {
  Arial: { unitsPerEm: 2048, ascent: 1854, descent: -434, lineGap: 67, xWidthAvg: 904 },
  "Times New Roman": { unitsPerEm: 2048, ascent: 1825, descent: -443, lineGap: 87, xWidthAvg: 819 },
};

const WOFF2_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca", "prep", "CFF ", "VORG",
  "EBDT", "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea", "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC",
  "JSTF", "MATH", "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar", "bdat", "bloc", "bsln", "cvar", "fdsc",
  "feat", "fmtx", "fvar", "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop", "trak", "Zapf", "Silf", "Glat",
  "Gloc", "Feat", "Sill",
];

type Tables = Map<string, DataView>;

const tag = (view: DataView, at: number) =>
  String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));

function viewOf(bytes: Uint8Array, offset = 0, length = bytes.length - offset): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, length);
}

function sfntTables(bytes: Uint8Array): Tables {
  const view = viewOf(bytes);
  const count = view.getUint16(4);
  const tables: Tables = new Map();
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    tables.set(tag(view, at), viewOf(bytes, view.getUint32(at + 8), view.getUint32(at + 12)));
  }
  return tables;
}

function woffTables(bytes: Uint8Array): Tables {
  const view = viewOf(bytes);
  const count = view.getUint16(12);
  const tables: Tables = new Map();
  for (let i = 0; i < count; i++) {
    const at = 44 + i * 20;
    const offset = view.getUint32(at + 4);
    const compressed = view.getUint32(at + 8);
    const original = view.getUint32(at + 12);
    const data = bytes.subarray(offset, offset + compressed);
    const raw = compressed < original ? new Uint8Array(inflateSync(data)) : data;
    tables.set(tag(view, at), viewOf(raw));
  }
  return tables;
}

function woff2Tables(bytes: Uint8Array): Tables {
  const view = viewOf(bytes);
  const count = view.getUint16(12);
  const compressedSize = view.getUint32(20);
  let at = 48;
  const base128 = () => {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const byte = view.getUint8(at++);
      value = value * 128 + (byte & 0x7f);
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("UIntBase128 inválido");
  };
  const entries: { tag: string; length: number; transformed: boolean }[] = [];
  for (let i = 0; i < count; i++) {
    const flags = view.getUint8(at++);
    let name: string;
    if ((flags & 0x3f) === 63) {
      name = tag(view, at);
      at += 4;
    } else {
      name = WOFF2_TAGS[flags & 0x3f];
    }
    const version = flags >> 6;
    const origLength = base128();
    // glyf/loca: versão 0 é transformada; nas outras tabelas, versão 0 é nula.
    const transformed = name === "glyf" || name === "loca" ? version !== 3 : version !== 0;
    const length = transformed ? base128() : origLength;
    entries.push({ tag: name, length, transformed });
  }
  if (tag(view, 4) === "ttcf") throw new Error("coleção WOFF2 não suportada");
  const data = new Uint8Array(brotliDecompressSync(bytes.subarray(at, at + compressedSize)));
  const tables: Tables = new Map();
  let offset = 0;
  for (const entry of entries) {
    if (!entry.transformed) tables.set(entry.tag, viewOf(data, offset, entry.length));
    offset += entry.length;
  }
  return tables;
}

export function readTables(bytes: Uint8Array): Tables {
  const signature = String.fromCharCode(...bytes.subarray(0, 4));
  if (signature === "wOF2") return woff2Tables(bytes);
  if (signature === "wOFF") return woffTables(bytes);
  return sfntTables(bytes);
}

/** Glyph de um caractere pela `cmap` (formatos 4 e 12, Unicode). */
function glyphLookup(cmap: DataView): ((code: number) => number) | null {
  const count = cmap.getUint16(2);
  let best: { offset: number; format: number } | null = null;
  for (let i = 0; i < count; i++) {
    const platform = cmap.getUint16(4 + i * 8);
    const encoding = cmap.getUint16(6 + i * 8);
    const offset = cmap.getUint32(8 + i * 8);
    const format = cmap.getUint16(offset);
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    if (unicode && (format === 4 || format === 12) && (!best || format === 12)) best = { offset, format };
  }
  if (!best) return null;
  const at = best.offset;
  if (best.format === 12) {
    const groups = cmap.getUint32(at + 12);
    return (code) => {
      for (let g = 0; g < groups; g++) {
        const start = cmap.getUint32(at + 16 + g * 12);
        const end = cmap.getUint32(at + 20 + g * 12);
        if (code >= start && code <= end) return cmap.getUint32(at + 24 + g * 12) + (code - start);
      }
      return 0;
    };
  }
  const segX2 = cmap.getUint16(at + 6);
  const ends = at + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const ranges = deltas + segX2;
  return (code) => {
    for (let s = 0; s < segX2; s += 2) {
      if (cmap.getUint16(ends + s) < code) continue;
      const start = cmap.getUint16(starts + s);
      if (start > code) return 0;
      const delta = cmap.getInt16(deltas + s);
      const range = cmap.getUint16(ranges + s);
      if (range === 0) return (code + delta) & 0xffff;
      const glyph = cmap.getUint16(ranges + s + range + (code - start) * 2);
      return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
    }
    return 0;
  };
}

// Frequência em textos comuns (inglês, com o espaço): a mesma ideia do capsize.
const WEIGHTS: Record<string, number> = {
  " ": 0.183, a: 0.0668, b: 0.0122, c: 0.0228, d: 0.0348, e: 0.1039, f: 0.0182, g: 0.0165, h: 0.0498, i: 0.057,
  j: 0.0012, k: 0.0063, l: 0.0329, m: 0.0197, n: 0.0552, o: 0.0614, p: 0.0158, q: 0.0008, r: 0.049, s: 0.0517,
  t: 0.0741, u: 0.0226, v: 0.008, w: 0.0193, x: 0.0012, y: 0.0161, z: 0.0006,
};

function weightedWidth(tables: Tables): number | null {
  const cmap = tables.get("cmap");
  const hmtx = tables.get("hmtx");
  const hhea = tables.get("hhea");
  if (!cmap || !hmtx || !hhea) return null;
  const lookup = glyphLookup(cmap);
  if (!lookup) return null;
  const metrics = hhea.getUint16(34);
  const advance = (glyph: number) => hmtx.getUint16(Math.min(glyph, metrics - 1) * 4);
  let total = 0;
  let weight = 0;
  for (const [char, w] of Object.entries(WEIGHTS)) {
    const glyph = lookup(char.charCodeAt(0));
    if (glyph === 0) continue;
    total += advance(glyph) * w;
    weight += w;
  }
  return weight > 0.5 ? total / weight : null;
}

export function fontMetrics(bytes: Uint8Array): FontMetrics {
  const tables = readTables(bytes);
  const head = tables.get("head");
  const hhea = tables.get("hhea");
  if (!head || !hhea) throw new Error("fonte sem as tabelas head/hhea");
  const os2 = tables.get("OS/2");
  const unitsPerEm = head.getUint16(18);
  const xWidthAvg = weightedWidth(tables) ?? (os2 ? os2.getInt16(2) : unitsPerEm / 2);
  return {
    unitsPerEm,
    ascent: hhea.getInt16(4),
    descent: hhea.getInt16(6),
    lineGap: hhea.getInt16(8),
    xWidthAvg,
  };
}

/** Os overrides da fallback, como o Next calcula (em %). */
export function fallbackOverrides(font: FontMetrics, fallback: FontMetrics) {
  const sizeAdjust = font.xWidthAvg / font.unitsPerEm / (fallback.xWidthAvg / fallback.unitsPerEm);
  const pct = (value: number) => `${(value * 100).toFixed(2)}%`;
  const scale = font.unitsPerEm * sizeAdjust;
  return {
    sizeAdjust: pct(sizeAdjust),
    ascentOverride: pct(font.ascent / scale),
    descentOverride: pct(Math.abs(font.descent) / scale),
    lineGapOverride: pct(font.lineGap / scale),
  };
}
