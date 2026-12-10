//! アプリ全体の状態（保存先とクリップボード）と、小窓の位置の覚え方。

use anyhow::{bail, Result};
use drafter_core::attachment::Attachment;
use drafter_core::store::{Fragment, Store};
use drafter_core::title::title_from_body;
use drafter_os::Platform;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentView {
    #[serde(flatten)]
    pub fragment: Fragment,
    /// 本文の 1 行目から作ったタイトル
    pub display_title: String,
    /// 添付した画像（添付した順。中身は含めない）
    pub attachments: Vec<Attachment>,
}

pub struct App {
    store: Mutex<Store>,
    pub platform: Box<dyn Platform>,
    /// ホットキーを登録できなかった理由（画面で知らせる）
    pub hotkey_problem: Mutex<Option<String>>,
}

impl App {
    pub fn open(data_dir: &Path, platform: Box<dyn Platform>) -> Result<Self> {
        let store = Store::open(&data_dir.join("memo.sqlite3"))?;
        Ok(Self::new(store, platform))
    }

    pub fn new(store: Store, platform: Box<dyn Platform>) -> Self {
        Self { store: Mutex::new(store), platform, hotkey_problem: Mutex::new(None) }
    }

    pub fn store(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn view(&self, f: Fragment) -> FragmentView {
        let attachments = self.store().attachments(&f.id).unwrap_or_default();
        FragmentView { display_title: title_from_body(&f.body), fragment: f, attachments }
    }

    pub fn views(&self, list: Vec<Fragment>) -> Vec<FragmentView> {
        let mut all = self.store().all_attachments().unwrap_or_default();
        list.into_iter()
            .map(|f| FragmentView {
                display_title: title_from_body(&f.body),
                attachments: all.remove(&f.id).unwrap_or_default(),
                fragment: f,
            })
            .collect()
    }

    /// 断片の本文をクリップボードに入れる。前後の空行と末尾の空白は入れない。
    pub fn copy_fragment(&self, id: &str) -> Result<()> {
        let body = self.store().get_fragment(id)?.body;
        let text = text_to_copy(&body);
        if text.is_empty() {
            bail!("本文が空です");
        }
        self.platform.copy_text(text)
    }

    /// 添付した画像をクリップボードに入れる。
    pub fn copy_attachment(&self, id: &str) -> Result<()> {
        let (mime, data) = self.store().attachment_data(id)?;
        self.platform.copy_image(&mime, &data)
    }
}

/// コピーする文字列。先頭の空行と末尾の空白・空行を除く（1 行目の字下げは残す）。
pub fn text_to_copy(body: &str) -> &str {
    let mut start = 0;
    for line in body.split_inclusive('\n') {
        if !line.trim().is_empty() {
            break;
        }
        start += line.len();
    }
    body[start..].trim_end()
}

// ---- 小窓の位置と大きさ ----------------------------------------------------------

/// 小窓の位置と大きさ（物理ピクセル）。隠すときと終了するときに覚え、次に起動したときに戻す。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// モニターの領域（物理ピクセル）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Area {
    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.width as i32 && y < self.y + self.height as i32
    }
}

/// 設定に置くときのキー
pub const WINDOW_RECT_KEY: &str = "window_rect";

impl WindowRect {
    /// 覚えた位置に戻してよいか。タイトルの辺り（左上から少し内側）がどれかのモニターに入っていれば戻す。
    /// モニターを外したなどで見えなくなる位置なら戻さない（大きさだけ戻す）。
    pub fn visible_on(&self, monitors: &[Area]) -> bool {
        let (x, y) = (self.x + 40.min(self.width as i32 / 2), self.y + 16.min(self.height as i32 / 2));
        monitors.iter().any(|m| m.contains(x, y))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use drafter_core::store::Status;
    use drafter_os::DummyPlatform;
    use std::sync::Arc;

    #[test]
    fn copies_body_without_surrounding_blank_lines() {
        assert_eq!(text_to_copy("\n  \n  字下げ\n本文\n\n  "), "  字下げ\n本文");
        assert_eq!(text_to_copy("1行"), "1行");
        assert_eq!(text_to_copy(" \n\t\n"), "");
    }

    #[test]
    fn copy_does_not_archive() {
        let p = Arc::new(DummyPlatform::default());
        let app = App::new(Store::open_in_memory().unwrap(), Box::new(p.clone()));
        let f = app.store().create_fragment("\n直して\n").unwrap();
        app.copy_fragment(&f.id).unwrap();
        assert_eq!(*p.copied.lock().unwrap(), vec!["直して".to_string()]);
        assert_eq!(app.store().get_fragment(&f.id).unwrap().status, Status::Active);

        let empty = app.store().create_fragment("  ").unwrap();
        assert!(app.copy_fragment(&empty.id).unwrap_err().to_string().contains("空"));
    }

    #[test]
    fn copies_attachment_and_lists_views() {
        let p = Arc::new(DummyPlatform::default());
        let app = App::new(Store::open_in_memory().unwrap(), Box::new(p.clone()));
        let f = app.store().create_fragment("画像つき\n本文").unwrap();
        let png = b"\x89PNG\r\n\x1a\n0000";
        let a = app.store().add_attachment(&f.id, None, png).unwrap();
        app.copy_attachment(&a.id).unwrap();
        assert_eq!(*p.copied_images.lock().unwrap(), vec![("image/png".to_string(), png.len())]);

        let list = app.store().list_fragments().unwrap();
        let views = app.views(list);
        assert_eq!(views[0].display_title, "画像つき");
        assert_eq!(views[0].attachments, vec![a]);
    }

    #[test]
    fn restores_only_visible_positions() {
        let monitors = [Area { x: 0, y: 0, width: 1920, height: 1080 }, Area { x: 1920, y: 0, width: 1280, height: 1024 }];
        let r = |x, y| WindowRect { x, y, width: 640, height: 420 };
        assert!(r(100, 100).visible_on(&monitors));
        assert!(r(2000, 500).visible_on(&monitors));
        // 左上が少し画面の外に出ていても、タイトルの辺りが見えていれば戻す
        assert!(r(-20, -10).visible_on(&monitors));
        // 外したモニターの位置
        assert!(!r(3300, 100).visible_on(&monitors));
        assert!(!r(-700, 100).visible_on(&monitors));
        assert!(!r(100, 1080).visible_on(&monitors));
    }
}
