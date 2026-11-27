//! ワークスペース：複数のリポジトリと追加のスキルディレクトリを束ねた単位。

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSpec {
    /// 表示とトークンに使う短い名前（例: `api`）。
    pub name: String,
    /// 取得元。ローカルの作業用クローンのパスか、リモートの URL。
    pub source: String,
}

impl RepoSpec {
    pub fn from_source(source: &str) -> Self {
        Self {
            name: repo_name_from_source(source),
            source: source.trim().to_string(),
        }
    }

    /// 取得元がローカルのディレクトリかどうか。
    pub fn is_local(&self) -> bool {
        is_local_source(&self.source)
    }
}

pub fn is_local_source(source: &str) -> bool {
    let s = source.trim();
    if s.contains("://") || s.starts_with("git@") {
        return false;
    }
    // `host:path` 形式の scp 風 URL（Windows のドライブレターは除く）
    if let Some(idx) = s.find(':') {
        let is_drive = idx == 1 && s.as_bytes()[0].is_ascii_alphabetic();
        if !is_drive && !s[..idx].contains(['/', '\\']) {
            return false;
        }
    }
    true
}

/// `https://github.com/acme/api.git` や `C:\src\api` から `api` を取り出す。
pub fn repo_name_from_source(source: &str) -> String {
    let s = source.trim().trim_end_matches(['/', '\\']);
    let last = s.rsplit(['/', '\\', ':']).next().unwrap_or(s);
    let name = last.strip_suffix(".git").unwrap_or(last);
    if name.is_empty() {
        "repo".to_string()
    } else {
        name.to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub repos: Vec<RepoSpec>,
    /// 追加のスキルディレクトリ（`~/.claude/skills` などは常に読む）。
    #[serde(default)]
    pub skill_dirs: Vec<String>,
}

impl Workspace {
    pub fn new(name: &str) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            name: name.to_string(),
            repos: vec![],
            skill_dirs: vec![],
        }
    }

    /// リポジトリ名が重複しないように後ろに番号を付けて追加する。
    pub fn add_repo(&mut self, mut spec: RepoSpec) {
        if self.repos.iter().any(|r| r.source == spec.source) {
            return;
        }
        let base = spec.name.clone();
        let mut n = 2;
        while self.repos.iter().any(|r| r.name == spec.name) {
            spec.name = format!("{base}-{n}");
            n += 1;
        }
        self.repos.push(spec);
    }
}

/// Cursor / VS Code の `.code-workspace` を読み、ワークスペースを作る。
pub fn import_code_workspace(path: &Path) -> Result<Workspace> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("{} を読めませんでした", path.display()))?;
    let base = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace")
        .to_string();
    parse_code_workspace(&text, &base, &name)
}

pub fn parse_code_workspace(text: &str, base: &Path, name: &str) -> Result<Workspace> {
    let json: serde_json::Value =
        serde_json::from_str(&strip_jsonc(text)).context(".code-workspace の形式が正しくありません")?;
    let mut ws = Workspace::new(name);
    for folder in json
        .get("folders")
        .and_then(|f| f.as_array())
        .into_iter()
        .flatten()
    {
        let Some(p) = folder.get("path").and_then(|p| p.as_str()) else {
            continue;
        };
        let full: PathBuf = if Path::new(p).is_absolute() || p.contains(":\\") {
            PathBuf::from(p)
        } else {
            base.join(p)
        };
        let full = normalize(&full);
        let mut spec = RepoSpec::from_source(&full.to_string_lossy());
        if let Some(n) = folder.get("name").and_then(|n| n.as_str()) {
            spec.name = n.to_string();
        }
        ws.add_repo(spec);
    }
    Ok(ws)
}

/// `..` と `.` を取り除く（ファイルシステムには触れない）。
fn normalize(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// JSONC（コメントと末尾カンマ）を素の JSON にする。
fn strip_jsonc(src: &str) -> String {
    strip_trailing_commas(&strip_comments(src))
}

fn strip_comments(src: &str) -> String {
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    let mut in_str = false;
    while i < chars.len() {
        let c = chars[i];
        if in_str {
            out.push(c);
            if c == '\\' && i + 1 < chars.len() {
                out.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if c == '"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        match c {
            '"' => {
                in_str = true;
                out.push(c);
                i += 1;
            }
            '/' if chars.get(i + 1) == Some(&'/') => {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
            }
            '/' if chars.get(i + 1) == Some(&'*') => {
                i += 2;
                while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i += 2;
            }
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

fn strip_trailing_commas(src: &str) -> String {
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut in_str = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if in_str {
            if c == '\\' {
                out.push(c);
                if let Some(n) = chars.get(i + 1) {
                    out.push(*n);
                }
                i += 2;
                continue;
            }
            in_str = c != '"';
        } else if c == '"' {
            in_str = true;
        } else if c == ',' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if matches!(chars.get(j), Some(']') | Some('}')) {
                i += 1;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

/// 前面のウィンドウタイトルに登録済みのリポジトリ名が含まれていれば、
/// そのリポジトリを持つワークスペースを返す。複数当てはまるときは最も長い
/// リポジトリ名を優先する。
pub fn detect_workspace<'a>(workspaces: &'a [Workspace], window_title: &str) -> Option<&'a Workspace> {
    let words: Vec<String> = window_title
        .split(|c: char| !(c.is_alphanumeric() || c == '-' || c == '_' || c == '.'))
        .filter(|w| !w.is_empty())
        .map(|w| w.to_lowercase())
        .collect();
    let mut best: Option<(&Workspace, usize)> = None;
    for ws in workspaces {
        for repo in &ws.repos {
            let name = repo.name.to_lowercase();
            if words.contains(&name) && best.is_none_or(|(_, l)| name.len() > l) {
                best = Some((ws, name.len()));
            }
        }
    }
    best.map(|(ws, _)| ws)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_from_sources() {
        assert_eq!(repo_name_from_source("https://github.com/acme/api.git"), "api");
        assert_eq!(repo_name_from_source("git@github.com:acme/web.git"), "web");
        assert_eq!(repo_name_from_source("C:\\src\\infra\\"), "infra");
        assert!(is_local_source("C:\\src\\infra"));
        assert!(is_local_source("/home/me/api"));
        assert!(!is_local_source("git@github.com:acme/web.git"));
        assert!(!is_local_source("https://github.com/acme/api"));
    }

    #[test]
    fn imports_code_workspace_with_comments() {
        let text = r#"{
            // コメント
            "folders": [
                { "path": "../api" },
                { "path": "web", "name": "frontend" }, /* 末尾カンマ */
            ],
            "settings": { "a": "http://x" },
        }"#;
        let ws = parse_code_workspace(text, Path::new("/work/ws"), "決済").unwrap();
        assert_eq!(ws.name, "決済");
        assert_eq!(ws.repos.len(), 2);
        assert_eq!(ws.repos[0].name, "api");
        assert_eq!(Path::new(&ws.repos[0].source), Path::new("/work/api"));
        assert_eq!(ws.repos[1].name, "frontend");
        assert_eq!(Path::new(&ws.repos[1].source), Path::new("/work/ws/web"));
    }

    #[test]
    fn detects_workspace_from_window_title() {
        let mut a = Workspace::new("A");
        a.add_repo(RepoSpec::from_source("/x/api"));
        let mut b = Workspace::new("B");
        b.add_repo(RepoSpec::from_source("/x/api-gateway"));
        let all = vec![a, b];
        assert_eq!(detect_workspace(&all, "auth.ts - api-gateway - Cursor").unwrap().name, "B");
        assert_eq!(detect_workspace(&all, "api — PowerShell").unwrap().name, "A");
        assert!(detect_workspace(&all, "rapid - Cursor").is_none());
    }
}
