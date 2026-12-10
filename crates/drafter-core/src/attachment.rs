//! 断片に添付した画像（docs/image-attachments.md）。
//!
//! 画像は本文の中ではなく、断片ごとの添付の一覧として `attachments` テーブルに BLOB で持つ。

use crate::now_ms;
use crate::store::Store;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// 1 枚の大きさの上限（バイト）
pub const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;
/// 1 つの断片に添付できる枚数
pub const MAX_ATTACHMENTS: usize = 20;

pub(crate) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    fragment_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    mime TEXT NOT NULL,
    name TEXT,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_fragment ON attachments(fragment_id, position);
"#;

/// 添付した画像（中身を除く）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub fragment_id: String,
    pub position: i64,
    pub mime: String,
    /// 元のファイル名（ドロップしたとき）
    pub name: Option<String>,
    /// 大きさ（バイト）
    pub size: usize,
    pub created_at: i64,
}

/// 中身の先頭のバイトから画像の形式を判定する。対応していない形式なら `None`。
pub fn sniff_image(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// 添付できる画像か確かめ、形式を返す。
pub fn check_image(data: &[u8]) -> Result<&'static str> {
    if data.len() > MAX_ATTACHMENT_BYTES {
        bail!("画像が大きすぎます（{}MB まで）", MAX_ATTACHMENT_BYTES / 1024 / 1024);
    }
    sniff_image(data).ok_or_else(|| anyhow!("PNG・JPEG・GIF・WebP の画像だけ添付できます"))
}

const COLS: &str = "id, fragment_id, position, mime, name, length(data), created_at";

fn row_to_attachment(r: &Row) -> rusqlite::Result<Attachment> {
    Ok(Attachment {
        id: r.get(0)?,
        fragment_id: r.get(1)?,
        position: r.get(2)?,
        mime: r.get(3)?,
        name: r.get(4)?,
        size: r.get::<_, i64>(5)? as usize,
        created_at: r.get(6)?,
    })
}

impl Store {
    /// 断片に画像を添付する。断片の更新時刻を新しくする。
    pub fn add_attachment(&self, fragment_id: &str, name: Option<&str>, data: &[u8]) -> Result<Attachment> {
        let mime = check_image(data)?;
        self.get_fragment(fragment_id)?;
        let (count, last): (i64, Option<i64>) = self.conn.query_row(
            "SELECT COUNT(*), MAX(position) FROM attachments WHERE fragment_id = ?1",
            [fragment_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if count as usize >= MAX_ATTACHMENTS {
            bail!("画像は 1 つの断片に {MAX_ATTACHMENTS} 枚までです");
        }
        let a = Attachment {
            id: uuid::Uuid::new_v4().to_string(),
            fragment_id: fragment_id.to_string(),
            position: last.map_or(0, |p| p + 1),
            mime: mime.to_string(),
            name: name.map(str::trim).filter(|n| !n.is_empty()).map(str::to_string),
            size: data.len(),
            created_at: now_ms(),
        };
        self.conn.execute(
            "INSERT INTO attachments(id, fragment_id, position, mime, name, data, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![a.id, a.fragment_id, a.position, a.mime, a.name, data, a.created_at],
        )?;
        self.touch_updated(fragment_id)?;
        Ok(a)
    }

    /// 添付を外す。外した画像の断片の ID を返す。断片の更新時刻を新しくする。
    pub fn remove_attachment(&self, id: &str) -> Result<String> {
        let fragment_id: String = self
            .conn
            .query_row("SELECT fragment_id FROM attachments WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .ok_or_else(|| anyhow!("画像が見つかりません: {id}"))?;
        self.conn.execute("DELETE FROM attachments WHERE id = ?1", [id])?;
        self.touch_updated(&fragment_id)?;
        Ok(fragment_id)
    }

    /// 断片の添付（添付した順）。
    pub fn attachments(&self, fragment_id: &str) -> Result<Vec<Attachment>> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {COLS} FROM attachments WHERE fragment_id = ?1 ORDER BY position, created_at"))?;
        let rows = stmt.query_map([fragment_id], row_to_attachment)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// すべての断片の添付（断片の ID → 添付した順の一覧）。
    pub fn all_attachments(&self) -> Result<HashMap<String, Vec<Attachment>>> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {COLS} FROM attachments ORDER BY position, created_at"))?;
        let rows = stmt.query_map([], row_to_attachment)?;
        let mut out: HashMap<String, Vec<Attachment>> = HashMap::new();
        for a in rows {
            let a = a?;
            out.entry(a.fragment_id.clone()).or_default().push(a);
        }
        Ok(out)
    }

    /// 添付した画像の中身（形式とバイト列）。
    pub fn attachment_data(&self, id: &str) -> Result<(String, Vec<u8>)> {
        self.conn
            .query_row("SELECT mime, data FROM attachments WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?
            .ok_or_else(|| anyhow!("画像が見つかりません: {id}"))
    }

    fn touch_updated(&self, fragment_id: &str) -> Result<()> {
        // 同じミリ秒に続けて変えても、更新時刻は必ず進める（読み込みの統合で新しい方を見分けるため）
        self.conn.execute(
            "UPDATE fragments SET updated_at = MAX(updated_at + 1, ?2) WHERE id = ?1",
            params![fragment_id, now_ms()],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n0000";
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0];

    #[test]
    fn sniffs_formats() {
        assert_eq!(sniff_image(PNG), Some("image/png"));
        assert_eq!(sniff_image(JPEG), Some("image/jpeg"));
        assert_eq!(sniff_image(b"GIF89a..."), Some("image/gif"));
        assert_eq!(sniff_image(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff_image(b"<svg"), None);
        assert_eq!(sniff_image(b""), None);
        assert!(check_image(&vec![0u8; MAX_ATTACHMENT_BYTES + 1]).unwrap_err().to_string().contains("大きすぎます"));
        assert!(check_image(b"hello").unwrap_err().to_string().contains("PNG・JPEG"));
    }

    #[test]
    fn add_list_remove() {
        let s = Store::open_in_memory().unwrap();
        let f = s.create_fragment("").unwrap();
        let other = s.create_fragment("x").unwrap();
        let a = s.add_attachment(&f.id, Some(" shot.png "), PNG).unwrap();
        let b = s.add_attachment(&f.id, None, JPEG).unwrap();
        s.add_attachment(&other.id, None, PNG).unwrap();
        assert_eq!((a.mime.as_str(), a.name.as_deref(), a.size), ("image/png", Some("shot.png"), PNG.len()));
        assert_eq!(b.mime, "image/jpeg");
        assert!(s.get_fragment(&f.id).unwrap().updated_at > f.updated_at);

        assert_eq!(s.attachments(&f.id).unwrap(), vec![a.clone(), b.clone()]);
        let all = s.all_attachments().unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[&f.id], vec![a.clone(), b.clone()]);
        assert_eq!(all[&other.id].len(), 1);
        assert_eq!(s.attachment_data(&b.id).unwrap(), ("image/jpeg".to_string(), JPEG.to_vec()));

        let before = s.get_fragment(&f.id).unwrap().updated_at;
        assert_eq!(s.remove_attachment(&a.id).unwrap(), f.id);
        assert!(s.get_fragment(&f.id).unwrap().updated_at > before);
        assert_eq!(s.attachments(&f.id).unwrap(), vec![b]);
        // 外したあとに足しても前の並びより後ろ
        let c = s.add_attachment(&f.id, None, PNG).unwrap();
        assert_eq!(c.position, 2);
        assert!(s.remove_attachment(&a.id).is_err());
        assert!(s.add_attachment("nope", None, PNG).is_err());
    }

    #[test]
    fn limits_count_and_format() {
        let s = Store::open_in_memory().unwrap();
        let f = s.create_fragment("").unwrap();
        for _ in 0..MAX_ATTACHMENTS {
            s.add_attachment(&f.id, None, PNG).unwrap();
        }
        assert!(s.add_attachment(&f.id, None, PNG).unwrap_err().to_string().contains("20 枚まで"));
        assert!(s.add_attachment(&f.id, None, b"text").is_err());
    }

    #[test]
    fn delete_follows_fragment() {
        let s = Store::open_in_memory().unwrap();
        let f = s.create_fragment("本文").unwrap();
        let g = s.create_fragment("別").unwrap();
        s.add_attachment(&f.id, Some("a.png"), PNG).unwrap();
        s.add_attachment(&g.id, None, PNG).unwrap();
        s.delete_fragment(&f.id).unwrap();
        assert!(s.attachments(&f.id).unwrap().is_empty());
        assert_eq!(s.attachments(&g.id).unwrap().len(), 1);
    }
}
