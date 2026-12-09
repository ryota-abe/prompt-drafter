//! 呼び出し元の入力欄からの取り込みと、送信時の差分（`docs/caller-import.md`）。
//!
//! 入力欄の中身を、キャレットの前 `before`、選択範囲 `selected`、キャレットの後 `after` に分けて扱う。
//! 取り込んだ断片を送るときは、本文が `before + X + after` の形なら `X` だけを貼る
//! （呼び出し元のキャレットはそのまま残っているので、貼った結果は本文と同じになる）。

use serde::{Deserialize, Serialize};

/// 取り込める入力欄の長さの上限（文字数）
pub const MAX_IMPORT_CHARS: usize = 10_000;

/// 埋め込みのオブジェクト（メンションや添付のチップ）。送るときに元に戻せない
const OBJECT_REPLACEMENT: char = '\u{FFFC}';

/// 呼び出し元の入力欄の中身。[`InputSnapshot::new`] で改行などをそろえてから使う。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputSnapshot {
    pub before: String,
    pub selected: String,
    pub after: String,
}

impl InputSnapshot {
    /// 読んだ文字列をそろえる。
    /// - 改行は `\n` に、`&nbsp;` は空白にする。
    /// - 末尾の改行を 1 つ落とす（contenteditable は中身の後ろに改行を付けて返すことが多い）。
    ///   キャレットの後ろから落とすので、`after` が空なら落とさない
    ///   （キャレットの前を変えると、貼る位置と本文がずれるため）。
    pub fn new(before: &str, selected: &str, after: &str) -> Self {
        let mut after = normalize(after);
        if after.ends_with('\n') {
            after.pop();
        }
        Self { before: normalize(before), selected: normalize(selected), after }
    }

    /// キャレットが分からないとき（末尾にあるものとする）。
    pub fn at_end(text: &str) -> Self {
        Self::new(text, "", "")
    }

    /// 入力欄の中身全体（`before + selected + after`）。
    pub fn text(&self) -> String {
        format!("{}{}{}", self.before, self.selected, self.after)
    }

    pub fn is_empty(&self) -> bool {
        self.before.is_empty() && self.selected.is_empty() && self.after.is_empty()
    }

    /// 断片に取り込めるか。長すぎるもの、埋め込みのオブジェクトを含むものは取り込まない。
    pub fn importable(&self) -> bool {
        let text = self.text();
        !text.contains(OBJECT_REPLACEMENT) && text.chars().count() <= MAX_IMPORT_CHARS
    }
}

/// 改行（`\r\n`、`\r`）を `\n` に、`&nbsp;` を空白にそろえる。
pub fn normalize(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\r', "\n").replace('\u{00A0}', " ")
}

/// 取り込み元。断片と一緒に保存し、送信したら消す。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Origin {
    /// 呼び出し元のウィンドウ（Windows では HWND）
    pub window: u64,
    /// 呼び出し元のアプリ（実行ファイル名から作る短い名前）
    pub app: String,
    #[serde(flatten)]
    pub input: InputSnapshot,
}

/// 取り込んだ断片をどう送るか。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendPlan {
    /// この文字列だけを呼び出し元のキャレットの位置に貼る（選択範囲は置き換わる）
    Insert(String),
    /// 取り込んだまま何も変えていない。送らない
    Unchanged,
    /// 取り込んだ部分を直した、消した。差分では送れない
    Edited,
}

/// 送信する文字列（参照をラベルに展開したもの）と取り込み元から、送り方を決める。
pub fn plan_send(origin: &InputSnapshot, rendered: &str) -> SendPlan {
    let f = normalize(rendered);
    if f == origin.text() {
        return SendPlan::Unchanged;
    }
    let (b, a) = (&origin.before, &origin.after);
    if f.len() < b.len() + a.len() || !f.starts_with(b.as_str()) || !f.ends_with(a.as_str()) {
        return SendPlan::Edited;
    }
    let x = &f[b.len()..f.len() - a.len()];
    if x.is_empty() {
        // 選択範囲を消しただけ。貼り付けでは消せない
        return SendPlan::Edited;
    }
    SendPlan::Insert(x.to_string())
}

/// 貼り付けたあとの入力欄が思ったとおりになったか（[`check_paste`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasteCheck {
    /// 貼った文字列が入り、選択範囲が置き換わった
    Ok,
    /// 入力欄が貼る前のまま
    NotPasted,
    /// 変わったが、思った中身でない（二重に入った、選択範囲が置き換わらずに足された、など）
    Mismatch,
}

/// 貼る前の入力欄 `before` に `pasted` を貼り付けたあと、入力欄が `after` になったかを調べる。
///
/// 入力欄によって改行や空白の扱いが違い（contenteditable の段落、`&nbsp;`）、キャレットの位置を
/// 読めないこともあるので、空白を除き、貼った位置は問わずに比べる。
/// 「入っていない」「選択範囲が残ったまま足された」「二重に入った」を見分けられれば十分。
pub fn check_paste(before: &InputSnapshot, pasted: &str, after: &InputSnapshot) -> PasteCheck {
    let squash = |s: &str| -> Vec<char> { s.chars().filter(|c| !c.is_whitespace()).collect() };
    let (was, now, x) = (squash(&before.text()), squash(&after.text()), squash(pasted));
    if now == squash(&format!("{}{}{}", before.before, pasted, before.after)) {
        return PasteCheck::Ok;
    }
    if now == was {
        return if x.is_empty() { PasteCheck::Ok } else { PasteCheck::NotPasted };
    }
    // キャレットの位置が違っていても、選択範囲が置き換わって、貼った文字列がそのまま入っていればよい
    let expected_len = was.len() - squash(&before.selected).len() + x.len();
    let contains = x.is_empty() || now.windows(x.len()).any(|w| w == x.as_slice());
    if now.len() == expected_len && contains {
        PasteCheck::Ok
    } else {
        PasteCheck::Mismatch
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_the_field_after_paste() {
        let empty = snap("", "", "");
        assert_eq!(check_paste(&snap("fix ", "", " bug"), "login", &snap("fix login", "", " bug")), PasteCheck::Ok);
        // 選択範囲は置き換わる
        assert_eq!(check_paste(&snap("", "old text", ""), "new", &snap("new", "", "")), PasteCheck::Ok);
        // 改行や空白の扱いの違いは問わない
        assert_eq!(check_paste(&empty, "a\n\nb  c", &snap("a\nb c", "", "")), PasteCheck::Ok);
        // キャレットの位置を読めず末尾にあるものとしたが、実際は途中に入った
        assert_eq!(check_paste(&snap("ab", "", ""), "X", &snap("aX", "", "b")), PasteCheck::Ok);

        // 入っていない
        assert_eq!(check_paste(&snap("abc", "", ""), "X", &snap("abc", "", "")), PasteCheck::NotPasted);
        assert_eq!(check_paste(&snap("", "abc", ""), "X", &snap("", "abc", "")), PasteCheck::NotPasted);
        // 置き換えのつもりが後ろに足された
        assert_eq!(check_paste(&snap("", "old", ""), "new", &snap("oldnew", "", "")), PasteCheck::Mismatch);
        // 二重に入った
        assert_eq!(check_paste(&empty, "hello", &snap("hellohello", "", "")), PasteCheck::Mismatch);
        // 途中までしか入っていない
        assert_eq!(check_paste(&empty, "hello", &snap("hel", "", "")), PasteCheck::Mismatch);
    }

    fn snap(b: &str, s: &str, a: &str) -> InputSnapshot {
        InputSnapshot::new(b, s, a)
    }

    #[test]
    fn appends_at_end() {
        let o = snap("fix the login bug", "", "");
        assert_eq!(plan_send(&o, "fix the login bug in auth.ts"), SendPlan::Insert(" in auth.ts".into()));
    }

    #[test]
    fn inserts_in_the_middle() {
        let o = snap("fix the ", "", " bug");
        assert_eq!(plan_send(&o, "fix the login bug"), SendPlan::Insert("login".into()));
        // 断片のどこで打ったかは問わない。文字列が一致すれば貼った結果は同じ
        let o = snap("ab", "", "");
        assert_eq!(plan_send(&o, "abb"), SendPlan::Insert("b".into()));
    }

    #[test]
    fn replaces_selection() {
        let o = snap("fix the ", "login", " bug");
        assert_eq!(plan_send(&o, "fix the signup bug"), SendPlan::Insert("signup".into()));
        // 全部を選んでいたら、何を書いても置き換えで送れる
        let o = snap("", "old text", "");
        assert_eq!(plan_send(&o, "new text"), SendPlan::Insert("new text".into()));
    }

    #[test]
    fn unchanged_is_not_sent() {
        assert_eq!(plan_send(&snap("abc", "", ""), "abc"), SendPlan::Unchanged);
        assert_eq!(plan_send(&snap("a", "b", "c"), "abc"), SendPlan::Unchanged);
    }

    #[test]
    fn edited_import_needs_confirmation() {
        let o = snap("fix the login bug", "", "");
        assert_eq!(plan_send(&o, "fix the signup bug"), SendPlan::Edited);
        assert_eq!(plan_send(&o, "fix"), SendPlan::Edited);
        assert_eq!(plan_send(&o, ""), SendPlan::Edited);
        // 前と後ろが重なるほど短い
        let o = snap("ab", "", "ba");
        assert_eq!(plan_send(&o, "aba"), SendPlan::Edited);
        // 選択範囲を消しただけ
        assert_eq!(plan_send(&snap("a", "b", "c"), "ac"), SendPlan::Edited);
    }

    #[test]
    fn normalizes_newlines_and_nbsp() {
        let o = snap("line1\r\nline2\u{00A0}x", "", "");
        assert_eq!(o.before, "line1\nline2 x");
        assert_eq!(plan_send(&o, "line1\r\nline2 x!"), SendPlan::Insert("!".into()));
    }

    #[test]
    fn drops_one_trailing_newline_after_caret() {
        // contenteditable が付ける末尾の改行
        assert_eq!(snap("abc", "", "def\n").after, "def");
        assert_eq!(snap("abc", "", "def\n\n").after, "def\n");
        // キャレットの前の改行は残す（貼る位置とずれるため）
        assert_eq!(snap("abc\n", "", "").before, "abc\n");
        let o = snap("abc", "", "\n");
        assert_eq!(o.after, "");
        assert_eq!(plan_send(&o, "abcd"), SendPlan::Insert("d".into()));
    }

    #[test]
    fn multibyte_text() {
        let o = snap("ログインの", "", "を直して");
        assert_eq!(plan_send(&o, "ログインの不具合を直して"), SendPlan::Insert("不具合".into()));
        assert_eq!(plan_send(&o, "ログインを直して"), SendPlan::Edited);
    }

    #[test]
    fn importable_limits() {
        assert!(snap("abc", "", "").importable());
        assert!(!snap("see \u{FFFC} here", "", "").importable());
        assert!(snap(&"あ".repeat(MAX_IMPORT_CHARS), "", "").importable());
        assert!(!snap(&"あ".repeat(MAX_IMPORT_CHARS + 1), "", "").importable());
        assert!(InputSnapshot::at_end("").is_empty());
    }

    #[test]
    fn origin_json_is_flat() {
        let o = Origin { window: 7, app: "msedge".into(), input: snap("a", "", "b") };
        let json = serde_json::to_string(&o).unwrap();
        assert_eq!(json, r#"{"window":7,"app":"msedge","before":"a","selected":"","after":"b"}"#);
        assert_eq!(serde_json::from_str::<Origin>(&json).unwrap(), o);
    }
}
