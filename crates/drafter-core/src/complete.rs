//! `@` による参照の補完。
//!
//! | 絞り込み | 候補     | 検索の仕方                                 |
//! |----------|----------|--------------------------------------------|
//! | `@b`     | ブランチ | 名前。最終コミットの新しい順               |
//! | `@c`     | コミット | コミットメッセージで検索し、短い SHA を挿入 |
//! | `@f`     | ファイル | ファイル名・パスの曖昧検索                 |
//! | `@s`, `/` | スキル  | スキル・スラッシュコマンドの名前。`/名前` を挿入 |
//! | `@n`     | 断片     | タイトルと本文。挿入すると中身をコピー     |
//!
//! ピン留めした断片と、最近使ったものを上位に並べる。
//!
//! `@c` だけは `git log --graph` のようにツリーで見せるため、最近使った順には並べ替えず
//! 履歴の順（子が親より前）のまま返し、各候補に親コミットを付ける。メッセージで絞り込んだときは、
//! 親を「一致したコミットのうち最も近い祖先」に置き換える（間のコミットは省いて線でつなぐ）。

use crate::fuzzy::{fuzzy_match, substring_terms};
use crate::git::RepoIndex;
use crate::skills::Skill;
use crate::store::{Fragment, Status};
use crate::title::title_from_body;
use crate::token::{parse_tokens, render_for_send, RefKind, RefToken, RenderMode};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Branch,
    Commit,
    File,
    Skill,
    Fragment,
}

impl Kind {
    pub fn from_letter(c: &str) -> Option<Self> {
        Some(match c {
            "b" => Kind::Branch,
            "c" => Kind::Commit,
            "f" => Kind::File,
            "s" => Kind::Skill,
            "n" => Kind::Fragment,
            _ => return None,
        })
    }

    fn ref_kind(self) -> Option<RefKind> {
        Some(match self {
            Kind::Branch => RefKind::Branch,
            Kind::Commit => RefKind::Commit,
            Kind::File => RefKind::File,
            Kind::Skill => RefKind::Skill,
            Kind::Fragment => return None,
        })
    }

    fn section(self) -> &'static str {
        match self {
            Kind::Branch => "ブランチ",
            Kind::Commit => "コミット",
            Kind::File => "ファイル",
            Kind::Skill => "スキル",
            Kind::Fragment => "断片",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub kind: Kind,
    /// ポップアップの見出し
    pub section: String,
    /// 主表示（SHA、ブランチ名、ファイル名、スキル名、断片のタイトル）
    pub label: String,
    /// 補足（コミットメッセージ、パス、説明、本文のプレビュー）
    pub detail: Option<String>,
    pub repo: Option<String>,
    /// UNIX 秒
    pub time: Option<i64>,
    /// 挿入する文字列（参照トークン、または断片の本文）
    pub insert: String,
    pub label_highlights: Vec<[usize; 2]>,
    pub detail_highlights: Vec<[usize; 2]>,
    pub fragment_id: Option<String>,
    pub pinned: bool,
    /// ツリー表示用のコミットの情報（`@c` で種類をコミットに絞ったときだけ）
    pub commit: Option<CommitNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitNode {
    pub sha: String,
    /// 同じ見出しの中で線をつなぐ親（絞り込み時は一致したコミットのうち最も近い祖先）
    pub parents: Vec<String>,
    /// ブランチ・タグ
    pub refs: Vec<String>,
}

pub struct CompleteContext<'a> {
    pub indexes: Vec<&'a RepoIndex>,
    /// ワークスペース外（`~/.claude/skills` など）のスキル
    pub local_skills: &'a [Skill],
    /// ワークスペースの断片（作業中・アーカイブとも）
    pub fragments: &'a [Fragment],
    /// 最近使った参照トークンと使用時刻
    pub recent_refs: &'a [(String, i64)],
}

type RefKey = (RefKind, String, String);

fn positions_to_ranges(pos: &[usize]) -> Vec<[usize; 2]> {
    let mut out: Vec<[usize; 2]> = vec![];
    for &p in pos {
        match out.last_mut() {
            Some(r) if r[1] == p => r[1] = p + 1,
            _ => out.push([p, p + 1]),
        }
    }
    out
}

/// 同じファイル名が他にもあるときだけ、区別できる最小限の親ディレクトリを付ける。
pub fn minimal_file_label(path: &str, all: &[&str]) -> String {
    let segs: Vec<&str> = path.split('/').collect();
    let base = *segs.last().unwrap_or(&path);
    let same: Vec<&str> = all
        .iter()
        .copied()
        .filter(|p| *p != path && (p.ends_with(&format!("/{base}")) || *p == base))
        .collect();
    for k in 1..=segs.len() {
        let suffix = segs[segs.len() - k..].join("/");
        let clash = same
            .iter()
            .any(|p| *p == suffix || p.ends_with(&format!("/{suffix}")));
        if !clash {
            return suffix;
        }
    }
    path.to_string()
}

struct Scored {
    cand: Candidate,
    recent: i64,
    tier: i64,
    score: i64,
    time: i64,
}

fn sort_scored(v: &mut [Scored]) {
    v.sort_by(|a, b| {
        b.recent
            .cmp(&a.recent)
            .then(b.tier.cmp(&a.tier))
            .then(b.score.cmp(&a.score))
            .then(b.time.cmp(&a.time))
            .then(a.cand.label.len().cmp(&b.cand.label.len()))
    });
}

fn fragment_search_text(f: &Fragment, indexes: &[&RepoIndex]) -> String {
    format!("{}\n{}", title_from_body(&f.body, indexes), render_for_send(&f.body, &RenderMode::Labels))
}

fn preview(body: &str) -> String {
    let text = render_for_send(body, &RenderMode::Labels);
    let one: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut s: String = one.chars().take(60).collect();
    if one.chars().count() > 60 {
        s.push('…');
    }
    s
}

fn fragment_candidate(f: &Fragment, section: &str, indexes: &[&RepoIndex]) -> Candidate {
    Candidate {
        kind: Kind::Fragment,
        section: section.to_string(),
        label: title_from_body(&f.body, indexes),
        detail: Some(preview(&f.body)),
        repo: None,
        time: Some(f.updated_at / 1000),
        insert: f.body.clone(),
        label_highlights: vec![],
        detail_highlights: vec![],
        fragment_id: Some(f.id.clone()),
        pinned: f.pinned,
        commit: None,
    }
}

fn search_kind(ctx: &CompleteContext, kind: Kind, query: &str, recent: &HashMap<RefKey, i64>, limit: usize) -> Vec<Candidate> {
    let q = query.trim();
    let recent_of = |k: RefKind, repo: &str, value: &str| -> i64 {
        recent.get(&(k, repo.to_string(), value.to_string())).copied().unwrap_or(0)
    };
    let mut out: Vec<Scored> = vec![];
    match kind {
        Kind::Branch => {
            let ql = q.to_lowercase();
            for idx in &ctx.indexes {
                for b in &idx.branches {
                    // 名前で絞り込み、並びは最終コミットの新しい順（名前に連続して含むものを先に）
                    let hl = match fuzzy_match(q, &b.name) {
                        Some((_, p)) => positions_to_ranges(&p),
                        None => continue,
                    };
                    let tier = if q.is_empty() { 0 } else if b.name.to_lowercase().contains(&ql) { 1 } else { 0 };
                    let tok = RefToken::new(RefKind::Branch, &idx.repo, &b.name, &b.name);
                    out.push(Scored {
                        recent: recent_of(RefKind::Branch, &idx.repo, &b.name),
                        tier,
                        score: 0,
                        time: b.time,
                        cand: Candidate {
                            kind,
                            section: kind.section().into(),
                            label: b.name.clone(),
                            detail: None,
                            repo: Some(idx.repo.clone()),
                            time: Some(b.time),
                            insert: tok.encode(),
                            label_highlights: hl,
                            detail_highlights: vec![],
                            fragment_id: None,
                            pinned: false,
                            commit: None,
                        },
                    });
                }
            }
        }
        Kind::Commit => {
            for idx in &ctx.indexes {
                for c in &idx.commits {
                    let Some((by_sha, label_hl, detail_hl)) = match_commit(q, c) else { continue };
                    let tier = if by_sha { 2 } else { 1 };
                    let tok = RefToken::new(RefKind::Commit, &idx.repo, &c.sha, &c.short);
                    out.push(Scored {
                        recent: recent_of(RefKind::Commit, &idx.repo, &c.sha),
                        tier,
                        score: 0,
                        time: c.time,
                        cand: Candidate {
                            kind,
                            section: if q.is_empty() { "コミット".into() } else { "コミット（メッセージで一致）".into() },
                            label: c.short.clone(),
                            detail: Some(c.subject.clone()),
                            repo: Some(idx.repo.clone()),
                            time: Some(c.time),
                            insert: tok.encode(),
                            label_highlights: label_hl,
                            detail_highlights: detail_hl,
                            fragment_id: None,
                            pinned: false,
                            commit: None,
                        },
                    });
                    if q.is_empty() && out.len() >= limit * 4 {
                        break;
                    }
                }
            }
        }
        Kind::File => {
            let mut hits: Vec<(i64, &str, &str, Vec<usize>)> = vec![];
            for idx in &ctx.indexes {
                for f in &idx.files {
                    if let Some((s, p)) = fuzzy_match(q, f) {
                        hits.push((s as i64, &idx.repo, f, p));
                    }
                }
            }
            // 上位だけに絞ってから、最近使ったもの・ラベル計算をする
            hits.sort_by(|a, b| b.0.cmp(&a.0).then(a.2.len().cmp(&b.2.len())));
            let recent_files: Vec<_> = hits
                .iter()
                .filter(|h| recent_of(RefKind::File, h.1, h.2) > 0)
                .cloned()
                .collect();
            hits.truncate(limit * 3);
            for h in recent_files {
                if !hits.iter().any(|x| x.1 == h.1 && x.2 == h.2) {
                    hits.push(h);
                }
            }
            let all: Vec<&str> = ctx.indexes.iter().flat_map(|i| i.files.iter().map(String::as_str)).collect();
            for (score, repo, path, pos) in hits {
                let label = minimal_file_label(path, &all);
                let offset = path.chars().count() - label.chars().count();
                let label_hl: Vec<usize> = pos.iter().filter(|p| **p >= offset).map(|p| p - offset).collect();
                let tok = RefToken::new(RefKind::File, repo, path, &label);
                out.push(Scored {
                    recent: recent_of(RefKind::File, repo, path),
                    tier: 0,
                    score,
                    time: 0,
                    cand: Candidate {
                        kind,
                        section: kind.section().into(),
                        label,
                        detail: Some(path.to_string()),
                        repo: Some(repo.to_string()),
                        time: None,
                        insert: tok.encode(),
                        label_highlights: positions_to_ranges(&label_hl),
                        detail_highlights: positions_to_ranges(&pos),
                        fragment_id: None,
                        pinned: false,
                        commit: None,
                    },
                });
            }
        }
        Kind::Skill => {
            let repo_skills = ctx.indexes.iter().flat_map(|i| i.skills.iter());
            let mut seen = std::collections::HashSet::new();
            for s in repo_skills.chain(ctx.local_skills.iter()) {
                if !seen.insert((s.repo.clone(), s.name.clone())) {
                    continue;
                }
                // `@s /rev` のように先頭に `/` を付けて探してもよい
                let Some((score, pos)) = fuzzy_match(q.trim_start_matches('/'), &s.name) else { continue };
                // スラッシュを付けて送る：Claude Code・Cursor で呼び出す書き方そのまま
                let label = format!("/{}", s.name);
                let tok = RefToken::new(RefKind::Skill, &s.repo, &s.name, &label);
                let pos: Vec<usize> = pos.iter().map(|p| p + 1).collect();
                out.push(Scored {
                    recent: recent_of(RefKind::Skill, &s.repo, &s.name),
                    tier: 0,
                    score: score as i64,
                    time: 0,
                    cand: Candidate {
                        kind,
                        section: kind.section().into(),
                        label,
                        detail: s.description.clone().or_else(|| Some(s.path.clone())),
                        repo: (!s.repo.is_empty()).then(|| s.repo.clone()),
                        time: None,
                        insert: tok.encode(),
                        label_highlights: positions_to_ranges(&pos),
                        detail_highlights: vec![],
                        fragment_id: None,
                        pinned: false,
                        commit: None,
                    },
                });
            }
        }
        Kind::Fragment => {
            for f in ctx.fragments {
                if q.is_empty() && f.status == Status::Archived {
                    continue;
                }
                let text = fragment_search_text(f, &ctx.indexes);
                if substring_terms(q, &text).is_none() {
                    continue;
                }
                let section = if f.status == Status::Archived { "断片（アーカイブ）" } else { "断片" };
                let mut cand = fragment_candidate(f, section, &ctx.indexes);
                cand.label_highlights = substring_terms(q, &cand.label).unwrap_or_default();
                out.push(Scored {
                    recent: f.last_used_at.unwrap_or(0),
                    tier: (f.status == Status::Active) as i64 * 2 + f.pinned as i64,
                    score: 0,
                    time: f.updated_at,
                    cand,
                });
            }
            out.sort_by(|a, b| b.tier.cmp(&a.tier).then(b.recent.cmp(&a.recent)).then(b.time.cmp(&a.time)));
            return out.into_iter().take(limit).map(|s| s.cand).collect();
        }
    }
    sort_scored(&mut out);
    out.into_iter().take(limit).map(|s| s.cand).collect()
}

fn is_sha_query(q: &str) -> bool {
    q.len() >= 4 && !q.contains(' ') && q.chars().all(|c| c.is_ascii_hexdigit())
}

type Ranges = Vec<[usize; 2]>;

/// コミットの一致判定。`(SHA で一致したか, ラベルの強調, メッセージの強調)`
fn match_commit(q: &str, c: &crate::git::Commit) -> Option<(bool, Ranges, Ranges)> {
    if is_sha_query(q) && c.sha.starts_with(&q.to_lowercase()) {
        Some((true, vec![[0, q.len().min(c.short.len())]], vec![]))
    } else {
        substring_terms(q, &c.subject).map(|r| (false, vec![], r))
    }
}

/// 一致したコミット（`matched`）だけを残したときの親。間の一致しないコミットをたどって、
/// 一致したコミットに行き当たったところで止める。
fn rewritten_parents(idx: &RepoIndex, pos: usize, matched: &[bool]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut seen: HashSet<usize> = HashSet::new();
    for p in &idx.commits[pos].parents {
        let Some(start) = idx.commit_pos(p) else { continue };
        let mut queue = VecDeque::from([start]);
        while let Some(i) = queue.pop_front() {
            if !seen.insert(i) {
                continue;
            }
            if matched[i] {
                let sha = &idx.commits[i].sha;
                if !out.contains(sha) {
                    out.push(sha.clone());
                }
                continue;
            }
            queue.extend(idx.commits[i].parents.iter().filter_map(|p| idx.commit_pos(p)));
        }
    }
    out
}

/// `@c`：リポジトリごとに、履歴の順でツリー表示用の候補を返す。
fn commit_graph(ctx: &CompleteContext, query: &str, limit: usize) -> Vec<Candidate> {
    let q = query.trim();
    let mut out = vec![];
    for idx in &ctx.indexes {
        let mut section = if q.is_empty() { "コミット".to_string() } else { "コミット（メッセージで一致）".to_string() };
        if ctx.indexes.len() > 1 {
            section = format!("{section} · {}", idx.repo);
        }
        // 絞り込んだときは、親の置き換えのために一致するものを全部調べる
        let mut matched = vec![false; if q.is_empty() { 0 } else { idx.commits.len() }];
        let mut hits = vec![];
        for (i, c) in idx.commits.iter().enumerate() {
            if q.is_empty() {
                if hits.len() >= limit {
                    break;
                }
                hits.push((i, vec![], vec![]));
            } else if let Some((_, l, d)) = match_commit(q, c) {
                matched[i] = true;
                if hits.len() < limit {
                    hits.push((i, l, d));
                }
            }
        }
        for (i, label_hl, detail_hl) in hits {
            let c = &idx.commits[i];
            let parents = if q.is_empty() { c.parents.clone() } else { rewritten_parents(idx, i, &matched) };
            let tok = RefToken::new(RefKind::Commit, &idx.repo, &c.sha, &c.short);
            out.push(Candidate {
                kind: Kind::Commit,
                section: section.clone(),
                label: c.short.clone(),
                detail: Some(c.subject.clone()),
                repo: Some(idx.repo.clone()),
                time: Some(c.time),
                insert: tok.encode(),
                label_highlights: label_hl,
                detail_highlights: detail_hl,
                fragment_id: None,
                pinned: false,
                commit: Some(CommitNode { sha: c.sha.clone(), parents, refs: c.refs.clone() }),
            });
        }
    }
    out
}

/// `@` 補完の候補を返す。`kind` が `None` なら全種類から少しずつ出す。
pub fn complete(ctx: &CompleteContext, kind: Option<Kind>, query: &str, limit: usize) -> Vec<Candidate> {
    let recent: HashMap<RefKey, i64> = ctx
        .recent_refs
        .iter()
        .flat_map(|(tok, t)| parse_tokens(tok).into_iter().map(move |(_, r)| ((r.kind, r.repo, r.value), *t)))
        .collect();
    let q = query.trim();
    let mut out: Vec<Candidate> = vec![];

    // 1. ピン留めした断片（種類で絞っているときは、その種類の参照を含むもの）
    if kind != Some(Kind::Fragment) {
        for f in ctx.fragments.iter().filter(|f| f.pinned && f.status == Status::Active) {
            if let Some(rk) = kind.and_then(Kind::ref_kind) {
                if !parse_tokens(&f.body).iter().any(|(_, t)| t.kind == rk) {
                    continue;
                }
            }
            if let Some(hl) = substring_terms(q, &fragment_search_text(f, &ctx.indexes)) {
                let mut c = fragment_candidate(f, "断片（ピン留め）", &ctx.indexes);
                let _ = hl;
                c.label_highlights = substring_terms(q, &c.label).unwrap_or_default();
                // 参照1つだけの断片は参照そのものとして見せる
                if let [(_, t)] = parse_tokens(f.body.trim()).as_slice() {
                    if t.encode() == f.body.trim() {
                        c.detail = Some(c.label.clone());
                        c.label = t.label.clone();
                        c.repo = (!t.repo.is_empty()).then(|| t.repo.clone());
                        c.label_highlights = vec![];
                    }
                }
                out.push(c);
            }
            if out.len() >= 3 {
                break;
            }
        }
    }

    match kind {
        // ツリーで見せるので多めに出す（一覧はスクロールできる）
        Some(Kind::Commit) => out.extend(commit_graph(ctx, q, limit * 2)),
        Some(k) => out.extend(search_kind(ctx, k, q, &recent, limit)),
        None => {
            if q.is_empty() {
                // 最近使った参照
                for (tok, _) in ctx.recent_refs.iter().take(5) {
                    for (_, r) in parse_tokens(tok) {
                        let k = match r.kind {
                            RefKind::Branch => Kind::Branch,
                            RefKind::Commit => Kind::Commit,
                            RefKind::File => Kind::File,
                            RefKind::Skill => Kind::Skill,
                        };
                        let detail = match r.kind {
                            RefKind::Commit => ctx
                                .indexes
                                .iter()
                                .find(|i| i.repo == r.repo)
                                .and_then(|i| i.commit_by_sha(&r.value))
                                .map(|c| c.subject.clone()),
                            RefKind::File => Some(r.value.clone()),
                            _ => None,
                        };
                        out.push(Candidate {
                            kind: k,
                            section: "最近使ったもの".into(),
                            label: r.label.clone(),
                            detail,
                            repo: (!r.repo.is_empty()).then(|| r.repo.clone()),
                            time: None,
                            insert: tok.clone(),
                            label_highlights: vec![],
                            detail_highlights: vec![],
                            fragment_id: None,
                            pinned: false,
                            commit: None,
                        });
                    }
                }
            }
            let per = if q.is_empty() { 3 } else { 4 };
            for k in [Kind::Branch, Kind::Commit, Kind::File, Kind::Skill, Kind::Fragment] {
                for c in search_kind(ctx, k, q, &recent, per) {
                    if !out.iter().any(|o| o.insert == c.insert) {
                        out.push(c);
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::{Branch, Commit};

    fn index() -> RepoIndex {
        RepoIndex {
            repo: "api".into(),
            source: "/x/api".into(),
            branches: vec![
                Branch { name: "main".into(), time: 300 },
                Branch { name: "feature/login".into(), time: 200 },
                Branch { name: "feature/logout".into(), time: 100 },
            ],
            commits: vec![
                Commit { sha: "a1b2c3d4".into(), short: "a1b2c3d".into(), time: 50, subject: "リトライ回数を設定で変更可能に".into(), parents: vec!["9f8e7d6c".into()], refs: vec!["main".into()] },
                Commit { sha: "9f8e7d6c".into(), short: "9f8e7d6".into(), time: 40, subject: "決済APIのリトライ時に冪等キーを付与".into(), parents: vec!["00000000".into()], refs: vec![] },
                Commit { sha: "00000000".into(), short: "0000000".into(), time: 30, subject: "初期コミット".into(), ..Default::default() },
            ],
            files: vec!["src/lib/auth.ts".into(), "test/lib/auth.ts".into(), "src/retry.ts".into()],
            skills: vec![Skill { name: "review".into(), repo: "api".into(), path: ".claude/skills/review/SKILL.md".into(), description: None }],
            indexed_at: 0,
            ..Default::default()
        }
    }

    fn ctx<'a>(idx: &'a RepoIndex, frags: &'a [Fragment], recent: &'a [(String, i64)]) -> CompleteContext<'a> {
        CompleteContext { indexes: vec![idx], local_skills: &[], fragments: frags, recent_refs: recent }
    }

    #[test]
    fn commits_by_message_newest_first() {
        let idx = index();
        let r = complete(&ctx(&idx, &[], &[]), Some(Kind::Commit), "リトライ", 10);
        assert_eq!(r.iter().map(|c| c.label.as_str()).collect::<Vec<_>>(), vec!["a1b2c3d", "9f8e7d6"]);
        assert_eq!(r[0].detail_highlights, vec![[0, 4]]);
        let tok = &parse_tokens(&r[0].insert)[0].1;
        assert_eq!((tok.kind, tok.value.as_str(), tok.label.as_str()), (RefKind::Commit, "a1b2c3d4", "a1b2c3d"));
        // SHA の前方一致
        let r = complete(&ctx(&idx, &[], &[]), Some(Kind::Commit), "9f8e", 10);
        assert_eq!(r[0].label, "9f8e7d6");
    }

    #[test]
    fn commit_graph_rewrites_parents_to_matching_ancestors() {
        //   m     マージ（リトライ）
        //   |\
        //   | b   ブランチ側（ログイン）
        //   a |   本流（リトライ）
        //   |/
        //   x     分岐元（リトライ）
        let c = |sha: &str, parents: &[&str], subject: &str| Commit {
            sha: sha.into(),
            short: sha[..4].into(),
            time: 0,
            subject: subject.into(),
            parents: parents.iter().map(|p| p.to_string()).collect(),
            refs: vec![],
        };
        let idx = RepoIndex {
            repo: "api".into(),
            commits: vec![
                c("mmmm1", &["aaaa1", "bbbb1"], "リトライをマージ"),
                c("bbbb1", &["xxxx1"], "ログイン画面"),
                c("aaaa1", &["xxxx1"], "リトライ回数"),
                c("xxxx1", &[], "リトライの土台"),
            ],
            ..Default::default()
        };
        let parents = |r: &[Candidate]| -> Vec<(String, Vec<String>)> {
            r.iter().map(|c| { let n = c.commit.clone().unwrap(); (n.sha, n.parents) }).collect()
        };
        // 絞り込みなし：親はそのまま、履歴の順
        let r = complete(&ctx(&idx, &[], &[]), Some(Kind::Commit), "", 10);
        assert_eq!(r.iter().map(|c| c.label.as_str()).collect::<Vec<_>>(), vec!["mmmm", "bbbb", "aaaa", "xxxx"]);
        assert_eq!(parents(&r)[0].1, vec!["aaaa1", "bbbb1"]);
        // 絞り込み：一致しない b を飛ばして x につなぐ
        let r = complete(&ctx(&idx, &[], &[]), Some(Kind::Commit), "リトライ", 10);
        assert_eq!(
            parents(&r),
            vec![
                ("mmmm1".into(), vec!["aaaa1".into(), "xxxx1".into()]),
                ("aaaa1".into(), vec!["xxxx1".into()]),
                ("xxxx1".into(), vec![]),
            ]
        );
        // 表示しきれない祖先にもつなぐ（線が下に抜ける）
        let r = complete(&ctx(&idx, &[], &[]), Some(Kind::Commit), "リトライ", 1);
        assert_eq!(r.len(), 2);
        assert_eq!(parents(&r)[0].1, vec!["aaaa1", "xxxx1"]);
    }

    #[test]
    fn branches_newest_first_and_recent_on_top() {
        let idx = index();
        let r = complete(&ctx(&idx, &[], &[]), Some(Kind::Branch), "feat", 10);
        assert_eq!(r.iter().map(|c| c.label.as_str()).collect::<Vec<_>>(), vec!["feature/login", "feature/logout"]);
        let recent = vec![(RefToken::new(RefKind::Branch, "api", "feature/logout", "feature/logout").encode(), 1)];
        let r = complete(&ctx(&idx, &[], &recent), Some(Kind::Branch), "feat", 10);
        assert_eq!(r[0].label, "feature/logout");
    }

    #[test]
    fn files_get_minimal_unique_label() {
        let idx = index();
        let r = complete(&ctx(&idx, &[], &[]), Some(Kind::File), "auth", 10);
        let labels: Vec<_> = r.iter().map(|c| c.label.as_str()).collect();
        assert!(labels.contains(&"src/lib/auth.ts") && labels.contains(&"test/lib/auth.ts"), "{labels:?}");
        let r = complete(&ctx(&idx, &[], &[]), Some(Kind::File), "retry", 10);
        assert_eq!(r[0].label, "retry.ts");
        assert_eq!(r[0].detail.as_deref(), Some("src/retry.ts"));
    }

    #[test]
    fn minimal_label_cases() {
        let all = ["a/b/x.ts", "c/b/x.ts", "d/y.ts", "x.ts"];
        assert_eq!(minimal_file_label("d/y.ts", &all), "y.ts");
        assert_eq!(minimal_file_label("a/b/x.ts", &all), "a/b/x.ts");
        assert_eq!(minimal_file_label("x.ts", &all), "x.ts");
    }

    #[test]
    fn pinned_fragments_first_and_fragment_search() {
        let idx = index();
        let s = crate::Store::open_in_memory().unwrap();
        let tok = RefToken::new(RefKind::Commit, "api", "a1b2c3d4", "a1b2c3d").encode();
        let pinned = s.create_fragment("ws", &tok).unwrap();
        s.set_pinned(&pinned.id, true).unwrap();
        s.create_fragment("ws", "観点メモ：境界値と異常系も見る").unwrap();
        let archived = s.create_fragment("ws", "古いリトライのメモ").unwrap();
        s.set_status(&archived.id, Status::Archived).unwrap();
        let frags = s.list_fragments("ws", None).unwrap();

        let r = complete(&ctx(&idx, &frags, &[]), Some(Kind::Commit), "リトライ", 10);
        assert_eq!(r[0].section, "断片（ピン留め）");
        assert_eq!(r[0].label, "a1b2c3d");
        assert_eq!(r[1].section, "コミット（メッセージで一致）");

        let r = complete(&ctx(&idx, &frags, &[]), Some(Kind::Fragment), "", 10);
        assert_eq!(r.len(), 2, "アーカイブは空の検索では出さない");
        let r = complete(&ctx(&idx, &frags, &[]), Some(Kind::Fragment), "リトライ", 10);
        assert_eq!(r.len(), 2);
        assert_eq!(r[1].section, "断片（アーカイブ）");
    }

    #[test]
    fn all_kinds_mixed() {
        let idx = index();
        let r = complete(&ctx(&idx, &[], &[]), None, "re", 10);
        let kinds: std::collections::HashSet<_> = r.iter().map(|c| c.kind).collect();
        assert!(kinds.contains(&Kind::File) && kinds.contains(&Kind::Skill), "{kinds:?}");
    }

    #[test]
    fn skills_are_inserted_with_slash() {
        let idx = index();
        for q in ["rev", "/rev"] {
            let r = complete(&ctx(&idx, &[], &[]), Some(Kind::Skill), q, 10);
            assert_eq!(r.len(), 1, "{q}");
            assert_eq!(r[0].label, "/review");
            assert_eq!(r[0].label_highlights, vec![[1, 4]]);
            let tok = parse_tokens(&r[0].insert).remove(0).1;
            assert_eq!((tok.value.as_str(), tok.label.as_str()), ("review", "/review"));
            assert_eq!(render_for_send(&r[0].insert, &RenderMode::Labels), "/review");
        }
    }
}
