//! OS 連携（前面ウィンドウの取得、呼び出し元への貼り付け、クリップボード履歴）。
//!
//! アプリ本体は [`Platform`] トレイトだけを使う。Windows では [`windows_impl`] の
//! 実装を、それ以外（クラウドの Linux 環境での開発・テスト）では
//! [`DummyPlatform`] を使う。
//!
//! 小窓を呼び出し元の入力欄のそばに出すための位置の計算（[`place_popover`]）も
//! OS に依存しない形でここに置く。

mod popover;

pub use popover::{place_popover, CallerAnchor, Rect};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;

#[cfg(windows)]
pub mod windows_impl;

/// 貼り付け先のウィンドウ。ホットキーを押した瞬間の前面ウィンドウを覚えておく。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetWindow {
    /// OS のウィンドウハンドル（Windows では HWND）
    pub handle: u64,
    pub title: String,
    /// 実行ファイル名から作る短い名前（例: `Cursor`、`WindowsTerminal`）
    pub app: String,
}

impl TargetWindow {
    /// 送信先として見せる名前。
    pub fn display_name(&self) -> String {
        let app = match self.app.to_lowercase().as_str() {
            "windowsterminal" | "wt" => "ターミナル".to_string(),
            "code" => "VS Code".to_string(),
            "msedge" => "Edge".to_string(),
            "chrome" => "Chrome".to_string(),
            "firefox" => "Firefox".to_string(),
            _ if self.app.is_empty() => "呼び出し元".to_string(),
            _ => self.app.clone(),
        };
        app
    }
}

pub trait Platform: Send + Sync {
    /// 現在の前面ウィンドウ。
    fn foreground_window(&self) -> Option<TargetWindow>;

    /// `text` をクリップボードに入れ、`target` にフォーカスを戻して Ctrl+V を送る。
    /// 呼び出し側はこの前に自分のウィンドウを隠しておくこと。
    fn paste_into(&self, target: &TargetWindow, text: &str) -> Result<()>;

    /// Windows のクリップボード履歴（新しい順のテキストのみ）。
    /// 利用者が履歴を有効にしていて、アプリにフォーカスがあるときだけ読める。
    fn clipboard_history(&self, limit: usize) -> Vec<String>;

    /// 呼び出し元の入力欄とキャレットの位置（画面の物理ピクセル）。
    /// 小窓をそのそばに出すのに使う。分からないものは `None` のまま返す。
    fn caller_anchor(&self, _target: &TargetWindow) -> CallerAnchor {
        CallerAnchor::default()
    }
}

/// 何もしない実装。貼り付けた内容を記録するので、テストで送信の流れを確かめられる。
#[derive(Default)]
pub struct DummyPlatform {
    pub foreground: Mutex<Option<TargetWindow>>,
    pub pasted: Mutex<Vec<(TargetWindow, String)>>,
    pub history: Mutex<Vec<String>>,
}

impl DummyPlatform {
    pub fn with_foreground(target: TargetWindow) -> Self {
        let p = Self::default();
        *p.foreground.lock().unwrap() = Some(target);
        p
    }
}

impl Platform for DummyPlatform {
    fn foreground_window(&self) -> Option<TargetWindow> {
        self.foreground.lock().unwrap().clone()
    }

    fn paste_into(&self, target: &TargetWindow, text: &str) -> Result<()> {
        self.pasted.lock().unwrap().push((target.clone(), text.to_string()));
        Ok(())
    }

    fn clipboard_history(&self, limit: usize) -> Vec<String> {
        self.history.lock().unwrap().iter().take(limit).cloned().collect()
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
        Box::new(DummyPlatform::with_foreground(TargetWindow {
            handle: 0,
            title: "（開発用のダミー）".into(),
            app: String::new(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dummy_records_paste() {
        let t = TargetWindow { handle: 1, title: "x - Cursor".into(), app: "Cursor".into() };
        let p = DummyPlatform::with_foreground(t.clone());
        assert_eq!(p.foreground_window(), Some(t.clone()));
        p.paste_into(&t, "hello").unwrap();
        assert_eq!(p.pasted.lock().unwrap()[0].1, "hello");
        assert_eq!(t.display_name(), "Cursor");
        assert_eq!(TargetWindow { app: "WindowsTerminal".into(), ..t }.display_name(), "ターミナル");
    }
}
