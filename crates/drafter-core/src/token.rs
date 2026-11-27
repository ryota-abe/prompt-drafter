//! 本文中の参照（チップ）の表現。
//!
//! 本文はプレーンテキストで保存し、参照は次の形のトークンとして埋め込む。
//!
//! ```text
//! @[auth.ts](f://web/src/lib/auth.ts)
//!  ^ラベル   ^種類 ^リポジトリ ^完全な値
//! ```
//!
//! エディタはトークンをチップとして表示し、送信時はラベル（既定）か
//! 完全な値に展開する。ラベル・リポジトリ・値の中の区切り文字は
//! パーセントエンコードする。

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RefKind {
    Branch,
    Commit,
    File,
    Skill,
}

impl RefKind {
    pub fn scheme(self) -> char {
        match self {
            RefKind::Branch => 'b',
            RefKind::Commit => 'c',
            RefKind::File => 'f',
            RefKind::Skill => 's',
        }
    }

    pub fn from_scheme(c: &str) -> Option<Self> {
        Some(match c {
            "b" => RefKind::Branch,
            "c" => RefKind::Commit,
            "f" => RefKind::File,
            "s" => RefKind::Skill,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefToken {
    pub kind: RefKind,
    /// リポジトリ名。ワークスペース外のスキルなどでは空。
    pub repo: String,
    /// 完全な値（ブランチ名、完全な SHA、リポジトリ内のパス、スキル名）。
    pub value: String,
    /// チップに表示し、既定で送信する文字列。
    pub label: String,
}

fn encode(s: &str, extra: &[char]) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c == '%' || c == '\n' || c == '\r' || c == ')' || c == ']' || extra.contains(&c) {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 3 <= bytes.len()
            && bytes[i + 1].is_ascii_hexdigit()
            && bytes[i + 2].is_ascii_hexdigit()
        {
            if let Ok(b) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

impl RefToken {
    pub fn new(kind: RefKind, repo: &str, value: &str, label: &str) -> Self {
        Self {
            kind,
            repo: repo.to_string(),
            value: value.to_string(),
            label: label.to_string(),
        }
    }

    /// 本文に埋め込む文字列に変換する。
    pub fn encode(&self) -> String {
        format!(
            "@[{}]({}://{}/{})",
            encode(&self.label, &['[']),
            self.kind.scheme(),
            encode(&self.repo, &['/', '(']),
            encode(&self.value, &['(']),
        )
    }
}

fn token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"@\[([^\]\n]*)\]\(([bcfs])://([^/)\n]*)/([^)\n]*)\)").expect("valid regex")
    })
}

/// 本文中のトークンを、本文内のバイト範囲とともに列挙する。
pub fn parse_tokens(body: &str) -> Vec<(std::ops::Range<usize>, RefToken)> {
    token_re()
        .captures_iter(body)
        .filter_map(|c| {
            let m = c.get(0)?;
            let kind = RefKind::from_scheme(c.get(2)?.as_str())?;
            Some((
                m.range(),
                RefToken {
                    kind,
                    label: decode(c.get(1)?.as_str()),
                    repo: decode(c.get(3)?.as_str()),
                    value: decode(c.get(4)?.as_str()),
                },
            ))
        })
        .collect()
}

#[derive(Debug, Clone, Default)]
pub enum RenderMode {
    /// チップのラベルをそのまま出す（既定）。
    #[default]
    Labels,
    /// ファイルをフルパスへ展開する。`repo_roots` はリポジトリ名から作業用クローンの
    /// ルートへの対応。見つからないリポジトリは `リポジトリ名/パス` にする。
    FullPaths { repo_roots: HashMap<String, String> },
}

/// 送信する文字列を作る。
pub fn render_for_send(body: &str, mode: &RenderMode) -> String {
    let mut out = String::with_capacity(body.len());
    let mut last = 0;
    for (range, tok) in parse_tokens(body) {
        out.push_str(&body[last..range.start]);
        let text = match (mode, tok.kind) {
            (RenderMode::FullPaths { repo_roots }, RefKind::File) => match repo_roots.get(&tok.repo) {
                Some(root) => {
                    let sep = if root.contains('\\') { '\\' } else { '/' };
                    let rel = if sep == '\\' { tok.value.replace('/', "\\") } else { tok.value.clone() };
                    format!("{}{}{}", root.trim_end_matches(['/', '\\']), sep, rel)
                }
                None if tok.repo.is_empty() => tok.value.clone(),
                None => format!("{}/{}", tok.repo, tok.value),
            },
            _ => tok.label.clone(),
        };
        out.push_str(&text);
        last = range.end;
    }
    out.push_str(&body[last..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_with_special_characters() {
        let tok = RefToken::new(RefKind::File, "my/repo", "src/a (1)].ts", "a (1)].ts");
        let enc = tok.encode();
        // ui/src/tokens.test.ts と同じ期待値（形式を揃えるため）
        assert_eq!(enc, "@[a (1%29%5D.ts](f://my%2Frepo/src/a %281%29%5D.ts)");
        let parsed = parse_tokens(&format!("見て {enc} を")).remove(0).1;
        assert_eq!(parsed, tok);
    }

    #[test]
    fn render_labels_and_full_paths() {
        let f = RefToken::new(RefKind::File, "web", "src/lib/auth.ts", "auth.ts").encode();
        let b = RefToken::new(RefKind::Branch, "web", "feature/login", "feature/login").encode();
        let c = RefToken::new(RefKind::Commit, "api", "a1b2c3d4e5f6", "a1b2c3d").encode();
        let body = format!("{f} を {b} に合わせて。{c} 参照");
        assert_eq!(
            render_for_send(&body, &RenderMode::Labels),
            "auth.ts を feature/login に合わせて。a1b2c3d 参照"
        );
        let mut roots = HashMap::new();
        roots.insert("web".to_string(), "C:\\src\\web".to_string());
        assert_eq!(
            render_for_send(&body, &RenderMode::FullPaths { repo_roots: roots }),
            "C:\\src\\web\\src\\lib\\auth.ts を feature/login に合わせて。a1b2c3d 参照"
        );
    }

    #[test]
    fn plain_text_is_untouched() {
        let body = "メール a@b.com と @[壊れた](x://y/z) はそのまま";
        assert_eq!(render_for_send(body, &RenderMode::Labels), body);
        assert!(parse_tokens(body).is_empty());
    }
}
