//! 断片のタイトル。Git のコミットメッセージと同じく本文の1行目をタイトルとして扱う。
//! 参照1つだけの断片（SHA やファイル）なら、コミットの件名やパスを使う。

use crate::git::RepoIndex;
use crate::token::{parse_tokens, render_for_send, RefKind, RenderMode};

const MAX_TITLE: usize = 40;

pub fn title_from_body(body: &str, indexes: &[&RepoIndex]) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return "無題".to_string();
    }
    let tokens = parse_tokens(trimmed);
    if let [(range, tok)] = tokens.as_slice() {
        if range.start == 0 && range.end == trimmed.len() {
            return match tok.kind {
                RefKind::Commit => indexes
                    .iter()
                    .filter(|i| i.repo == tok.repo)
                    .find_map(|i| i.commit_by_sha(&tok.value))
                    .map(|c| c.subject.clone())
                    .unwrap_or_else(|| tok.label.clone()),
                RefKind::File | RefKind::Branch => tok.value.clone(),
                RefKind::Skill => tok.label.clone(),
            };
        }
    }
    let first = trimmed.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    let rendered = render_for_send(first, &RenderMode::Labels);
    let line: String = rendered
        .trim()
        .trim_start_matches(['#', '-', '*', ' '])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if line.chars().count() > MAX_TITLE {
        let mut s: String = line.chars().take(MAX_TITLE).collect();
        s.push('…');
        s
    } else {
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::Commit;
    use crate::token::RefToken;

    #[test]
    fn titles() {
        let idx = RepoIndex {
            repo: "api".into(),
            commits: vec![Commit { sha: "a1b2c3d4".into(), short: "a1b2c3d".into(), time: 0, subject: "リトライ処理".into(), ..Default::default() }],
            ..Default::default()
        };
        let sha = RefToken::new(RefKind::Commit, "api", "a1b2c3d4", "a1b2c3d").encode();
        assert_eq!(title_from_body(&format!(" {sha}\n"), &[&idx]), "リトライ処理");
        assert_eq!(title_from_body(&sha, &[]), "a1b2c3d");
        let f = RefToken::new(RefKind::File, "web", "src/auth.ts", "auth.ts").encode();
        assert_eq!(title_from_body(&format!("\n\n{f} のトークン更新を修正\n詳細"), &[]), "auth.ts のトークン更新を修正");
        assert_eq!(title_from_body("", &[]), "無題");
        let long = "あ".repeat(50);
        assert_eq!(title_from_body(&long, &[]).chars().count(), MAX_TITLE + 1);
    }
}
