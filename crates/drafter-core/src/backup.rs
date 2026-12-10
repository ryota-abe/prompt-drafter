//! データの書き出しと読み込み（別の PC への移行やバックアップ用）。
//!
//! ワークスペース・断片・送信履歴を 1 つの JSON にまとめる。読み込みは置き換えではなく統合で、
//! 既存のデータは消さない。
//!
//! - ワークスペース：同じ ID がなければ追加する。あれば手元のものを残す
//!   （リポジトリのローカルパスは PC ごとに違うことがあるため上書きしない）。
//! - 断片：同じ ID がなければ追加する。あれば更新時刻が新しい方を残す。
//! - 送信履歴：同じもの（断片・送信先・本文・時刻が一致）がなければ追加する。
//! - 添付した画像（版 2 から）：断片を追加・更新したときだけ、その断片の画像をファイルのものに置き換える。
//!   手元の断片の方が新しければ手元の画像を残す。

use crate::attachment::check_image;
use crate::store::{row_to_fragment, Fragment, SendRecord, Store, FRAGMENT_COLS};
use crate::workspace::Workspace;
use crate::now_ms;
use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::path::Path;

/// 書き出したファイルの目印。
pub const EXPORT_FORMAT: &str = "prompt-drafter-export";
/// 書き出し形式の版。読めるのはこの版まで。版 2 で添付した画像を足した。
pub const EXPORT_VERSION: u32 = 2;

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
    #[serde(default)]
    pub attachments: Vec<ExportAttachment>,
}

/// 書き出した画像。中身は base64。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAttachment {
    pub id: String,
    pub fragment_id: String,
    pub position: i64,
    pub mime: String,
    #[serde(default)]
    pub name: Option<String>,
    pub created_at: i64,
    pub data: String,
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
    pub attachments_added: usize,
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
        let mut stmt = self.conn.prepare(
            "SELECT id, fragment_id, position, mime, name, created_at, data FROM attachments
             WHERE fragment_id IN (SELECT id FROM fragments) ORDER BY fragment_id, position, created_at",
        )?;
        let attachments = stmt
            .query_map([], |r| {
                Ok(ExportAttachment {
                    id: r.get(0)?,
                    fragment_id: r.get(1)?,
                    position: r.get(2)?,
                    mime: r.get(3)?,
                    name: r.get(4)?,
                    created_at: r.get(5)?,
                    data: BASE64.encode(r.get::<_, Vec<u8>>(6)?),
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
            attachments,
        })
    }

    /// 書き出したデータを統合する。途中で失敗したら何も変えない。
    pub fn import_all(&mut self, data: &ExportData) -> Result<ImportSummary> {
        let mut sum = ImportSummary::default();
        // 中身を先に確かめる（壊れた画像があれば何も変えずにやめる）
        let mut images = Vec::with_capacity(data.attachments.len());
        for a in &data.attachments {
            let bytes = BASE64.decode(a.data.trim()).context("画像の中身が正しくありません")?;
            let mime = check_image(&bytes)?;
            images.push((a, mime, bytes));
        }
        // 追加・更新した断片（画像をファイルのものに置き換える）
        let mut taken: std::collections::HashSet<&str> = std::collections::HashSet::new();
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
                        &format!("INSERT INTO fragments({FRAGMENT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"),
                        values,
                    )?;
                    sum.fragments_added += 1;
                    taken.insert(&f.id);
                }
                Some(t) if f.updated_at > t => {
                    tx.execute(
                        "UPDATE fragments SET workspace_id = ?2, body = ?3, status = ?4, pinned = ?5,
                         created_at = ?6, updated_at = ?7, last_used_at = ?8, last_sent_at = ?9, last_sent_to = ?10
                         WHERE id = ?1",
                        values,
                    )?;
                    sum.fragments_updated += 1;
                    taken.insert(&f.id);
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

        for id in &taken {
            tx.execute("DELETE FROM attachments WHERE fragment_id = ?1", [id])?;
        }
        for (a, mime, bytes) in &images {
            if !taken.contains(a.fragment_id.as_str()) {
                continue;
            }
            // 同じ ID の画像が別の断片に残っていても、ファイルの断片の方に付け替える
            tx.execute(
                "INSERT OR REPLACE INTO attachments(id, fragment_id, position, mime, name, data, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![a.id, a.fragment_id, a.position, mime, a.name, bytes, a.created_at],
            )?;
            sum.attachments_added += 1;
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
        let a = s.create_fragment(&ws.id, "A\n本文A").unwrap();
        s.set_pinned(&a.id, true).unwrap();
        let b = s.create_fragment(&ws.id, "本文B").unwrap();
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
        let a = data.fragments.iter().find(|f| f.body.starts_with("A\n")).unwrap();
        let b = data.fragments.iter().find(|f| f.body == "本文B").unwrap();
        let mut edited = a.clone();
        edited.body = "手元で編集".into();
        edited.updated_at = a.updated_at + 1000;
        let mut stale = data.clone();
        stale.fragments = vec![a.clone()];
        dst.import_all(&ExportData { fragments: vec![edited.clone()], ..data.clone() }).unwrap();
        let mine = dst.create_fragment(&ws.id, "手元だけ").unwrap();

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

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n0000";
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0];

    #[test]
    fn roundtrips_attachments_and_keeps_newer_side() {
        let (src, ws) = sample();
        let a = src.list_fragments(&ws.id, Some(Status::Active)).unwrap().remove(0);
        src.add_attachment(&a.id, Some("shot.png"), PNG).unwrap();
        src.add_attachment(&a.id, None, JPEG).unwrap();
        let data = src.export_all().unwrap();
        assert_eq!(data.version, 2);
        assert_eq!(data.attachments.len(), 2);

        let mut dst = Store::open_in_memory().unwrap();
        let json = data.to_json().unwrap();
        let sum = dst.import_all(&ExportData::from_json(&json).unwrap()).unwrap();
        assert_eq!(sum.attachments_added, 2);
        let got = dst.attachments(&a.id).unwrap();
        assert_eq!(got, src.attachments(&a.id).unwrap());
        assert_eq!(dst.attachment_data(&got[1].id).unwrap().1, JPEG);

        // 同じファイルをもう一度読み込んでも増えない
        let again = dst.import_all(&ExportData::from_json(&json).unwrap()).unwrap();
        assert_eq!(again.attachments_added, 0);
        assert_eq!(dst.attachments(&a.id).unwrap().len(), 2);

        // 手元で画像を外すと手元の方が新しくなり、古いファイルを読んでも戻らない
        dst.remove_attachment(&got[0].id).unwrap();
        dst.import_all(&data).unwrap();
        assert_eq!(dst.attachments(&a.id).unwrap().len(), 1);

        // 相手側で画像を足した（相手の方が新しい）なら、相手の画像に置き換える
        std::thread::sleep(std::time::Duration::from_millis(5));
        src.add_attachment(&a.id, None, PNG).unwrap();
        let sum = dst.import_all(&src.export_all().unwrap()).unwrap();
        assert_eq!((sum.fragments_updated, sum.attachments_added), (1, 3));
        assert_eq!(dst.attachments(&a.id).unwrap(), src.attachments(&a.id).unwrap());
    }

    #[test]
    fn rejects_broken_attachment_without_changes() {
        let (src, ws) = sample();
        let a = src.list_fragments(&ws.id, Some(Status::Active)).unwrap().remove(0);
        src.add_attachment(&a.id, None, PNG).unwrap();
        let mut data = src.export_all().unwrap();
        data.attachments[0].data = "!!!".into();
        let mut dst = Store::open_in_memory().unwrap();
        assert!(dst.import_all(&data).is_err());
        assert!(dst.list_workspaces().unwrap().is_empty());
    }

    #[test]
    fn reads_version_1_files() {
        let v1 = format!(
            r#"{{"format":"{EXPORT_FORMAT}","version":1,"exportedAt":0,"fragments":[{{"id":"f","workspaceId":"w","body":"b","status":"active","pinned":false,"createdAt":1,"updatedAt":1,"lastUsedAt":null,"lastSentAt":null,"lastSentTo":null}}]}}"#
        );
        let mut dst = Store::open_in_memory().unwrap();
        let sum = dst.import_all(&ExportData::from_json(&v1).unwrap()).unwrap();
        assert_eq!((sum.fragments_added, sum.attachments_added), (1, 0));
    }
}
