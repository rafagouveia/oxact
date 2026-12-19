//! Mede o custo de cada formato e velocidade do AVIF numa imagem gerada.
//! `cargo run --release -p oxact-assets --example velocidade`
use std::time::Instant;

use oxact_assets::Format;
use oxact_assets::process::{self, Effort};

fn main() {
    let (w, h) = (2400u32, 1600u32);
    let data: Vec<u8> = (0..w * h)
        .flat_map(|i| {
            let (x, y) = ((i % w) as f32, (i / w) as f32);
            let v =
                ((x / 37.0).sin() * (y / 23.0).cos() * 90.0 + (x * y / 9000.0).sin() * 40.0) as i32;
            [
                (x / 10.0) as u8,
                (128 + v).clamp(0, 255) as u8,
                (y / 7.0) as u8,
            ]
        })
        .collect();
    let pixels = || process::Pixels {
        width: w,
        height: h,
        data: data.clone(),
        alpha: false,
    };
    for width in [640, 1080, 1920] {
        let t = Instant::now();
        let small = process::resize(pixels(), width).unwrap();
        let resize = t.elapsed().as_millis();
        for (name, format, effort) in [
            ("webp", Format::Webp, Effort::BUILD),
            ("jpeg", Format::Jpeg, Effort::BUILD),
            ("avif build", Format::Avif, Effort::BUILD),
            ("avif runtime", Format::Avif, Effort::RUNTIME),
            (
                "avif s7 1t",
                Format::Avif,
                Effort {
                    avif_speed: 7,
                    threads: Some(1),
                },
            ),
            (
                "avif s10",
                Format::Avif,
                Effort {
                    avif_speed: 10,
                    threads: None,
                },
            ),
        ] {
            let t = Instant::now();
            let out = process::encode(&small, format, 75, effort).unwrap();
            println!(
                "{width:>5}px {name:<12} {:>6} ms {:>8} B (resize {resize} ms)",
                t.elapsed().as_millis(),
                out.len()
            );
        }
    }
}
