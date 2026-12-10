//! データの書き出しと読み込み（持ち出し、別の PC への移行、復元）。
//!
//! 断片と添付した画像を 1 つの JSON にまとめる。画像は base64 で入れる。
//! 読み込みは置き換えではなく統合で、手元のデータは消さない。
//!
//! - 断片：同じ ID がなければ追加する。あれば更新時刻が新しい方を残す。
//! - 添付した画像：断片を追加・更新したときだけ、その断片の画像をファイルのものに置き換える。
//!   手元の断片の方が新しければ手元の画像を残す。

use crate::attachment::check_image;
use crate::now_ms;
use crate::store::{row_to_fragment, Fragment, Store, FRAGMENT_COLS};
use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

/// 書き出したファイルの目印。
pub const EXPORT_FORMAT: &str = "prompt-memo-export";
/// 書き出し形式の版。読めるのはこの版まで。
pub const EXPORT_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportData {
    pub format: String,
    pub version: u32,
    pub exported_at: i64,
    #[serde(default)]
    pub fragments: Vec<Fragment>,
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
    pub fragments_added: usize,
    pub fragments_updated: usize,
    pub fragments_skipped: usize,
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
            bail!("プロンプトメモの書き出しファイルではありません");
        }
        let version = value.get("version").and_then(|v| v.as_u64()).unwrap_or(0);
        if version == 0 || version > EXPORT_VERSION as u64 {
            bail!("対応していない版のファイルです（版 {version}）。新しいバージョンのアプリで読み込んでください");
        }
        serde_json::from_value(value).context("書き出しファイルの中身が正しくありません")
    }
}

impl Store {
    /// すべてのデータを書き出す。
    pub fn export_all(&self) -> Result<ExportData> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {FRAGMENT_COLS} FROM fragments ORDER BY created_at, id"))?;
        let fragments = stmt
            .query_map([], row_to_fragment)?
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
            fragments,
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
        let mut taken: HashSet<&str> = HashSet::new();
        let tx = self.conn.transaction()?;

        for f in &data.fragments {
            let local: Option<i64> = tx
                .query_row("SELECT updated_at FROM fragments WHERE id = ?1", [&f.id], |r| r.get(0))
                .ok();
            let values = params![f.id, f.body, f.status.as_str(), f.created_at, f.updated_at];
            match local {
                None => {
                    tx.execute(&format!("INSERT INTO fragments({FRAGMENT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5)"), values)?;
                    sum.fragments_added += 1;
                    taken.insert(&f.id);
                }
                Some(t) if f.updated_at > t => {
                    tx.execute(
                        "UPDATE fragments SET body = ?2, status = ?3, created_at = ?4, updated_at = ?5 WHERE id = ?1",
                        values,
                    )?;
                    sum.fragments_updated += 1;
                    taken.insert(&f.id);
                }
                Some(_) => sum.fragments_skipped += 1,
            }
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

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n0000";
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0];

    fn sample() -> Store {
        let s = Store::open_in_memory().unwrap();
        s.create_fragment("A\n本文A").unwrap();
        let b = s.create_fragment("本文B").unwrap();
        s.set_status(&b.id, Status::Archived).unwrap();
        s
    }

    #[test]
    fn roundtrip_into_empty_store() {
        let src = sample();
        let json = src.export_all().unwrap().to_json().unwrap();

        let mut dst = Store::open_in_memory().unwrap();
        let sum = dst.import_all(&ExportData::from_json(&json).unwrap()).unwrap();
        assert_eq!(sum, ImportSummary { fragments_added: 2, ..Default::default() });
        assert_eq!(dst.list_fragments().unwrap(), src.list_fragments().unwrap());

        // 同じファイルをもう一度読み込んでも増えない
        let again = dst.import_all(&ExportData::from_json(&json).unwrap()).unwrap();
        assert_eq!(again, ImportSummary { fragments_skipped: 2, ..Default::default() });
    }

    #[test]
    fn merge_keeps_newer_side() {
        let src = sample();
        let data = src.export_all().unwrap();
        let mut dst = Store::open_in_memory().unwrap();
        dst.import_all(&data).unwrap();

        let a = data.fragments.iter().find(|f| f.body.starts_with("A\n")).unwrap();
        let b = data.fragments.iter().find(|f| f.body == "本文B").unwrap();
        // 手元で編集し、新しい断片を作る
        dst.update_body(&a.id, "手元で編集").unwrap();
        let mine = dst.create_fragment("手元だけ").unwrap();

        // 元の（古い）データを読み込んでも、手元の新しい編集は残る
        let sum = dst.import_all(&data).unwrap();
        assert_eq!(sum.fragments_skipped, 2);
        assert_eq!(dst.get_fragment(&a.id).unwrap().body, "手元で編集");
        assert!(dst.get_fragment(&mine.id).is_ok());

        // 相手側の方が新しければ上書きする
        let mut newer = b.clone();
        newer.body = "相手側で編集".into();
        newer.status = Status::Active;
        newer.updated_at = b.updated_at + 5000;
        let sum = dst.import_all(&ExportData { fragments: vec![newer], ..data }).unwrap();
        assert_eq!(sum.fragments_updated, 1);
        let got = dst.get_fragment(&b.id).unwrap();
        assert_eq!((got.body.as_str(), got.status), ("相手側で編集", Status::Active));
    }

    #[test]
    fn rejects_foreign_or_newer_files() {
        assert!(ExportData::from_json("{}").is_err());
        assert!(ExportData::from_json("not json").is_err());
        // 前のアプリ（プロンプト下書きツール）の書き出しは読まない
        let old = r#"{"format":"prompt-drafter-export","version":2,"exportedAt":0}"#;
        assert!(ExportData::from_json(old).unwrap_err().to_string().contains("書き出しファイルではありません"));
        let newer = format!(r#"{{"format":"{EXPORT_FORMAT}","version":{},"exportedAt":0}}"#, EXPORT_VERSION + 1);
        let e = ExportData::from_json(&newer).unwrap_err().to_string();
        assert!(e.contains("対応していない版"), "{e}");
        // 欠けている項目は空として読む
        let minimal = format!("\u{feff}{{\"format\":\"{EXPORT_FORMAT}\",\"version\":1,\"exportedAt\":0}}");
        assert_eq!(ExportData::from_json(&minimal).unwrap().fragments.len(), 0);
    }

    #[test]
    fn file_roundtrip() {
        let src = sample();
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("export.json");
        src.export_to_file(&path).unwrap();
        let mut dst = Store::open_in_memory().unwrap();
        let sum = dst.import_from_file(&path).unwrap();
        assert_eq!(sum.fragments_added, 2);
        assert_eq!(dst.list_fragments().unwrap().len(), 2);
    }

    #[test]
    fn roundtrips_attachments_and_keeps_newer_side() {
        let src = sample();
        let a = src.list_fragments().unwrap().into_iter().find(|f| f.status == Status::Active).unwrap();
        src.add_attachment(&a.id, Some("shot.png"), PNG).unwrap();
        src.add_attachment(&a.id, None, JPEG).unwrap();
        let data = src.export_all().unwrap();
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
        let src = sample();
        let a = src.list_fragments().unwrap().remove(0);
        src.add_attachment(&a.id, None, PNG).unwrap();
        let mut data = src.export_all().unwrap();
        data.attachments[0].data = "!!!".into();
        let mut dst = Store::open_in_memory().unwrap();
        assert!(dst.import_all(&data).is_err());
        assert!(dst.list_fragments().unwrap().is_empty());
    }
}
