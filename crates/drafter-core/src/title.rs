//! タイトルの自動提案。SHA だけの断片ならコミットメッセージ、長文なら1行目。

use crate::git::RepoIndex;
use crate::store::Fragment;
use crate::token::{parse_tokens, render_for_send, RefKind, RenderMode};

const MAX_TITLE: usize = 40;

pub fn suggest_title(body: &str, indexes: &[&RepoIndex]) -> String {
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
                RefKind::File => tok.value.clone(),
                RefKind::Branch | RefKind::Skill => tok.value.clone(),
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

/// 表示用のタイトル（確定済みならそれ、なければ提案）。
pub fn display_title(f: &Fragment, indexes: &[&RepoIndex]) -> String {
    match &f.title {
        Some(t) if !t.trim().is_empty() => t.clone(),
        _ => suggest_title(&f.body, indexes),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::Commit;
    use crate::token::RefToken;

    #[test]
    fn suggestions() {
        let idx = RepoIndex {
            repo: "api".into(),
            commits: vec![Commit { sha: "a1b2c3d4".into(), short: "a1b2c3d".into(), time: 0, subject: "リトライ処理".into(), ..Default::default() }],
            ..Default::default()
        };
        let sha = RefToken::new(RefKind::Commit, "api", "a1b2c3d4", "a1b2c3d").encode();
        assert_eq!(suggest_title(&format!(" {sha}\n"), &[&idx]), "リトライ処理");
        assert_eq!(suggest_title(&sha, &[]), "a1b2c3d");
        let f = RefToken::new(RefKind::File, "web", "src/auth.ts", "auth.ts").encode();
        assert_eq!(suggest_title(&format!("\n\n{f} のトークン更新を修正\n詳細"), &[]), "auth.ts のトークン更新を修正");
        assert_eq!(suggest_title("", &[]), "無題");
        let long = "あ".repeat(50);
        assert_eq!(suggest_title(&long, &[]).chars().count(), MAX_TITLE + 1);
    }
}
