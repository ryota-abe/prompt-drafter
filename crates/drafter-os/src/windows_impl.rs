//! Windows の実装（クリップボード）。

use crate::clip_image::ClipImage;
use crate::Platform;
use anyhow::{anyhow, bail, Result};
use std::time::Duration;
use windows::core::w;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::{CF_DIB, CF_UNICODETEXT};

pub struct WindowsPlatform;

/// クリップボードを開いて空にし、`fill` で中身を入れる。
fn with_clipboard(fill: impl FnOnce() -> Result<()>) -> Result<()> {
    unsafe {
        // 他のアプリが開いていると失敗するので数回試す
        let mut opened = false;
        for _ in 0..10 {
            if OpenClipboard(None).is_ok() {
                opened = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        if !opened {
            bail!("クリップボードを開けませんでした");
        }
        let result = EmptyClipboard().map_err(anyhow::Error::from).and_then(|_| fill());
        let _ = CloseClipboard();
        result
    }
}

/// 開いているクリップボードに `format` の形式で `bytes` を入れる。
unsafe fn put_clipboard(format: u32, bytes: &[u8]) -> Result<()> {
    let mem = GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1))?;
    let ptr = GlobalLock(mem) as *mut u8;
    if ptr.is_null() {
        return Err(anyhow!("メモリを確保できませんでした"));
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    let _ = GlobalUnlock(mem);
    SetClipboardData(format, Some(HANDLE(mem.0)))?;
    Ok(())
}

fn set_clipboard_text(text: &str) -> Result<()> {
    let wide: Vec<u16> = text.replace("\r\n", "\n").replace('\n', "\r\n").encode_utf16().chain(Some(0)).collect();
    let bytes: Vec<u8> = wide.iter().flat_map(|c| c.to_le_bytes()).collect();
    with_clipboard(|| unsafe { put_clipboard(CF_UNICODETEXT.0 as u32, &bytes) })
}

/// 画像を登録形式 `PNG` と `CF_DIB` の両方で入れる（docs/image-attachments.md 5 章）。
fn set_clipboard_image(mime: &str, data: &[u8]) -> Result<()> {
    let clip = ClipImage::from_bytes(mime, data)?;
    let png_format = unsafe { RegisterClipboardFormatW(w!("PNG")) };
    with_clipboard(|| unsafe {
        put_clipboard(CF_DIB.0 as u32, &clip.dib)?;
        if png_format != 0 {
            put_clipboard(png_format, &clip.png)?;
        }
        Ok(())
    })
}

impl Platform for WindowsPlatform {
    fn copy_text(&self, text: &str) -> Result<()> {
        set_clipboard_text(text)
    }

    fn copy_image(&self, mime: &str, data: &[u8]) -> Result<()> {
        set_clipboard_image(mime, data)
    }
}
