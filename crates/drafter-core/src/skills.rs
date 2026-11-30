//! スキルとスラッシュコマンドの走査。どちらも `/名前` で呼ぶので、区別せずスキルとして扱う。
//!
//! - リポジトリ内：`.claude/skills/<名前>/SKILL.md`、`.cursor/skills/<名前>/SKILL.md`、
//!   `.claude/commands/<名前>.md`、`.cursor/commands/<名前>.md`（blob なしクローンのツリーから見つける）
//! - ローカル：`~/.claude/skills/`、`~/.claude/commands/`、`~/.cursor/skills/`、`~/.cursor/commands/`
//!   とワークスペースの追加スキルディレクトリ

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub name: String,
    /// リポジトリ名。ローカルのディレクトリ由来なら空。
    pub repo: String,
    /// リポジトリ内のパス、またはローカルのフルパス
    pub path: String,
    pub description: Option<String>,
}

pub fn skills_from_tree(repo: &str, files: &[String]) -> Vec<Skill> {
    let mut out: Vec<Skill> = vec![];
    for f in files {
        let name = if let Some(rest) = f
            .strip_prefix(".claude/skills/")
            .or_else(|| f.strip_prefix(".cursor/skills/"))
        {
            match rest.split_once('/') {
                Some((name, "SKILL.md")) => name,
                _ => continue,
            }
        } else if let Some(rest) = f
            .strip_prefix(".claude/commands/")
            .or_else(|| f.strip_prefix(".cursor/commands/"))
        {
            match rest.strip_suffix(".md") {
                Some(name) if !name.contains('/') => name,
                _ => continue,
            }
        } else {
            continue;
        };
        if out.iter().any(|s| s.name == name) {
            continue;
        }
        out.push(Skill {
            name: name.to_string(),
            repo: repo.to_string(),
            path: f.clone(),
            description: None,
        });
    }
    out
}

/// 既定で読むローカルのスキル・コマンドのディレクトリ。
pub fn default_skill_dirs() -> Vec<PathBuf> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    let Some(h) = home else { return vec![] };
    let h = Path::new(&h);
    [".claude", ".cursor"]
        .iter()
        .flat_map(|tool| ["skills", "commands"].map(|sub| h.join(tool).join(sub)))
        .collect()
}

/// ディレクトリ直下の `<名前>/SKILL.md`（スキル）と `<名前>.md`（コマンド）を読む。
pub fn scan_skill_dir(dir: &Path) -> Vec<Skill> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut out = vec![];
    for entry in rd.flatten() {
        let path = entry.path();
        let (name, file) = if path.is_dir() {
            let f = path.join("SKILL.md");
            if !f.exists() {
                continue;
            }
            (entry.file_name().to_string_lossy().into_owned(), f)
        } else {
            match path.extension().and_then(|e| e.to_str()) {
                Some("md") => (
                    path.file_stem().unwrap_or_default().to_string_lossy().into_owned(),
                    path.clone(),
                ),
                _ => continue,
            }
        };
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        let front = frontmatter(&text);
        out.push(Skill {
            name: front_value(front, "name").unwrap_or(name),
            repo: String::new(),
            path: file.to_string_lossy().into_owned(),
            description: front_value(front, "description"),
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn frontmatter(text: &str) -> &str {
    let t = text.trim_start_matches('\u{feff}');
    let Some(rest) = t.strip_prefix("---") else { return "" };
    match rest.find("\n---") {
        Some(end) => &rest[..end],
        None => "",
    }
}

fn front_value(front: &str, key: &str) -> Option<String> {
    front.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        (k.trim() == key).then(|| v.trim().trim_matches(['"', '\'']).to_string())
    })
    .filter(|v| !v.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_skills_in_tree() {
        let files: Vec<String> = [
            ".claude/skills/review/SKILL.md",
            ".claude/skills/review/notes.md",
            ".claude/commands/commit.md",
            ".claude/commands/sub/x.md",
            ".cursor/skills/refactor/SKILL.md",
            ".cursor/commands/plan.md",
            ".cursor/commands/notes.txt",
            ".cursor/rules/style.mdc",
            "src/SKILL.md",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let names: Vec<_> = skills_from_tree("api", &files).into_iter().map(|s| s.name).collect();
        assert_eq!(names, vec!["review", "commit", "refactor", "plan"]);
    }

    #[test]
    fn scans_local_dir_with_frontmatter() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("deploy")).unwrap();
        std::fs::write(
            tmp.path().join("deploy/SKILL.md"),
            "---\nname: deploy-staging\ndescription: \"ステージングへ出す\"\n---\n本文",
        )
        .unwrap();
        std::fs::write(tmp.path().join("lint.md"), "no frontmatter").unwrap();
        std::fs::write(tmp.path().join("ignore.txt"), "").unwrap();
        std::fs::write(tmp.path().join("rule.mdc"), "").unwrap();
        let skills = scan_skill_dir(tmp.path());
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0].name, "deploy-staging");
        assert_eq!(skills[0].description.as_deref(), Some("ステージングへ出す"));
        assert_eq!(skills[1].name, "lint");
    }
}
