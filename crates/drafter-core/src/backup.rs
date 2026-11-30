//! データの書き出しと読み込み（別の PC への移行やバックアップ用）。
//!
//! ワークスペース・断片・送信履歴を 1 つの JSON にまとめる。読み込みは置き換えではなく統合で、
//! 既存のデータは消さない。
//!
//! - ワークスペース：同じ ID がなければ追加する。あれば手元のものを残す
//!   （リポジトリのローカルパスは PC ごとに違うことがあるため上書きしない）。
//! - 断片：同じ ID がなければ追加する。あれば更新時刻が新しい方を残す。
//! - 送信履歴：同じもの（断片・送信先・本文・時刻が一致）がなければ追加する。

use crate::store::{row_to_fragment, Fragment, SendRecord, Store, FRAGMENT_COLS};
use crate::workspace::Workspace;
use crate::now_ms;
use anyhow::{bail, Context, Result};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::path::Path;

/// 書き出したファイルの目印。
pub const EXPORT_FORMAT: &str = "prompt-drafter-export";
/// 書き出し形式の版。読めるのはこの版まで。
pub const EXPORT_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportData {
    pub format: String,
    pub version: u32,
    pub exported_at: i64,
    #[serde(default)]
    pub workspaces: Vec<Workspace>,
    #[serde(default)]
    pub fragments: Vec<Fragment>,
    #[serde(default)]
    pub sends: Vec<SendRecord>,
}

/// 読み込みの結果（件数）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub workspaces_added: usize,
    pub workspaces_skipped: usize,
    pub fragments_added: usize,
    pub fragments_updated: usize,
    pub fragments_skipped: usize,
    pub sends_added: usize,
}

impl ExportData {
    pub fn to_json(&self) -> Result<String> {
        Ok(serde_json::to_string_pretty(self)?)
    }

    pub fn from_json(text: &str) -> Result<Self> {
        let value: serde_json::Value =
            serde_json::from_str(text.trim_start_matches('\u{feff}')).context("JSON として読めませんでした")?;
        if value.get("format").and_then(|f| f.as_str()) != Some(EXPORT_FORMAT) {
            bail!("プロンプト下書きツールの書き出しファイルではありません");
        }
        let version = value.get("version").and_then(|v| v.as_u64()).unwrap_or(0);
        if version == 0 || version > EXPORT_VERSION as u64 {
            bail!("対応していない版のファイルです（版 {version}）。アプリを更新してください");
        }
        serde_json::from_value(value).context("書き出しファイルの中身が正しくありません")
    }
}

impl Store {
    /// すべてのデータを書き出す。
    pub fn export_all(&self) -> Result<ExportData> {
        let workspaces = self.list_workspaces()?;
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {FRAGMENT_COLS} FROM fragments ORDER BY created_at, id"))?;
        let fragments = stmt
            .query_map([], row_to_fragment)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut stmt = self.conn.prepare(
            "SELECT fragment_id, workspace_id, destination, text, sent_at FROM sends ORDER BY sent_at, id",
        )?;
        let sends = stmt
            .query_map([], |r| {
                Ok(SendRecord {
                    fragment_id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    destination: r.get(2)?,
                    text: r.get(3)?,
                    sent_at: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(ExportData {
            format: EXPORT_FORMAT.to_string(),
            version: EXPORT_VERSION,
            exported_at: now_ms(),
            workspaces,
            fragments,
            sends,
        })
    }

    /// 書き出したデータを統合する。途中で失敗したら何も変えない。
    pub fn import_all(&mut self, data: &ExportData) -> Result<ImportSummary> {
        let mut sum = ImportSummary::default();
        let tx = self.conn.transaction()?;
        let now = now_ms();

        for ws in &data.workspaces {
            let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM workspaces WHERE id = ?1)", [&ws.id], |r| r.get(0))?;
            if exists {
                sum.workspaces_skipped += 1;
                continue;
            }
            tx.execute(
                "INSERT INTO workspaces(id, name, data, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![ws.id, ws.name, serde_json::to_string(ws)?, now],
            )?;
            sum.workspaces_added += 1;
        }

        for f in &data.fragments {
            let local: Option<i64> = tx
                .query_row("SELECT updated_at FROM fragments WHERE id = ?1", [&f.id], |r| r.get(0))
                .ok();
            let values = params![
                f.id,
                f.workspace_id,
                f.title,
                f.body,
                f.status.as_str(),
                f.pinned as i64,
                f.created_at,
                f.updated_at,
                f.last_used_at,
                f.last_sent_at,
                f.last_sent_to
            ];
            match local {
                None => {
                    tx.execute(
                        &format!("INSERT INTO fragments({FRAGMENT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"),
                        values,
                    )?;
                    sum.fragments_added += 1;
                }
                Some(t) if f.updated_at > t => {
                    tx.execute(
                        "UPDATE fragments SET workspace_id = ?2, title = ?3, body = ?4, status = ?5, pinned = ?6,
                         created_at = ?7, updated_at = ?8, last_used_at = ?9, last_sent_at = ?10, last_sent_to = ?11
                         WHERE id = ?1",
                        values,
                    )?;
                    sum.fragments_updated += 1;
                }
                Some(_) => sum.fragments_skipped += 1,
            }
        }

        for s in &data.sends {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sends WHERE fragment_id = ?1 AND destination = ?2 AND text = ?3 AND sent_at = ?4)",
                params![s.fragment_id, s.destination, s.text, s.sent_at],
                |r| r.get(0),
            )?;
            if exists {
                continue;
            }
            tx.execute(
                "INSERT INTO sends(fragment_id, workspace_id, destination, text, sent_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![s.fragment_id, s.workspace_id, s.destination, s.text, s.sent_at],
            )?;
            sum.sends_added += 1;
        }

        tx.commit()?;
        Ok(sum)
    }

    /// すべてのデータをファイルに書き出す。
    pub fn export_to_file(&self, path: &Path) -> Result<ExportData> {
        let data = self.export_all()?;
        std::fs::write(path, data.to_json()?).with_context(|| format!("{} に書き込めませんでした", path.display()))?;
        Ok(data)
    }

    /// ファイルから読み込んで統合する。
    pub fn import_from_file(&mut self, path: &Path) -> Result<ImportSummary> {
        let text = std::fs::read_to_string(path).with_context(|| format!("{} を読めませんでした", path.display()))?;
        self.import_all(&ExportData::from_json(&text)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Status;
    use crate::RepoSpec;

    fn sample() -> (Store, Workspace) {
        let s = Store::open_in_memory().unwrap();
        let mut ws = Workspace::new("決済");
        ws.add_repo(RepoSpec::from_source("/x/api"));
        s.save_workspace(&ws).unwrap();
        let a = s.create_fragment(&ws.id, "本文A", Some("A")).unwrap();
        s.set_pinned(&a.id, true).unwrap();
        let b = s.create_fragment(&ws.id, "本文B", None).unwrap();
        s.record_send(&b.id, "Cursor", "本文B", true).unwrap();
        (s, ws)
    }

    #[test]
    fn roundtrip_into_empty_store() {
        let (src, ws) = sample();
        let json = src.export_all().unwrap().to_json().unwrap();

        let mut dst = Store::open_in_memory().unwrap();
        let sum = dst.import_all(&ExportData::from_json(&json).unwrap()).unwrap();
        assert_eq!(
            sum,
            ImportSummary { workspaces_added: 1, fragments_added: 2, sends_added: 1, ..Default::default() }
        );
        assert_eq!(dst.list_workspaces().unwrap(), vec![ws.clone()]);
        assert_eq!(dst.list_fragments(&ws.id, None).unwrap(), src.list_fragments(&ws.id, None).unwrap());
        assert_eq!(dst.list_sends(None, 10).unwrap(), src.list_sends(None, 10).unwrap());
        let archived = dst.list_fragments(&ws.id, Some(Status::Archived)).unwrap();
        assert_eq!(archived[0].last_sent_to.as_deref(), Some("Cursor"));

        // 同じファイルをもう一度読み込んでも増えない
        let again = dst.import_all(&ExportData::from_json(&json).unwrap()).unwrap();
        assert_eq!(
            again,
            ImportSummary { workspaces_skipped: 1, fragments_skipped: 2, ..Default::default() }
        );
        assert_eq!(dst.list_sends(None, 10).unwrap().len(), 1);
    }

    #[test]
    fn merge_keeps_newer_fragment_and_local_workspace() {
        let (src, ws) = sample();
        let data = src.export_all().unwrap();

        let mut dst = Store::open_in_memory().unwrap();
        dst.import_all(&data).unwrap();
        // 手元でワークスペースのパスを直し、断片を1つ編集し、新しい断片を作る
        let mut local_ws = ws.clone();
        local_ws.repos[0].source = "C:\\src\\api".into();
        dst.save_workspace(&local_ws).unwrap();
        let a = data.fragments.iter().find(|f| f.title.as_deref() == Some("A")).unwrap();
        let b = data.fragments.iter().find(|f| f.title.is_none()).unwrap();
        let mut edited = a.clone();
        edited.body = "手元で編集".into();
        edited.updated_at = a.updated_at + 1000;
        let mut stale = data.clone();
        stale.fragments = vec![a.clone()];
        dst.import_all(&ExportData { fragments: vec![edited.clone()], ..data.clone() }).unwrap();
        let mine = dst.create_fragment(&ws.id, "手元だけ", None).unwrap();

        // 元の（古い）データを読み込んでも、手元の新しい編集とワークスペースは残る
        let sum = dst.import_all(&stale).unwrap();
        assert_eq!(sum.fragments_skipped, 1);
        assert_eq!(dst.get_fragment(&a.id).unwrap().body, "手元で編集");
        assert_eq!(dst.get_workspace(&ws.id).unwrap().unwrap(), local_ws);
        assert!(dst.get_fragment(&mine.id).is_ok());

        // 相手側の方が新しければ上書きする
        let mut newer = b.clone();
        newer.body = "相手側で編集".into();
        newer.updated_at = b.updated_at + 5000;
        let sum = dst.import_all(&ExportData { fragments: vec![newer], ..data }).unwrap();
        assert_eq!(sum.fragments_updated, 1);
        assert_eq!(dst.get_fragment(&b.id).unwrap().body, "相手側で編集");
    }

    #[test]
    fn rejects_foreign_or_newer_files() {
        assert!(ExportData::from_json("{}").is_err());
        assert!(ExportData::from_json("not json").is_err());
        let newer = format!(r#"{{"format":"{EXPORT_FORMAT}","version":{},"exportedAt":0}}"#, EXPORT_VERSION + 1);
        let e = ExportData::from_json(&newer).unwrap_err().to_string();
        assert!(e.contains("対応していない版"), "{e}");
        // 欠けている項目は空として読む
        let minimal = format!("\u{feff}{{\"format\":\"{EXPORT_FORMAT}\",\"version\":1,\"exportedAt\":0}}");
        assert_eq!(ExportData::from_json(&minimal).unwrap().fragments.len(), 0);
    }

    #[test]
    fn file_roundtrip() {
        let (src, ws) = sample();
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("export.json");
        src.export_to_file(&path).unwrap();
        let mut dst = Store::open_in_memory().unwrap();
        let sum = dst.import_from_file(&path).unwrap();
        assert_eq!(sum.fragments_added, 2);
        assert_eq!(dst.list_fragments(&ws.id, None).unwrap().len(), 2);
    }
}
