//! 添付した画像をクリップボードに入れる形にする（docs/image-attachments.md 5 章）。
//!
//! ブラウザ（Chromium、Firefox）は登録形式 `PNG` を先に読み、なければ `CF_DIB` を読む。
//! 両方を入れておく。PNG 以外の画像は PNG に変換する（GIF は最初のコマだけ）。

use anyhow::{Context, Result};
use image::{ImageFormat, RgbaImage};
use std::io::Cursor;

/// クリップボードに入れる中身。
pub struct ClipImage {
    /// 登録形式 `PNG` に入れる PNG のバイト列
    pub png: Vec<u8>,
    /// `CF_DIB` に入れる BITMAPINFOHEADER と 32 ビットの画素（下の行から）
    pub dib: Vec<u8>,
}

impl ClipImage {
    pub fn from_bytes(mime: &str, data: &[u8]) -> Result<Self> {
        let rgba = image::load_from_memory(data).context("画像を読めませんでした")?.to_rgba8();
        let png = if mime == "image/png" {
            data.to_vec()
        } else {
            let mut out = Cursor::new(Vec::new());
            rgba.write_to(&mut out, ImageFormat::Png).context("画像を PNG にできませんでした")?;
            out.into_inner()
        };
        Ok(Self { png, dib: dib_from_rgba(&rgba) })
    }
}

/// 32 ビット（BI_RGB）の DIB。行は下から、画素は BGRA の順。
pub fn dib_from_rgba(img: &RgbaImage) -> Vec<u8> {
    let (w, h) = img.dimensions();
    let pixels = w as usize * h as usize * 4;
    let mut out = Vec::with_capacity(40 + pixels);
    out.extend_from_slice(&40u32.to_le_bytes()); // biSize
    out.extend_from_slice(&(w as i32).to_le_bytes()); // biWidth
    out.extend_from_slice(&(h as i32).to_le_bytes()); // biHeight（正：下の行から）
    out.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    out.extend_from_slice(&32u16.to_le_bytes()); // biBitCount
    out.extend_from_slice(&0u32.to_le_bytes()); // biCompression = BI_RGB
    out.extend_from_slice(&(pixels as u32).to_le_bytes()); // biSizeImage
    out.extend_from_slice(&[0u8; 16]); // biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant
    for y in (0..h).rev() {
        for x in 0..w {
            let [r, g, b, a] = img.get_pixel(x, y).0;
            out.extend_from_slice(&[b, g, r, a]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn encode(img: &RgbaImage, format: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        if format == ImageFormat::Jpeg {
            image::DynamicImage::ImageRgba8(img.clone()).to_rgb8().write_to(&mut out, format).unwrap();
        } else {
            img.write_to(&mut out, format).unwrap();
        }
        out.into_inner()
    }

    fn sample() -> RgbaImage {
        // 上の行が赤、下の行が半透明の青
        let mut img = RgbaImage::new(2, 2);
        img.put_pixel(0, 0, Rgba([255, 0, 0, 255]));
        img.put_pixel(1, 0, Rgba([255, 0, 0, 255]));
        img.put_pixel(0, 1, Rgba([0, 0, 255, 128]));
        img.put_pixel(1, 1, Rgba([0, 0, 255, 128]));
        img
    }

    #[test]
    fn dib_is_bottom_up_bgra() {
        let dib = dib_from_rgba(&sample());
        assert_eq!(dib.len(), 40 + 16);
        assert_eq!(&dib[0..4], &40u32.to_le_bytes());
        assert_eq!(&dib[4..8], &2i32.to_le_bytes());
        assert_eq!(&dib[8..12], &2i32.to_le_bytes());
        assert_eq!(&dib[14..16], &32u16.to_le_bytes());
        // 最初の行は画像の下の行（青、BGRA）
        assert_eq!(&dib[40..44], &[255, 0, 0, 128]);
        // 最後の行は画像の上の行（赤）
        assert_eq!(&dib[48..52], &[0, 0, 255, 255]);
    }

    #[test]
    fn keeps_png_and_converts_others() {
        let png = encode(&sample(), ImageFormat::Png);
        let clip = ClipImage::from_bytes("image/png", &png).unwrap();
        assert_eq!(clip.png, png);
        assert_eq!(clip.dib.len(), 56);

        let gif = encode(&sample(), ImageFormat::Gif);
        let clip = ClipImage::from_bytes("image/gif", &gif).unwrap();
        assert!(clip.png.starts_with(b"\x89PNG"));
        let back = image::load_from_memory(&clip.png).unwrap();
        assert_eq!((back.width(), back.height()), (2, 2));

        let jpeg = encode(&sample(), ImageFormat::Jpeg);
        assert!(ClipImage::from_bytes("image/jpeg", &jpeg).unwrap().png.starts_with(b"\x89PNG"));
        assert!(ClipImage::from_bytes("image/png", b"not an image").is_err());
    }
}
