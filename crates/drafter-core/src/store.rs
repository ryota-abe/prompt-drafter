//! 断片・ワークスペース・送信履歴の保存（SQLite）。

use crate::caller::Origin;
use crate::now_ms;
use crate::workspace::Workspace;
use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// 作業中
    Active,
    /// アーカイブ（完了と区別しない）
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
    pub workspace_id: String,
    pub body: String,
    pub status: Status,
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
    /// `@` で差し込んだ・送信した最後の時刻。
    pub last_used_at: Option<i64>,
    pub last_sent_at: Option<i64>,
    pub last_sent_to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRecord {
    pub fragment_id: String,
    pub workspace_id: String,
    pub destination: String,
    pub text: String,
    pub sent_at: i64,
}

pub struct Store {
    pub(crate) conn: Connection,
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fragments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    -- 使っていない（タイトルは本文の1行目から作る）。以前の版との互換のために残している
    title TEXT,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_used_at INTEGER,
    last_sent_at INTEGER,
    last_sent_to TEXT
);
CREATE INDEX IF NOT EXISTS fragments_ws ON fragments(workspace_id, status);
CREATE TABLE IF NOT EXISTS sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fragment_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    destination TEXT NOT NULL,
    text TEXT NOT NULL,
    sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sends_ws ON sends(workspace_id, sent_at);
CREATE TABLE IF NOT EXISTS recent_refs (
    workspace_id TEXT NOT NULL,
    token TEXT NOT NULL,
    used_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, token)
);
CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"#;

pub(crate) const FRAGMENT_COLS: &str = "id, workspace_id, body, status, pinned, created_at, updated_at, last_used_at, last_sent_at, last_sent_to";

pub(crate) fn row_to_fragment(r: &Row) -> rusqlite::Result<Fragment> {
    Ok(Fragment {
        id: r.get(0)?,
        workspace_id: r.get(1)?,
        body: r.get(2)?,
        status: Status::parse(&r.get::<_, String>(3)?),
        pinned: r.get::<_, i64>(4)? != 0,
        created_at: r.get(5)?,
        updated_at: r.get(6)?,
        last_used_at: r.get(7)?,
        last_sent_at: r.get(8)?,
        last_sent_to: r.get(9)?,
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
        // 以前の版の DB には取り込み元の列がない
        let has_origin = conn
            .prepare("SELECT 1 FROM pragma_table_info('fragments') WHERE name = 'origin'")?
            .exists([])?;
        if !has_origin {
            conn.execute_batch("ALTER TABLE fragments ADD COLUMN origin TEXT")?;
        }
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

    // ---- ワークスペース ---------------------------------------------------

    pub fn list_workspaces(&self) -> Result<Vec<Workspace>> {
        let mut stmt = self
            .conn
            .prepare("SELECT data FROM workspaces ORDER BY created_at")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = vec![];
        for data in rows {
            out.push(serde_json::from_str(&data?)?);
        }
        Ok(out)
    }

    pub fn get_workspace(&self, id: &str) -> Result<Option<Workspace>> {
        let data: Option<String> = self
            .conn
            .query_row("SELECT data FROM workspaces WHERE id = ?1", [id], |r| r.get(0))
            .optional()?;
        Ok(match data {
            Some(d) => Some(serde_json::from_str(&d)?),
            None => None,
        })
    }

    pub fn save_workspace(&self, ws: &Workspace) -> Result<()> {
        self.conn.execute(
            "INSERT INTO workspaces(id, name, data, created_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data",
            params![ws.id, ws.name, serde_json::to_string(ws)?, now_ms()],
        )?;
        Ok(())
    }

    pub fn delete_workspace(&self, id: &str) -> Result<()> {
        self.conn.execute("DELETE FROM workspaces WHERE id = ?1", [id])?;
        Ok(())
    }

    // ---- 断片 -------------------------------------------------------------

    pub fn create_fragment(&self, workspace_id: &str, body: &str) -> Result<Fragment> {
        let now = now_ms();
        let f = Fragment {
            id: uuid::Uuid::new_v4().to_string(),
            workspace_id: workspace_id.to_string(),
            body: body.to_string(),
            status: Status::Active,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_used_at: None,
            last_sent_at: None,
            last_sent_to: None,
        };
        self.conn.execute(
            &format!("INSERT INTO fragments({FRAGMENT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"),
            params![
                f.id, f.workspace_id, f.body, f.status.as_str(), f.pinned as i64,
                f.created_at, f.updated_at, f.last_used_at, f.last_sent_at, f.last_sent_to
            ],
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

    /// ワークスペースの断片を、ピン留め→更新の新しい順で返す。
    pub fn list_fragments(&self, workspace_id: &str, status: Option<Status>) -> Result<Vec<Fragment>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {FRAGMENT_COLS} FROM fragments
             WHERE workspace_id = ?1 AND (?2 IS NULL OR status = ?2)
             ORDER BY pinned DESC, updated_at DESC"
        ))?;
        let rows = stmt.query_map(params![workspace_id, status.map(Status::as_str)], row_to_fragment)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn update_body(&self, id: &str, body: &str) -> Result<Fragment> {
        let n = self.conn.execute(
            "UPDATE fragments SET body = ?2, updated_at = ?3 WHERE id = ?1 AND body != ?2",
            params![id, body, now_ms()],
        )?;
        let _ = n;
        self.get_fragment(id)
    }

    pub fn set_pinned(&self, id: &str, pinned: bool) -> Result<Fragment> {
        self.conn.execute(
            "UPDATE fragments SET pinned = ?2 WHERE id = ?1",
            params![id, pinned as i64],
        )?;
        self.get_fragment(id)
    }

    pub fn set_status(&self, id: &str, status: Status) -> Result<Fragment> {
        self.conn.execute(
            "UPDATE fragments SET status = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, status.as_str(), now_ms()],
        )?;
        self.get_fragment(id)
    }

    pub fn touch_used(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE fragments SET last_used_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        Ok(())
    }

    /// アーカイブした断片などを、作業中の新しい断片として複製する。
    pub fn duplicate(&self, id: &str) -> Result<Fragment> {
        let src = self.get_fragment(id)?;
        let f = self.create_fragment(&src.workspace_id, &src.body)?;
        self.copy_attachments(id, &f.id)?;
        Ok(f)
    }

    pub fn delete_fragment(&self, id: &str) -> Result<()> {
        self.conn.execute("DELETE FROM attachments WHERE fragment_id = ?1", [id])?;
        self.conn.execute("DELETE FROM fragments WHERE id = ?1", [id])?;
        Ok(())
    }

    // ---- 取り込み元 -------------------------------------------------------
    // 呼び出し元の入力欄から取り込んだ断片の、取り込み元（docs/caller-import.md）。
    // 送信したら消す。「データを書き出す」には含めない（FRAGMENT_COLS に入れない）。

    pub fn set_origin(&self, id: &str, origin: Option<&Origin>) -> Result<()> {
        let json = origin.map(serde_json::to_string).transpose()?;
        self.conn.execute("UPDATE fragments SET origin = ?2 WHERE id = ?1", params![id, json])?;
        Ok(())
    }

    pub fn origin(&self, id: &str) -> Result<Option<Origin>> {
        let json: Option<String> = self
            .conn
            .query_row("SELECT origin FROM fragments WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .flatten();
        // 読めないものは取り込み元がないものとして扱う
        Ok(json.and_then(|j| serde_json::from_str(&j).ok()))
    }

    /// ワークスペースの断片の取り込み元（断片の ID → 取り込み元）。
    pub fn origins(&self, workspace_id: &str) -> Result<HashMap<String, Origin>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, origin FROM fragments WHERE workspace_id = ?1 AND origin IS NOT NULL")?;
        let rows = stmt.query_map([workspace_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = HashMap::new();
        for row in rows {
            let (id, json) = row?;
            if let Ok(o) = serde_json::from_str(&json) {
                out.insert(id, o);
            }
        }
        Ok(out)
    }

    // ---- 送信 -------------------------------------------------------------

    /// 送信を記録する。`archive` が真なら断片をアーカイブする。取り込み元との対応は切る。
    pub fn record_send(&self, id: &str, destination: &str, text: &str, archive: bool) -> Result<Fragment> {
        let f = self.get_fragment(id)?;
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO sends(fragment_id, workspace_id, destination, text, sent_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, f.workspace_id, destination, text, now],
        )?;
        let status = if archive { Status::Archived } else { f.status };
        self.conn.execute(
            "UPDATE fragments SET last_sent_at = ?2, last_sent_to = ?3, last_used_at = ?2, status = ?4, origin = NULL WHERE id = ?1",
            params![id, now, destination, status.as_str()],
        )?;
        self.get_fragment(id)
    }

    pub fn list_sends(&self, workspace_id: Option<&str>, limit: usize) -> Result<Vec<SendRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT fragment_id, workspace_id, destination, text, sent_at FROM sends
             WHERE (?1 IS NULL OR workspace_id = ?1) ORDER BY sent_at DESC, id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![workspace_id, limit as i64], |r| {
            Ok(SendRecord {
                fragment_id: r.get(0)?,
                workspace_id: r.get(1)?,
                destination: r.get(2)?,
                text: r.get(3)?,
                sent_at: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    // ---- 最近使った参照 ---------------------------------------------------

    pub fn touch_ref(&self, workspace_id: &str, token: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO recent_refs(workspace_id, token, used_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(workspace_id, token) DO UPDATE SET used_at = excluded.used_at",
            params![workspace_id, token, now_ms()],
        )?;
        Ok(())
    }

    /// 最近使った参照（トークン文字列 → 使用時刻）。
    pub fn recent_refs(&self, workspace_id: &str, limit: usize) -> Result<Vec<(String, i64)>> {
        let mut stmt = self.conn.prepare(
            "SELECT token, used_at FROM recent_refs WHERE workspace_id = ?1 ORDER BY used_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![workspace_id, limit as i64], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragment_lifecycle() {
        let s = Store::open_in_memory().unwrap();
        let a = s.create_fragment("ws", "本文A").unwrap();
        let b = s.create_fragment("ws", "本文B").unwrap();
        s.create_fragment("other", "別").unwrap();

        s.set_pinned(&a.id, true).unwrap();
        let list = s.list_fragments("ws", Some(Status::Active)).unwrap();
        assert_eq!(list.iter().map(|f| f.id.as_str()).collect::<Vec<_>>(), vec![a.id.as_str(), b.id.as_str()]);

        let b2 = s.record_send(&b.id, "Cursor", "本文B", true).unwrap();
        assert_eq!(b2.status, Status::Archived);
        assert_eq!(b2.last_sent_to.as_deref(), Some("Cursor"));
        assert_eq!(s.list_fragments("ws", Some(Status::Active)).unwrap().len(), 1);

        let kept = s.record_send(&a.id, "Terminal", "本文A", false).unwrap();
        assert_eq!(kept.status, Status::Active);
        assert_eq!(s.list_sends(Some("ws"), 10).unwrap().len(), 2);

        let dup = s.duplicate(&b.id).unwrap();
        assert_eq!(dup.status, Status::Active);
        assert_eq!(dup.body, "本文B");
    }

    #[test]
    fn origin_is_kept_until_sent() {
        use crate::caller::InputSnapshot;
        let s = Store::open_in_memory().unwrap();
        let f = s.create_fragment("ws", "fix the bug").unwrap();
        s.create_fragment("ws", "other").unwrap();
        assert_eq!(s.origin(&f.id).unwrap(), None);
        let o = Origin { window: 42, app: "msedge".into(), input: InputSnapshot::new("fix the bug", "", "") };
        s.set_origin(&f.id, Some(&o)).unwrap();
        assert_eq!(s.origin(&f.id).unwrap(), Some(o.clone()));
        let all = s.origins("ws").unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[&f.id], o);
        // 本文を変えても残る
        s.update_body(&f.id, "fix the bug now").unwrap();
        assert_eq!(s.origin(&f.id).unwrap(), Some(o));
        // 残して送信しても切る
        s.record_send(&f.id, "Edge", "fix the bug now", false).unwrap();
        assert_eq!(s.origin(&f.id).unwrap(), None);
        assert!(s.origins("ws").unwrap().is_empty());
    }

    /// 取り込み元の列がない以前の DB を開くと列を足す。
    #[test]
    fn adds_origin_column_to_old_db() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("old.sqlite3");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(SCHEMA).unwrap();
            conn.execute(
                &format!("INSERT INTO fragments({FRAGMENT_COLS}) VALUES ('a', 'ws', '本文', 'active', 0, 1, 1, NULL, NULL, NULL)"),
                [],
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.get_fragment("a").unwrap().body, "本文");
        assert_eq!(s.origin("a").unwrap(), None);
        // 2 回目に開いても足そうとしない
        drop(s);
        Store::open(&path).unwrap();
    }

    #[test]
    fn workspaces_and_kv_roundtrip() {
        let s = Store::open_in_memory().unwrap();
        let mut ws = Workspace::new("決済");
        ws.add_repo(crate::RepoSpec::from_source("/x/api"));
        s.save_workspace(&ws).unwrap();
        ws.name = "決済リニューアル".into();
        s.save_workspace(&ws).unwrap();
        assert_eq!(s.list_workspaces().unwrap(), vec![ws.clone()]);
        s.set_kv("last_workspace", &ws.id).unwrap();
        assert_eq!(s.get_kv("last_workspace").unwrap().as_deref(), Some(ws.id.as_str()));
        s.touch_ref(&ws.id, "@[a](b://api/a)").unwrap();
        assert_eq!(s.recent_refs(&ws.id, 5).unwrap().len(), 1);
    }
}
