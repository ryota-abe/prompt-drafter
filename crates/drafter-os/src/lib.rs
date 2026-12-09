//! OS 連携（前面ウィンドウの取得、呼び出し元への貼り付け、クリップボード履歴、呼び出し元の入力欄の中身）。
//!
//! アプリ本体は [`Platform`] トレイトだけを使う。Windows では [`windows_impl`] の
//! 実装を、それ以外（クラウドの Linux 環境での開発・テスト）では
//! [`DummyPlatform`] を使う。
//!
//! 小窓を呼び出し元の入力欄のそばに出すための位置の計算（[`place_popover`]）も
//! OS に依存しない形でここに置く。

pub mod clip_image;
mod popover;

pub use popover::{place_popover, CallerAnchor, Rect};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};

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

    /// ターミナル。画面のバッファしか読めず入力欄を切り出せないので、入力欄の中身を読まない。
    pub fn is_terminal(&self) -> bool {
        const TERMINALS: &[&str] = &[
            "windowsterminal", "wt", "openconsole", "conhost", "cmd", "powershell", "pwsh", "wezterm-gui",
            "alacritty", "mintty", "kitty", "tabby", "hyper", "conemu", "conemu64", "fluentterminal",
        ];
        TERMINALS.contains(&self.app.to_lowercase().as_str())
    }

    /// `Ctrl+A` で入力欄の中だけが選ばれると分かっているアプリ（入力欄を丸ごと置き換えて送れる）。
    pub fn select_all_selects_field(&self) -> bool {
        matches!(self.app.to_lowercase().as_str(), "msedge" | "chrome" | "firefox" | "code" | "cursor")
    }
}

/// 呼び出し元の入力欄の中身。キャレットの前、選択範囲、キャレットの後に分ける。
/// キャレットが分からないときは全部を `before` に入れる（末尾にあるものとする）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallerInput {
    pub before: String,
    pub selected: String,
    pub after: String,
}

/// ホットキーで呼び出したときに調べる、呼び出し元の入力欄の位置と中身。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CallerContext {
    pub anchor: CallerAnchor,
    /// フォーカスのある編集できるテキスト欄の中身。テキスト欄でない、分からない、ターミナルなら `None`
    pub input: Option<CallerInput>,
}

pub trait Platform: Send + Sync {
    /// 現在の前面ウィンドウ。
    fn foreground_window(&self) -> Option<TargetWindow>;

    /// `target` を前面に出してフォーカスを戻す。
    /// 呼び出し側はこの前に自分のウィンドウを隠しておくこと。
    fn focus_window(&self, target: &TargetWindow) -> Result<()>;

    /// 前面のウィンドウにショートカットキーを送る（押されたままの修飾キーは先に離す）。
    /// 1 回に 1 つだけ送る。`Ctrl+A` と `Ctrl+V` を続けて送ると、エディタが選択範囲を
    /// 取り込む前に貼り付けが届き、置き換えのつもりが足されることがあるため。
    fn send_shortcut(&self, shortcut: Shortcut) -> Result<()>;

    /// `text` をクリップボードに入れるだけ。
    fn copy_text(&self, text: &str) -> Result<()>;

    /// 画像（`mime` の形式のバイト列）をクリップボードに入れる。貼るのは [`Platform::send_shortcut`]。
    /// 続けて貼るときは、送信先がクリップボードを読み終えるまで呼び出し側で待つこと。
    fn copy_image(&self, mime: &str, data: &[u8]) -> Result<()>;

    /// Windows のクリップボード履歴（新しい順のテキストのみ）。
    /// 利用者が履歴を有効にしていて、アプリにフォーカスがあるときだけ読める。
    fn clipboard_history(&self, limit: usize) -> Vec<String>;

    /// 呼び出し元の入力欄とキャレットの位置（画面の物理ピクセル）。
    /// 小窓をそのそばに出すのに使う。分からないものは `None` のまま返す。
    fn caller_anchor(&self, _target: &TargetWindow) -> CallerAnchor {
        CallerAnchor::default()
    }

    /// 呼び出し元でフォーカスのある、編集できるテキスト欄の中身。
    /// テキスト欄でない、分からない、ターミナル、パスワード欄なら `None`。
    /// 相手のアプリに問い合わせるので待たされることがある（UI スレッドからは呼ばないこと）。
    fn caller_input(&self, _target: &TargetWindow) -> Option<CallerInput> {
        None
    }

    /// 入力欄の位置と中身をまとめて調べる。
    fn caller_context(&self, target: &TargetWindow) -> CallerContext {
        CallerContext { anchor: self.caller_anchor(target), input: self.caller_input(target) }
    }
}

/// 呼び出し元に送るショートカットキー。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shortcut {
    /// `Ctrl+A`
    SelectAll,
    /// `Ctrl+V`
    Paste,
}

/// 貼り付けた内容（[`DummyPlatform`] が記録する）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pasted {
    pub target: TargetWindow,
    pub text: String,
    pub select_all: bool,
}

/// [`DummyPlatform`] のクリップボードの中身。
#[derive(Debug, Clone)]
enum Clip {
    Text(String),
    /// 画像の形式と大きさ
    Image(String, usize),
}

impl Default for Clip {
    fn default() -> Self {
        Clip::Text(String::new())
    }
}

/// 貼り付けた画像（[`DummyPlatform`] が記録する）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PastedImage {
    pub target: TargetWindow,
    pub mime: String,
    pub size: usize,
}

/// 何もしない実装。貼り付けた内容を記録するので、テストで送信の流れを確かめられる。
/// 入力欄（`input`）があれば、`Ctrl+A`・`Ctrl+V` をその中身に反映する。
#[derive(Default)]
pub struct DummyPlatform {
    pub foreground: Mutex<Option<TargetWindow>>,
    pub pasted: Mutex<Vec<Pasted>>,
    pub copied: Mutex<Vec<String>>,
    pub pasted_images: Mutex<Vec<PastedImage>>,
    /// コピーした画像（形式と大きさ）
    pub copied_images: Mutex<Vec<(String, usize)>>,
    /// 画像をクリップボードに入れるのを失敗させる（テスト用）
    pub fail_images: Mutex<bool>,
    pub history: Mutex<Vec<String>>,
    /// 呼び出し元の入力欄の中身（`caller_input` が返す）
    pub input: Mutex<Option<CallerInput>>,
    /// 届かなかったことにするショートカットキー（送っても何も起きない）
    pub dropped: Mutex<Vec<Shortcut>>,
    /// 貼り付けを二重に反映する（二重に入った場合を試す）
    pub paste_twice: Mutex<bool>,
    clipboard: Mutex<Clip>,
    selected_all: Mutex<bool>,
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

    fn focus_window(&self, target: &TargetWindow) -> Result<()> {
        *self.foreground.lock().unwrap() = Some(target.clone());
        Ok(())
    }

    fn send_shortcut(&self, shortcut: Shortcut) -> Result<()> {
        if self.dropped.lock().unwrap().contains(&shortcut) {
            return Ok(());
        }
        let mut input = self.input.lock().unwrap();
        match shortcut {
            Shortcut::SelectAll => {
                if let Some(i) = input.as_mut() {
                    *i = CallerInput { before: String::new(), selected: format!("{}{}{}", i.before, i.selected, i.after), after: String::new() };
                }
                *self.selected_all.lock().unwrap() = true;
            }
            Shortcut::Paste => {
                let target = self.foreground.lock().unwrap().clone().expect("貼り付け先がない");
                let text = match self.clipboard.lock().unwrap().clone() {
                    Clip::Text(text) => text,
                    // 画像は入力欄の外に添付される（入力欄の文字列は変わらない）
                    Clip::Image(mime, size) => {
                        self.pasted_images.lock().unwrap().push(PastedImage { target, mime, size });
                        return Ok(());
                    }
                };
                let times = if *self.paste_twice.lock().unwrap() { 2 } else { 1 };
                if let Some(i) = input.as_mut() {
                    i.before.push_str(&text.repeat(times));
                    i.selected.clear();
                }
                let select_all = std::mem::take(&mut *self.selected_all.lock().unwrap());
                self.pasted.lock().unwrap().push(Pasted { target, text, select_all });
            }
        }
        Ok(())
    }

    fn copy_text(&self, text: &str) -> Result<()> {
        self.copied.lock().unwrap().push(text.to_string());
        *self.clipboard.lock().unwrap() = Clip::Text(text.to_string());
        Ok(())
    }

    fn copy_image(&self, mime: &str, data: &[u8]) -> Result<()> {
        if *self.fail_images.lock().unwrap() {
            anyhow::bail!("画像をクリップボードに入れられませんでした");
        }
        self.copied_images.lock().unwrap().push((mime.into(), data.len()));
        *self.clipboard.lock().unwrap() = Clip::Image(mime.into(), data.len());
        Ok(())
    }

    fn caller_input(&self, _target: &TargetWindow) -> Option<CallerInput> {
        self.input.lock().unwrap().clone()
    }

    fn clipboard_history(&self, limit: usize) -> Vec<String> {
        self.history.lock().unwrap().iter().take(limit).cloned().collect()
    }
}

/// 共有した実装（テストで、アプリに渡した [`DummyPlatform`] の記録を読むため）。
impl<P: Platform + ?Sized> Platform for Arc<P> {
    fn foreground_window(&self) -> Option<TargetWindow> {
        (**self).foreground_window()
    }
    fn focus_window(&self, target: &TargetWindow) -> Result<()> {
        (**self).focus_window(target)
    }
    fn send_shortcut(&self, shortcut: Shortcut) -> Result<()> {
        (**self).send_shortcut(shortcut)
    }
    fn copy_text(&self, text: &str) -> Result<()> {
        (**self).copy_text(text)
    }
    fn copy_image(&self, mime: &str, data: &[u8]) -> Result<()> {
        (**self).copy_image(mime, data)
    }
    fn clipboard_history(&self, limit: usize) -> Vec<String> {
        (**self).clipboard_history(limit)
    }
    fn caller_anchor(&self, target: &TargetWindow) -> CallerAnchor {
        (**self).caller_anchor(target)
    }
    fn caller_input(&self, target: &TargetWindow) -> Option<CallerInput> {
        (**self).caller_input(target)
    }
    fn caller_context(&self, target: &TargetWindow) -> CallerContext {
        (**self).caller_context(target)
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
        p.copy_text("hello").unwrap();
        p.focus_window(&t).unwrap();
        p.send_shortcut(Shortcut::Paste).unwrap();
        assert_eq!(p.pasted.lock().unwrap()[0], Pasted { target: t.clone(), text: "hello".into(), select_all: false });
        // 入力欄があれば中身に反映する
        *p.input.lock().unwrap() = Some(CallerInput { before: "a".into(), selected: String::new(), after: "b".into() });
        p.send_shortcut(Shortcut::SelectAll).unwrap();
        p.send_shortcut(Shortcut::Paste).unwrap();
        let i = p.caller_input(&t).unwrap();
        assert_eq!((i.before.as_str(), i.selected.as_str(), i.after.as_str()), ("hello", "", ""));
        assert!(p.pasted.lock().unwrap()[1].select_all);
        assert_eq!(t.display_name(), "Cursor");
        assert_eq!(TargetWindow { app: "WindowsTerminal".into(), ..t }.display_name(), "ターミナル");
    }

    #[test]
    fn classifies_apps() {
        let app = |a: &str| TargetWindow { handle: 1, title: String::new(), app: a.into() };
        assert!(app("WindowsTerminal").is_terminal());
        assert!(app("pwsh").is_terminal());
        assert!(!app("Cursor").is_terminal());
        assert!(app("msedge").select_all_selects_field());
        assert!(app("Cursor").select_all_selects_field());
        assert!(!app("WindowsTerminal").select_all_selects_field());
        assert!(!app("notepad").select_all_selects_field());
    }
}
