//! Decodificar, redimensionar e codificar uma imagem.
//!
//! Tudo aqui é CPU pura e síncrona: quem chama roda fora da thread do isolate
//! e do HTTP (pool dedicado em [`crate::service`], rayon no build).
//!
//! SVG nunca passa por aqui: [`sniff`] o reconhece e o serviço devolve os
//! bytes como estão (MAPA-RECURSOS, seção 6).

use std::fmt;
use std::io::Cursor;

use base64::Engine;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader};

use crate::config::Format;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// Não é uma imagem que sabemos decodificar.
    Unsupported,
    /// Largura × altura acima do limite (bomba de descompressão).
    TooManyPixels {
        width: u32,
        height: u32,
        max: u64,
    },
    TooLarge {
        bytes: u64,
        max: u64,
    },
    Decode(String),
    Encode(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported => f.write_str("formato de imagem não suportado"),
            Self::TooManyPixels { width, height, max } => {
                write!(f, "imagem de {width}×{height} passa de {max} pixels")
            }
            Self::TooLarge { bytes, max } => write!(f, "imagem de {bytes} bytes passa de {max}"),
            Self::Decode(e) => write!(f, "falha ao decodificar: {e}"),
            Self::Encode(e) => write!(f, "falha ao codificar: {e}"),
        }
    }
}

impl std::error::Error for Error {}

/// O que os primeiros bytes dizem do arquivo.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// JPEG, PNG, WebP ou GIF: decodificável.
    Raster(Format),
    /// Servido como está, nunca decodificado.
    Svg,
    /// AVIF de entrada (sem decodificador AV1 no binário): servido como está.
    Avif,
    Unknown,
}

pub fn sniff(bytes: &[u8]) -> Kind {
    match bytes {
        [0xFF, 0xD8, 0xFF, ..] => Kind::Raster(Format::Jpeg),
        [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, ..] => Kind::Raster(Format::Png),
        [b'G', b'I', b'F', b'8', ..] => Kind::Raster(Format::Gif),
        [
            b'R',
            b'I',
            b'F',
            b'F',
            _,
            _,
            _,
            _,
            b'W',
            b'E',
            b'B',
            b'P',
            ..,
        ] => Kind::Raster(Format::Webp),
        [
            _,
            _,
            _,
            _,
            b'f',
            b't',
            b'y',
            b'p',
            b'a',
            b'v',
            b'i',
            b'f' | b's',
            ..,
        ] => Kind::Avif,
        _ if looks_like_svg(bytes) => Kind::Svg,
        _ => Kind::Unknown,
    }
}

fn looks_like_svg(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(1024)];
    let text = String::from_utf8_lossy(head);
    let text = text.trim_start_matches('\u{feff}').trim_start();
    text.starts_with('<') && text.to_ascii_lowercase().contains("<svg")
}

fn image_format(format: Format) -> ImageFormat {
    match format {
        Format::Jpeg => ImageFormat::Jpeg,
        Format::Png => ImageFormat::Png,
        Format::Gif => ImageFormat::Gif,
        Format::Webp => ImageFormat::WebP,
        Format::Avif => ImageFormat::Avif,
    }
}

fn reader(bytes: &[u8], format: Format) -> ImageReader<Cursor<&[u8]>> {
    let mut reader = ImageReader::new(Cursor::new(bytes));
    reader.set_format(image_format(format));
    reader
}

/// Dimensões do cabeçalho, sem decodificar pixels.
pub fn dimensions(bytes: &[u8], format: Format) -> Result<(u32, u32), Error> {
    reader(bytes, format)
        .into_dimensions()
        .map_err(|e| Error::Decode(e.to_string()))
}

/// GIF, WebP ou PNG (APNG) com mais de um quadro. Animações são servidas
/// como estão: redimensionar quadro a quadro não vale o custo nem o risco.
pub fn is_animated(bytes: &[u8], format: Format) -> bool {
    match format {
        Format::Gif => gif_frames(bytes) > 1,
        // VP8X com o bit de animação.
        Format::Webp => {
            bytes.get(12..16) == Some(b"VP8X") && bytes.get(20).is_some_and(|f| f & 0x02 != 0)
        }
        Format::Png => png_has_chunk(bytes, b"acTL"),
        _ => false,
    }
}

fn png_has_chunk(bytes: &[u8], wanted: &[u8; 4]) -> bool {
    let mut at = 8;
    while let Some(header) = bytes.get(at..at + 8) {
        let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let kind = &header[4..8];
        if kind == wanted {
            return true;
        }
        if kind == b"IDAT" || kind == b"IEND" {
            return false;
        }
        at = at.saturating_add(12).saturating_add(len);
    }
    false
}

/// Quantos quadros o GIF tem (para no segundo).
fn gif_frames(bytes: &[u8]) -> usize {
    let skip_table = |flags: u8| {
        if flags & 0x80 != 0 {
            3 * (1usize << ((flags & 0x07) + 1))
        } else {
            0
        }
    };
    let Some(&flags) = bytes.get(10) else {
        return 0;
    };
    let mut at = 13 + skip_table(flags);
    let skip_blocks = |mut at: usize| {
        while let Some(&size) = bytes.get(at) {
            at += 1;
            if size == 0 {
                return Some(at);
            }
            at += size as usize;
        }
        None
    };
    let mut frames = 0;
    while let Some(&block) = bytes.get(at) {
        match block {
            0x21 => match skip_blocks(at + 2) {
                Some(next) => at = next,
                None => break,
            },
            0x2C => {
                frames += 1;
                if frames > 1 {
                    break;
                }
                let Some(&local) = bytes.get(at + 9) else {
                    break;
                };
                match skip_blocks(at + 10 + skip_table(local) + 1) {
                    Some(next) => at = next,
                    None => break,
                }
            }
            _ => break,
        }
    }
    frames
}

/// Limites aplicados antes e durante a decodificação.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_pixels: u64,
    pub max_input_bytes: u64,
}

/// Pixels decodificados, já na orientação do EXIF.
pub struct Pixels {
    pub width: u32,
    pub height: u32,
    /// RGBA quando `alpha`, senão RGB.
    pub data: Vec<u8>,
    pub alpha: bool,
}

pub fn decode(bytes: &[u8], format: Format, limits: Limits) -> Result<Pixels, Error> {
    if bytes.len() as u64 > limits.max_input_bytes {
        return Err(Error::TooLarge {
            bytes: bytes.len() as u64,
            max: limits.max_input_bytes,
        });
    }
    // O cabeçalho primeiro: uma bomba (ex.: PNG de 100.000 × 100.000 com
    // poucos KB) para aqui, sem alocar nada.
    let (width, height) = dimensions(bytes, format)?;
    if u64::from(width) * u64::from(height) > limits.max_pixels {
        return Err(Error::TooManyPixels {
            width,
            height,
            max: limits.max_pixels,
        });
    }
    let mut reader = reader(bytes, format);
    let mut decode_limits = image::Limits::default();
    // Até 8 bytes por pixel (RGBA de 16 bits), mais folga para o decodificador.
    decode_limits.max_alloc = Some(limits.max_pixels.saturating_mul(8) + 64 * 1024 * 1024);
    reader.limits(decode_limits);
    let decode_error = |e: image::ImageError| Error::Decode(e.to_string());
    let mut decoder = reader.into_decoder().map_err(decode_error)?;
    let orientation = decoder.orientation().map_err(decode_error)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
    image.apply_orientation(orientation);
    Ok(to_pixels(image))
}

fn to_pixels(image: DynamicImage) -> Pixels {
    let (width, height) = (image.width(), image.height());
    if image.color().has_alpha() {
        let rgba = image.into_rgba8().into_raw();
        // Canal alfa todo opaco: codifica como RGB (arquivo menor).
        if rgba.as_chunks::<4>().0.iter().any(|p| p[3] != 255) {
            return Pixels {
                width,
                height,
                data: rgba,
                alpha: true,
            };
        }
        let rgb = rgba
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|p| [p[0], p[1], p[2]])
            .collect();
        return Pixels {
            width,
            height,
            data: rgb,
            alpha: false,
        };
    }
    Pixels {
        width,
        height,
        data: image.into_rgb8().into_raw(),
        alpha: false,
    }
}

/// Altura proporcional para a largura pedida.
pub fn scaled_height(width: u32, height: u32, target: u32) -> u32 {
    ((u64::from(height) * u64::from(target) + u64::from(width) / 2) / u64::from(width.max(1)))
        .max(1) as u32
}

/// Redimensiona para `width` (Lanczos3, com alfa pré-multiplicado). Nunca
/// aumenta a imagem.
pub fn resize(pixels: Pixels, width: u32) -> Result<Pixels, Error> {
    if width >= pixels.width {
        return Ok(pixels);
    }
    use fast_image_resize as fr;
    let height = scaled_height(pixels.width, pixels.height, width);
    let kind = if pixels.alpha {
        fr::PixelType::U8x4
    } else {
        fr::PixelType::U8x3
    };
    let src = fr::images::Image::from_vec_u8(pixels.width, pixels.height, pixels.data, kind)
        .map_err(|e| Error::Decode(e.to_string()))?;
    let mut dst = fr::images::Image::new(width, height, kind);
    fr::Resizer::new()
        .resize(&src, &mut dst, &fr::ResizeOptions::new())
        .map_err(|e| Error::Decode(e.to_string()))?;
    Ok(Pixels {
        width,
        height,
        data: dst.into_vec(),
        alpha: pixels.alpha,
    })
}

/// Esforço do encoder AVIF: no build, mais lento e menor; em runtime, rápido.
#[derive(Debug, Clone, Copy)]
pub struct Effort {
    /// 1 (lento, menor) a 10 (rápido).
    pub avif_speed: u8,
    /// Threads do rav1e (`None`: o pool rayon atual).
    pub threads: Option<usize>,
}

impl Effort {
    /// Medido (2400×1600 → 1080 px): velocidade 9 com uma thread sai do
    /// mesmo tamanho que a 7 na metade do tempo. O build já paraleliza por
    /// variante, então cada encode usa uma thread só (e sem tiles, que
    /// aumentam o arquivo).
    pub const BUILD: Self = Self {
        avif_speed: 9,
        threads: Some(1),
    };
    /// Em runtime o que importa é a latência de um pedido: várias threads
    /// (tiles), ~140 ms para 1080 px contra ~770 ms com uma.
    pub const RUNTIME: Self = Self {
        avif_speed: 9,
        threads: None,
    };
}

pub fn encode(
    pixels: &Pixels,
    format: Format,
    quality: u8,
    effort: Effort,
) -> Result<Vec<u8>, Error> {
    let (w, h) = (pixels.width, pixels.height);
    let encode_error = |e: &dyn fmt::Display| Error::Encode(e.to_string());
    match format {
        Format::Avif => {
            // Mesma regra do Next: o AVIF rende a mesma qualidade visual com
            // `q` uns 20 pontos abaixo do WebP/JPEG.
            let q = f32::from(quality.saturating_sub(20).max(1));
            let encoder = ravif::Encoder::new()
                .with_quality(q)
                .with_alpha_quality(q)
                .with_speed(effort.avif_speed)
                .with_num_threads(effort.threads);
            let (w, h) = (w as usize, h as usize);
            let encoded = if pixels.alpha {
                let rgba: Vec<ravif::RGBA8> = pixels
                    .data
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|p| ravif::RGBA8::new(p[0], p[1], p[2], p[3]))
                    .collect();
                encoder.encode_rgba(ravif::Img::new(&rgba[..], w, h))
            } else {
                let rgb: Vec<ravif::RGB8> = pixels
                    .data
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .map(|p| ravif::RGB8::new(p[0], p[1], p[2]))
                    .collect();
                encoder.encode_rgb(ravif::Img::new(&rgb[..], w, h))
            };
            encoded.map(|e| e.avif_file).map_err(|e| encode_error(&e))
        }
        Format::Webp => {
            if w > 16383 || h > 16383 {
                return Err(Error::Encode(
                    "WebP aceita no máximo 16383 px por lado".into(),
                ));
            }
            let encoder = if pixels.alpha {
                webp::Encoder::from_rgba(&pixels.data, w, h)
            } else {
                webp::Encoder::from_rgb(&pixels.data, w, h)
            };
            encoder
                .encode_simple(false, f32::from(quality))
                .map(|m| m.to_vec())
                .map_err(|e| Error::Encode(format!("{e:?}")))
        }
        Format::Jpeg => {
            let mut out = Vec::new();
            let rgb;
            let data = if pixels.alpha {
                rgb = pixels
                    .data
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .flat_map(|p| [p[0], p[1], p[2]])
                    .collect::<Vec<u8>>();
                &rgb
            } else {
                &pixels.data
            };
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
                .write_image(data, w, h, image::ExtendedColorType::Rgb8)
                .map_err(|e| encode_error(&e))?;
            Ok(out)
        }
        Format::Png | Format::Gif => {
            let mut out = Vec::new();
            let color = if pixels.alpha {
                image::ExtendedColorType::Rgba8
            } else {
                image::ExtendedColorType::Rgb8
            };
            image::codecs::png::PngEncoder::new(&mut out)
                .write_image(&pixels.data, w, h, color)
                .map_err(|e| encode_error(&e))?;
            Ok(out)
        }
    }
}

/// Decodifica, reduz para `width` e codifica em `format`.
pub fn transform(
    bytes: &[u8],
    source: Format,
    width: u32,
    format: Format,
    quality: u8,
    limits: Limits,
    effort: Effort,
) -> Result<Vec<u8>, Error> {
    let pixels = resize(decode(bytes, source, limits)?, width)?;
    encode(&pixels, format, quality, effort)
}

/// Placeholder borrado (LQIP): a imagem com no máximo 8 px no lado maior,
/// em PNG, como data URL. Fica com ~100–300 bytes.
#[derive(Debug, Clone)]
pub struct Blur {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
}

pub fn blur(bytes: &[u8], source: Format, limits: Limits) -> Result<Blur, Error> {
    let pixels = decode(bytes, source, limits)?;
    let (w, h) = (pixels.width, pixels.height);
    let width = if w >= h {
        w.min(8)
    } else {
        ((u64::from(w) * 8).div_ceil(u64::from(h))).max(1) as u32
    };
    let small = resize(pixels, width)?;
    let png = encode(&small, Format::Png, 100, Effort::BUILD)?;
    Ok(Blur {
        data_url: format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        ),
        width: small.width,
        height: small.height,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Imagem de teste gerada no próprio teste: gradiente com círculos.
    pub(crate) fn sample(width: u32, height: u32, format: Format) -> Vec<u8> {
        let image = image::RgbImage::from_fn(width, height, |x, y| {
            let (cx, cy) = (
                x as f32 - width as f32 / 2.0,
                y as f32 - height as f32 / 2.0,
            );
            let ring = ((cx * cx + cy * cy).sqrt() / 12.0).sin() * 60.0;
            image::Rgb([
                (x * 255 / width) as u8,
                (y * 255 / height) as u8,
                (128.0 + ring) as u8,
            ])
        });
        let mut out = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(image)
            .write_to(&mut out, image_format(format))
            .unwrap();
        out.into_inner()
    }

    const LIMITS: Limits = Limits {
        max_pixels: 50_000_000,
        max_input_bytes: 25 * 1024 * 1024,
    };

    #[test]
    fn sniffs_formats() {
        assert_eq!(
            sniff(&sample(8, 8, Format::Jpeg)),
            Kind::Raster(Format::Jpeg)
        );
        assert_eq!(sniff(&sample(8, 8, Format::Png)), Kind::Raster(Format::Png));
        assert_eq!(sniff(&sample(8, 8, Format::Gif)), Kind::Raster(Format::Gif));
        assert_eq!(
            sniff(&sample(8, 8, Format::Webp)),
            Kind::Raster(Format::Webp)
        );
        assert_eq!(
            sniff(b"\xef\xbb\xbf  <?xml version='1.0'?><svg></svg>"),
            Kind::Svg
        );
        assert_eq!(
            sniff(b"<svg xmlns='http://www.w3.org/2000/svg'/>"),
            Kind::Svg
        );
        assert_eq!(sniff(b"<html>nada</html>"), Kind::Unknown);
        assert_eq!(sniff(b"\0\0\0\x1cftypavif"), Kind::Avif);
    }

    #[test]
    fn transforms_every_input_to_every_output() {
        for source in [Format::Jpeg, Format::Png, Format::Gif, Format::Webp] {
            let input = sample(320, 200, source);
            for out in [Format::Avif, Format::Webp, Format::Jpeg, Format::Png] {
                let bytes = transform(&input, source, 160, out, 75, LIMITS, Effort::RUNTIME)
                    .unwrap_or_else(|e| panic!("{source:?} → {out:?}: {e}"));
                let expected = match out {
                    Format::Avif => Kind::Avif,
                    other => Kind::Raster(other),
                };
                assert_eq!(sniff(&bytes), expected, "{source:?} → {out:?}");
                if out != Format::Avif {
                    assert_eq!(dimensions(&bytes, out).unwrap(), (160, 100));
                }
            }
        }
    }

    #[test]
    fn rejects_decompression_bomb_before_allocating() {
        // PNG válido no cabeçalho: 100.000 × 100.000 (10 bilhões de pixels).
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut chunk = |kind: &[u8], data: &[u8]| {
            png.extend_from_slice(&(data.len() as u32).to_be_bytes());
            let body = [kind, data].concat();
            png.extend_from_slice(&body);
            png.extend_from_slice(&crc32(&body).to_be_bytes());
        };
        let ihdr = [
            &100_000u32.to_be_bytes()[..],
            &100_000u32.to_be_bytes(),
            &[8, 2, 0, 0, 0],
        ]
        .concat();
        chunk(b"IHDR", &ihdr);
        // Um IDAT de zlib vazio basta: o arquivo tem poucos bytes.
        chunk(b"IDAT", &[0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]);
        chunk(b"IEND", &[]);
        assert!(png.len() < 100);
        assert_eq!(dimensions(&png, Format::Png).unwrap(), (100_000, 100_000));
        let error = decode(&png, Format::Png, LIMITS).err().unwrap();
        assert!(matches!(error, Error::TooManyPixels { .. }), "{error}");
        let error = decode(
            &[0u8; 2048],
            Format::Png,
            Limits {
                max_input_bytes: 1024,
                ..LIMITS
            },
        )
        .err()
        .unwrap();
        assert!(matches!(error, Error::TooLarge { .. }));
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xEDB8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    #[test]
    fn detects_animation() {
        assert!(!is_animated(&sample(8, 8, Format::Gif), Format::Gif));
        let frame = image::Frame::new(image::RgbaImage::from_pixel(
            4,
            4,
            image::Rgba([1, 2, 3, 255]),
        ));
        let mut gif = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut gif);
            encoder.encode_frames([frame.clone(), frame]).unwrap();
        }
        assert!(is_animated(&gif, Format::Gif));
    }

    #[test]
    fn blur_is_tiny() {
        let blur = blur(&sample(1200, 800, Format::Jpeg), Format::Jpeg, LIMITS).unwrap();
        assert_eq!((blur.width, blur.height), (8, 5));
        assert!(blur.data_url.starts_with("data:image/png;base64,"));
        assert!(blur.data_url.len() < 600, "{}", blur.data_url.len());
    }
}
