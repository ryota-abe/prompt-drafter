//! 断片と設定の保存（SQLite）。

use crate::now_ms;
use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// 作業中
    Active,
    /// アーカイブ
    Archived,
}

impl Status {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Status::Active => "active",
            Status::Archived => "archived",
        }
    }
    fn parse(s: &str) -> Self {
        if s == "archived" {
            Status::Archived
        } else {
            Status::Active
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fragment {
    pub id: String,
    pub body: String,
    pub status: Status,
    pub created_at: i64,
    pub updated_at: i64,
}

pub struct Store {
    pub(crate) conn: Connection,
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS fragments (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fragments_status ON fragments(status, updated_at);
CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"#;

pub(crate) const FRAGMENT_COLS: &str = "id, body, status, created_at, updated_at";

pub(crate) fn row_to_fragment(r: &Row) -> rusqlite::Result<Fragment> {
    Ok(Fragment {
        id: r.get(0)?,
        body: r.get(1)?,
        status: Status::parse(&r.get::<_, String>(2)?),
        created_at: r.get(3)?,
        updated_at: r.get(4)?,
    })
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        Self::init(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.pragma_update(None, "journal_mode", "WAL").ok();
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(crate::attachment::SCHEMA)?;
        Ok(Self { conn })
    }

    // ---- 設定 -------------------------------------------------------------

    pub fn get_kv(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn set_kv(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO kv(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    // ---- 断片 -------------------------------------------------------------

    pub fn create_fragment(&self, body: &str) -> Result<Fragment> {
        let now = now_ms();
        let f = Fragment {
            id: uuid::Uuid::new_v4().to_string(),
            body: body.to_string(),
            status: Status::Active,
            created_at: now,
            updated_at: now,
        };
        self.conn.execute(
            &format!("INSERT INTO fragments({FRAGMENT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5)"),
            params![f.id, f.body, f.status.as_str(), f.created_at, f.updated_at],
        )?;
        Ok(f)
    }

    pub fn get_fragment(&self, id: &str) -> Result<Fragment> {
        self.conn
            .query_row(
                &format!("SELECT {FRAGMENT_COLS} FROM fragments WHERE id = ?1"),
                [id],
                row_to_fragment,
            )
            .optional()?
            .ok_or_else(|| anyhow!("断片が見つかりません: {id}"))
    }

    /// すべての断片（作業中もアーカイブも）を、更新の新しい順で返す。
    pub fn list_fragments(&self) -> Result<Vec<Fragment>> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {FRAGMENT_COLS} FROM fragments ORDER BY updated_at DESC, id"))?;
        let rows = stmt.query_map([], row_to_fragment)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// 本文を変える。変わらなければ更新時刻もそのまま。
    pub fn update_body(&self, id: &str, body: &str) -> Result<Fragment> {
        self.conn.execute(
            "UPDATE fragments SET body = ?2, updated_at = MAX(updated_at + 1, ?3) WHERE id = ?1 AND body != ?2",
            params![id, body, now_ms()],
        )?;
        self.get_fragment(id)
    }

    /// 作業中とアーカイブを切り替える（手で行う。ほかの操作には連動させない）。
    pub fn set_status(&self, id: &str, status: Status) -> Result<Fragment> {
        self.conn.execute(
            "UPDATE fragments SET status = ?2, updated_at = MAX(updated_at + 1, ?3) WHERE id = ?1",
            params![id, status.as_str(), now_ms()],
        )?;
        self.get_fragment(id)
    }

    pub fn delete_fragment(&self, id: &str) -> Result<()> {
        self.conn.execute("DELETE FROM attachments WHERE fragment_id = ?1", [id])?;
        self.conn.execute("DELETE FROM fragments WHERE id = ?1", [id])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragment_lifecycle() {
        let s = Store::open_in_memory().unwrap();
        let a = s.create_fragment("本文A").unwrap();
        let b = s.create_fragment("本文B").unwrap();
        assert_eq!(a.status, Status::Active);

        let a2 = s.update_body(&a.id, "本文A2").unwrap();
        assert_eq!(a2.body, "本文A2");
        assert!(a2.updated_at > a.updated_at);
        // 同じ本文なら更新時刻は変えない
        assert_eq!(s.update_body(&a.id, "本文A2").unwrap().updated_at, a2.updated_at);

        let b2 = s.set_status(&b.id, Status::Archived).unwrap();
        assert_eq!(b2.status, Status::Archived);
        assert_eq!(s.set_status(&b.id, Status::Active).unwrap().status, Status::Active);

        // 新しく変えたものから
        let list = s.list_fragments().unwrap();
        assert_eq!(list.iter().map(|f| f.id.as_str()).collect::<Vec<_>>(), vec![b.id.as_str(), a.id.as_str()]);

        s.delete_fragment(&a.id).unwrap();
        assert!(s.get_fragment(&a.id).is_err());
        assert_eq!(s.list_fragments().unwrap().len(), 1);
    }

    #[test]
    fn kv_roundtrip() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.get_kv("hotkey").unwrap(), None);
        s.set_kv("hotkey", "Ctrl+Alt+M").unwrap();
        s.set_kv("hotkey", "Ctrl+Alt+Space").unwrap();
        assert_eq!(s.get_kv("hotkey").unwrap().as_deref(), Some("Ctrl+Alt+Space"));
    }

    #[test]
    fn reopens_file() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("sub").join("memo.sqlite3");
        let id = Store::open(&path).unwrap().create_fragment("残る").unwrap().id;
        assert_eq!(Store::open(&path).unwrap().get_fragment(&id).unwrap().body, "残る");
    }
}
