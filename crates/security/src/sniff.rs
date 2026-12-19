//! Tipo de um arquivo pelo conteúdo (magic bytes), não pelo header que o
//! cliente mandou. Usado no upload das actions: `upload.types` é checado
//! contra o que os bytes dizem, e é esse tipo que o JS recebe em `File.type`.

/// Bytes do início do arquivo que bastam para todas as assinaturas abaixo.
pub const SNIFF_LEN: usize = 512;

/// O tipo MIME que os primeiros bytes indicam, ou `None` se nenhuma
/// assinatura conhecida casar. `head` são os primeiros [`SNIFF_LEN`] bytes (ou
/// o arquivo inteiro, se for menor).
pub fn sniff(head: &[u8]) -> Option<&'static str> {
    let starts = |magic: &[u8]| head.starts_with(magic);
    let at = |offset: usize, magic: &[u8]| head.get(offset..offset + magic.len()) == Some(magic);
    if starts(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if starts(b"\xff\xd8\xff") {
        return Some("image/jpeg");
    }
    if starts(b"GIF87a") || starts(b"GIF89a") {
        return Some("image/gif");
    }
    if starts(b"RIFF") && at(8, b"WEBP") {
        return Some("image/webp");
    }
    if starts(b"RIFF") && at(8, b"WAVE") {
        return Some("audio/wav");
    }
    if at(4, b"ftyp") {
        // ISO BMFF: a marca diz se é AVIF, HEIC ou vídeo MP4/MOV.
        return match head.get(8..12) {
            Some(b"avif" | b"avis") => Some("image/avif"),
            Some(b"heic" | b"heix" | b"mif1" | b"msf1") => Some("image/heic"),
            Some(b"qt  ") => Some("video/quicktime"),
            Some(_) => Some("video/mp4"),
            None => None,
        };
    }
    if starts(b"%PDF-") {
        return Some("application/pdf");
    }
    if starts(b"PK\x03\x04") || starts(b"PK\x05\x06") {
        return Some("application/zip");
    }
    if starts(b"\x1f\x8b") {
        return Some("application/gzip");
    }
    if starts(b"\x1aE\xdf\xa3") {
        return Some("video/webm");
    }
    if starts(b"OggS") {
        return Some("audio/ogg");
    }
    if starts(b"ID3") || starts(b"\xff\xfb") || starts(b"\xff\xf3") || starts(b"\xff\xf2") {
        return Some("audio/mpeg");
    }
    if starts(b"wOF2") {
        return Some("font/woff2");
    }
    if starts(b"wOFF") {
        return Some("font/woff");
    }
    if starts(b"BM") && at(6, b"\0\0\0\0") && head.len() >= 14 {
        return Some("image/bmp");
    }
    if is_text(head) {
        // SVG é texto, mas executa script quando aberto direto: só é aceito
        // se `image/svg+xml` for pedido explicitamente.
        let text = String::from_utf8_lossy(head);
        let trimmed = text.trim_start_matches('\u{feff}').trim_start();
        if (trimmed.starts_with("<svg") || trimmed.starts_with("<?xml")) && text.contains("<svg") {
            return Some("image/svg+xml");
        }
        if trimmed.starts_with('{') || trimmed.starts_with('[') {
            return Some("application/json");
        }
        return Some("text/plain");
    }
    None
}

/// UTF-8 sem bytes de controle (além de tab e quebras de linha). Um
/// caractere cortado no fim do trecho não conta.
fn is_text(head: &[u8]) -> bool {
    if head.is_empty() {
        return false;
    }
    let valid = match std::str::from_utf8(head) {
        Ok(text) => text,
        Err(error) if error.error_len().is_none() => {
            // Só o fim está incompleto.
            std::str::from_utf8(&head[..error.valid_up_to()]).unwrap_or("")
        }
        Err(_) => return false,
    };
    !valid.is_empty()
        && valid
            .chars()
            .all(|c| !c.is_control() || matches!(c, '\t' | '\n' | '\r' | '\u{c}'))
}

/// `sniffed` casa algum padrão de `allowed` (`image/png`, `image/*`, `*/*`)?
/// Texto (`text/plain`) também satisfaz `text/csv` e `text/markdown`: não há
/// assinatura que os distinga.
pub fn allowed(sniffed: &str, allowed: &[String]) -> bool {
    allowed.iter().any(|pattern| {
        let pattern = pattern.trim().to_ascii_lowercase();
        if pattern == "*/*" || pattern == "*" {
            return true;
        }
        if let Some(prefix) = pattern.strip_suffix("/*") {
            // `image/*` não inclui SVG: ele precisa ser pedido pelo nome.
            return sniffed.split('/').next() == Some(prefix) && sniffed != "image/svg+xml";
        }
        pattern == sniffed
            || (sniffed == "text/plain" && matches!(pattern.as_str(), "text/csv" | "text/markdown"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_by_content() {
        assert_eq!(sniff(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"), Some("image/png"));
        assert_eq!(sniff(b"\xff\xd8\xff\xe0\0\x10JFIF"), Some("image/jpeg"));
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff(b"\0\0\0\x1cftypavif\0\0\0\0"), Some("image/avif"));
        assert_eq!(sniff(b"\0\0\0\x18ftypisom\0\0\0\0"), Some("video/mp4"));
        assert_eq!(sniff(b"%PDF-1.7\n"), Some("application/pdf"));
        assert_eq!(sniff(b"ol\xc3\xa1, mundo\n"), Some("text/plain"));
        assert_eq!(sniff(b"<svg xmlns='x'></svg>"), Some("image/svg+xml"));
        assert_eq!(
            sniff(b"\x7fELF\x02\x01\x01\0"),
            None,
            "binário desconhecido"
        );
        assert_eq!(sniff(b""), None);
    }

    #[test]
    fn header_does_not_matter() {
        // Um executável com nome .png continua sendo desconhecido.
        let head = b"MZ\x90\0\x03\0\0\0";
        assert!(sniff(head).is_none_or(|t| !allowed(t, &["image/*".into()])));
    }

    #[test]
    fn patterns() {
        let images = ["image/*".to_owned()];
        assert!(allowed("image/png", &images));
        assert!(!allowed("application/pdf", &images));
        assert!(!allowed("image/svg+xml", &images), "SVG só pelo nome");
        assert!(allowed("image/svg+xml", &["image/svg+xml".into()]));
        assert!(allowed("text/plain", &["text/csv".into()]));
        assert!(allowed("application/zip", &["*/*".into()]));
    }

    #[test]
    fn utf8_cut_at_the_end_is_still_text() {
        let mut head = "a".repeat(SNIFF_LEN - 1).into_bytes();
        head.push(0xc3); // primeiro byte de "á"
        assert_eq!(sniff(&head), Some("text/plain"));
    }
}
