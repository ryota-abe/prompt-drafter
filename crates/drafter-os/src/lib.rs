//! OS 連携（クリップボードへのコピー）。
//!
//! アプリ本体は [`Platform`] トレイトだけを使う。Windows では [`windows_impl`] の
//! 実装を、それ以外（クラウドの Linux 環境での開発・テスト）では
//! [`DummyPlatform`] を使う。

pub mod clip_image;

use anyhow::Result;
use std::sync::{Arc, Mutex};

#[cfg(windows)]
pub mod windows_impl;

pub trait Platform: Send + Sync {
    /// `text` をクリップボードに入れる。
    fn copy_text(&self, text: &str) -> Result<()>;

    /// 画像（`mime` の形式のバイト列）をクリップボードに入れる。
    fn copy_image(&self, mime: &str, data: &[u8]) -> Result<()>;
}

/// 何もしない実装。コピーした内容を記録するので、テストで確かめられる。
#[derive(Default)]
pub struct DummyPlatform {
    pub copied: Mutex<Vec<String>>,
    /// コピーした画像（形式と大きさ）
    pub copied_images: Mutex<Vec<(String, usize)>>,
}

impl Platform for DummyPlatform {
    fn copy_text(&self, text: &str) -> Result<()> {
        self.copied.lock().unwrap().push(text.to_string());
        Ok(())
    }

    fn copy_image(&self, mime: &str, data: &[u8]) -> Result<()> {
        self.copied_images.lock().unwrap().push((mime.into(), data.len()));
        Ok(())
    }
}

/// 共有した実装（テストで、アプリに渡した [`DummyPlatform`] の記録を読むため）。
impl<P: Platform + ?Sized> Platform for Arc<P> {
    fn copy_text(&self, text: &str) -> Result<()> {
        (**self).copy_text(text)
    }
    fn copy_image(&self, mime: &str, data: &[u8]) -> Result<()> {
        (**self).copy_image(mime, data)
    }
}

/// この OS の既定の実装。
pub fn default_platform() -> Box<dyn Platform> {
    #[cfg(windows)]
    {
        Box::new(windows_impl::WindowsPlatform)
    }
    #[cfg(not(windows))]
    {
        Box::new(DummyPlatform::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dummy_records_copies() {
        let p = DummyPlatform::default();
        p.copy_text("hello").unwrap();
        p.copy_image("image/png", &[1, 2, 3]).unwrap();
        assert_eq!(*p.copied.lock().unwrap(), vec!["hello".to_string()]);
        assert_eq!(*p.copied_images.lock().unwrap(), vec![("image/png".to_string(), 3)]);
    }
}
