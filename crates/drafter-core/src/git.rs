//! アプリが自分で持つ blob なしのクローンと、そこから作る索引。
//!
//! ワークスペースにリポジトリを登録すると、キャッシュ領域に
//! `git clone --bare --filter=blob:none` を作り、定期的に `git fetch` する。
//! 索引（ブランチ、コミット、ファイル、リポジトリ内のスキル）はリポジトリの
//! 取得元ごとに持ち、複数のワークスペースで共有する。

use crate::skills::{skills_from_tree, Skill};
use crate::workspace::RepoSpec;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    pub name: String,
    /// 最終コミットの時刻（UNIX 秒）
    pub time: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub sha: String,
    pub short: String,
    pub time: i64,
    pub subject: String,
    /// 親コミットのフル SHA（マージなら 2 つ以上）
    #[serde(default)]
    pub parents: Vec<String>,
    /// このコミットを指すブランチ・タグ（`git log --decorate` の表示）
    #[serde(default)]
    pub refs: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoIndex {
    pub repo: String,
    pub source: String,
    pub branches: Vec<Branch>,
    /// 新しい順（子は必ず親より前。`git log --date-order`）
    pub commits: Vec<Commit>,
    pub files: Vec<String>,
    pub skills: Vec<Skill>,
    pub indexed_at: i64,
    #[serde(skip)]
    pub(crate) sha_pos: std::sync::OnceLock<std::collections::HashMap<String, usize>>,
}

impl RepoIndex {
    /// フル SHA から `commits` の位置を引く。
    pub fn commit_pos(&self, sha: &str) -> Option<usize> {
        self.sha_pos
            .get_or_init(|| self.commits.iter().enumerate().map(|(i, c)| (c.sha.clone(), i)).collect())
            .get(sha)
            .copied()
    }

    pub fn commit_by_sha(&self, sha: &str) -> Option<&Commit> {
        self.commits.iter().find(|c| c.sha.starts_with(sha) || sha.starts_with(&c.sha))
    }

    pub fn has_branch(&self, name: &str) -> bool {
        self.branches.iter().any(|b| b.name == name)
    }
}

/// 索引に入れるコミット数の上限。
pub const MAX_COMMITS: usize = 20_000;

pub fn git() -> Command {
    let mut cmd = Command::new("git");
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn run(cmd: &mut Command) -> Result<Vec<u8>> {
    let out = cmd.output().context("git を起動できませんでした。git が PATH にあるか確認してください")?;
    if !out.status.success() {
        bail!(
            "git が失敗しました: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(out.stdout)
}

fn run_text(cmd: &mut Command) -> Result<String> {
    Ok(String::from_utf8_lossy(&run(cmd)?).into_owned())
}

/// 取得元から安定したキャッシュ名を作る（FNV-1a）。
fn source_hash(source: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in source.trim().as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{:016x}", h)[..10].to_string()
}

pub struct RepoCache {
    root: PathBuf,
}

impl RepoCache {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn clone_dir(&self, spec: &RepoSpec) -> PathBuf {
        let safe: String = spec
            .name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        self.root.join(format!("{safe}-{}.git", source_hash(&spec.source)))
    }

    pub fn is_cloned(&self, spec: &RepoSpec) -> bool {
        self.clone_dir(spec).join("HEAD").exists()
    }

    /// まだなければ blob なしのベアクローンを作り、あれば fetch する。
    pub fn sync(&self, spec: &RepoSpec) -> Result<PathBuf> {
        let dir = self.clone_dir(spec);
        if dir.join("HEAD").exists() {
            self.fetch(spec)?;
        } else {
            self.clone(spec, &dir)?;
        }
        Ok(dir)
    }

    fn clone(&self, spec: &RepoSpec, dir: &Path) -> Result<()> {
        std::fs::create_dir_all(&self.root)?;
        let tmp = dir.with_extension("tmp");
        let _ = std::fs::remove_dir_all(&tmp);
        let url = clone_url(spec);
        let mut cmd = git();
        cmd.args(["clone", "--bare", "--filter=blob:none", "--quiet"]);
        if spec.is_local() {
            // ローカルの取得元でも部分クローンにする（取得元側で filter を許可）
            cmd.args(["--no-local", "-u", "git -c uploadpack.allowFilter=true upload-pack"]);
        }
        cmd.arg(&url).arg(&tmp);
        run(&mut cmd).with_context(|| format!("{} をクローンできませんでした", spec.source))?;
        // ベアクローンは fetch の refspec を持たないので設定する。
        // ローカルの取得元は、そのリモート追跡ブランチ（origin/*）も取り込む。
        run(git()
            .arg("-C")
            .arg(&tmp)
            .args(["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"]))?;
        if spec.is_local() {
            run(git().arg("-C").arg(&tmp).args([
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/remotes/*:refs/remotes/*",
            ]))?;
            run(git().arg("-C").arg(&tmp).args([
                "config",
                "remote.origin.uploadpack",
                "git -c uploadpack.allowFilter=true upload-pack",
            ]))?;
            self.fetch_dir(&tmp)?;
        }
        std::fs::rename(&tmp, dir)?;
        Ok(())
    }

    fn fetch(&self, spec: &RepoSpec) -> Result<()> {
        self.fetch_dir(&self.clone_dir(spec))
            .with_context(|| format!("{} を取得できませんでした", spec.source))
    }

    fn fetch_dir(&self, dir: &Path) -> Result<()> {
        run(git()
            .arg("-C")
            .arg(dir)
            .args(["fetch", "--quiet", "--prune", "--filter=blob:none", "origin"]))?;
        Ok(())
    }

    /// クローン済みのリポジトリから索引を作る。
    pub fn build_index(&self, spec: &RepoSpec) -> Result<RepoIndex> {
        build_index(&self.clone_dir(spec), spec)
    }
}

fn clone_url(spec: &RepoSpec) -> String {
    if spec.is_local() {
        let p = Path::new(&spec.source);
        let abs = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let s = abs.to_string_lossy().replace('\\', "/");
        let s = s.trim_start_matches("//?/");
        if s.starts_with('/') {
            format!("file://{s}")
        } else {
            format!("file:///{s}")
        }
    } else {
        spec.source.clone()
    }
}

pub fn build_index(dir: &Path, spec: &RepoSpec) -> Result<RepoIndex> {
    // ブランチ：ローカルブランチとリモート追跡ブランチをまとめ、新しい順に
    let refs = run_text(git().arg("-C").arg(dir).args([
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)%09%(committerdate:unix)",
        "refs/heads",
        "refs/remotes",
    ]))?;
    let mut branches: Vec<Branch> = vec![];
    for line in refs.lines() {
        let Some((refname, time)) = line.split_once('\t') else { continue };
        let name = if let Some(n) = refname.strip_prefix("refs/heads/") {
            n.to_string()
        } else if let Some(rest) = refname.strip_prefix("refs/remotes/") {
            match rest.split_once('/') {
                Some((_, n)) if n != "HEAD" => n.to_string(),
                _ => continue,
            }
        } else {
            continue;
        };
        if branches.iter().any(|b| b.name == name) {
            continue;
        }
        branches.push(Branch { name, time: time.trim().parse().unwrap_or(0) });
    }

    // コミット：全ブランチの履歴を新しい順に（ツリー表示のため子を親より前に）
    let log = run_text(git().arg("-C").arg(dir).args([
        "log",
        "--all",
        "--date-order",
        &format!("--max-count={MAX_COMMITS}"),
        "--decorate-refs=refs/heads",
        "--decorate-refs=refs/remotes",
        "--decorate-refs=refs/tags",
        "--format=%H%x1f%h%x1f%ct%x1f%P%x1f%D%x1f%s",
    ]))
    .unwrap_or_default();
    let commits = log
        .lines()
        .filter_map(|l| {
            let mut it = l.split('\u{1f}');
            let sha = it.next()?.to_string();
            let short = it.next()?.to_string();
            let time = it.next()?.parse().unwrap_or(0);
            let parents = it.next()?.split_whitespace().map(str::to_string).collect();
            let refs = it
                .next()?
                .split(", ")
                .map(|r| r.trim().trim_start_matches("HEAD -> "))
                .filter(|r| !r.is_empty() && *r != "HEAD" && !r.ends_with("/HEAD"))
                .map(str::to_string)
                .collect();
            Some(Commit { sha, short, time, subject: it.next().unwrap_or("").to_string(), parents, refs })
        })
        .collect();

    // ファイル：既定ブランチ（HEAD）のツリー。blob は不要
    let tree = run(git().arg("-C").arg(dir).args([
        "-c",
        "core.quotepath=false",
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        "HEAD",
    ]))
    .unwrap_or_default();
    let files: Vec<String> = tree
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect();

    let skills = skills_from_tree(&spec.name, &files);
    Ok(RepoIndex {
        repo: spec.name.clone(),
        source: spec.source.clone(),
        branches,
        commits,
        files,
        skills,
        indexed_at: crate::now_ms(),
        ..Default::default()
    })
}

/// ローカルの作業用クローンのルート（フルパス展開用）。URL なら `None`。
pub fn local_root(spec: &RepoSpec) -> Option<String> {
    spec.is_local().then(|| spec.source.clone())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn sh(dir: &Path, args: &[&str]) {
        let st = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .unwrap();
        assert!(st.status.success(), "{:?}: {}", args, String::from_utf8_lossy(&st.stderr));
    }

    /// テスト用の作業リポジトリを作る。
    pub fn make_repo(dir: &Path) {
        std::fs::create_dir_all(dir.join("src/lib")).unwrap();
        std::fs::create_dir_all(dir.join(".claude/skills/review")).unwrap();
        sh(dir, &["init", "-q", "-b", "main"]);
        std::fs::write(dir.join("src/lib/auth.ts"), "x").unwrap();
        std::fs::write(dir.join(".claude/skills/review/SKILL.md"), "---\nname: review\n---").unwrap();
        sh(dir, &["add", "."]);
        sh(dir, &["commit", "-q", "-m", "初期コミット"]);
        sh(dir, &["checkout", "-q", "-b", "feature/login"]);
        std::fs::write(dir.join("src/retry.ts"), "y").unwrap();
        sh(dir, &["add", "."]);
        sh(dir, &["commit", "-q", "-m", "fetch ラッパーにリトライを追加"]);
        sh(dir, &["checkout", "-q", "main"]);
    }

    #[test]
    fn clone_index_and_fetch_local_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("web");
        make_repo(&work);
        let spec = RepoSpec::from_source(&work.to_string_lossy());
        let cache = RepoCache::new(tmp.path().join("cache"));

        cache.sync(&spec).unwrap();
        assert!(cache.is_cloned(&spec));
        let cfg = run_text(git().arg("-C").arg(cache.clone_dir(&spec)).args(["config", "remote.origin.partialclonefilter"])).unwrap();
        assert_eq!(cfg.trim(), "blob:none");

        let idx = cache.build_index(&spec).unwrap();
        assert_eq!(idx.repo, "web");
        let names: Vec<_> = idx.branches.iter().map(|b| b.name.as_str()).collect();
        assert!(names.contains(&"main") && names.contains(&"feature/login"), "{names:?}");
        assert_eq!(idx.commits.len(), 2);
        assert!(idx.commits.iter().any(|c| c.subject.contains("リトライ")));
        // 親と、ブランチの表示
        let retry = idx.commits.iter().find(|c| c.subject.contains("リトライ")).unwrap();
        let first = idx.commits.iter().find(|c| c.subject == "初期コミット").unwrap();
        assert_eq!(retry.parents, vec![first.sha.clone()]);
        assert!(first.parents.is_empty());
        assert_eq!(retry.refs, vec!["feature/login".to_string()]);
        assert_eq!(first.refs, vec!["main".to_string()]);
        assert_eq!(idx.commit_pos(&first.sha), Some(1));
        assert!(idx.files.contains(&"src/lib/auth.ts".to_string()));
        assert_eq!(idx.skills.len(), 1);
        assert_eq!(idx.skills[0].name, "review");

        // 取得元に新しいブランチを作って fetch すると索引に現れる
        sh(&work, &["branch", "hotfix/token"]);
        cache.sync(&spec).unwrap();
        let idx = cache.build_index(&spec).unwrap();
        assert!(idx.has_branch("hotfix/token"));
        // 削除も反映される
        sh(&work, &["branch", "-D", "hotfix/token"]);
        cache.sync(&spec).unwrap();
        assert!(!cache.build_index(&spec).unwrap().has_branch("hotfix/token"));
    }
}
