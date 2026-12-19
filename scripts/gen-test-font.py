"""Gera a fonte de teste do oxact (Fase 12), sem baixar nada.

Uso: python3 scripts/gen-test-font.py <saida.ttf> [<saida.woff2>]

Glifos geométricos (retângulos) para A-Z, a-z, 0-9 e pontuação básica, com
métricas conhecidas (unitsPerEm 1000, ascender 900, descender -250, lineGap
50): os testes conferem o CSS gerado contra esses números. Precisa do
fontTools (pip install fonttools brotli). A saída vai para o repositório.
"""

import sys

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

UPM = 1000
chars = [chr(c) for c in range(0x20, 0x7F)] + list("áéíóúâêôãõçÁÉÍÓÚÇ")
names = [".notdef"] + [f"uni{ord(c):04X}" for c in chars]


def box(width, height, depth=0):
    pen = TTGlyphPen(None)
    if width > 0:
        inset = 60
        pen.moveTo((inset, -depth))
        pen.lineTo((inset, height))
        pen.lineTo((width - inset, height))
        pen.lineTo((width - inset, -depth))
        pen.closePath()
    return pen.glyph()


glyphs = {".notdef": box(500, 700)}
metrics = {".notdef": (500, 0)}
for char, name in zip(chars, names[1:]):
    if char == " ":
        width = 260
        glyphs[name] = box(0, 0)
    else:
        lower = char.islower()
        width = 420 + (ord(char) * 37) % 260 if lower else 560 + (ord(char) * 53) % 240
        height = 500 if lower else 700
        depth = 180 if char in "gjpqy" else 0
        glyphs[name] = box(width, height, depth)
    metrics[name] = (width, 60 if width else 0)

fb = FontBuilder(UPM, isTTF=True)
fb.setupGlyphOrder(names)
fb.setupCharacterMap({ord(c): n for c, n in zip(chars, names[1:])})
fb.setupGlyf(glyphs)
fb.setupHorizontalMetrics(metrics)
fb.setupHorizontalHeader(ascent=900, descent=-250, lineGap=50)
fb.setupNameTable({"familyName": "RR Teste", "styleName": "Regular"})
fb.setupOS2(sTypoAscender=900, sTypoDescender=-250, sTypoLineGap=50, usWinAscent=900, usWinDescent=250)
fb.setupPost()
fb.save(sys.argv[1])
if len(sys.argv) > 2:
    fb.font.flavor = "woff2"
    fb.save(sys.argv[2])
