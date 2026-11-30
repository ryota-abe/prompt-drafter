//! アプリ全体の状態（保存先、索引、送信先のウィンドウ）。

use anyhow::Result;
use drafter_core::git::RepoCache;
use drafter_core::skills::{default_skill_dirs, scan_skill_dir, Skill};
use drafter_core::store::{Fragment, Store};
use drafter_core::title::title_from_body;
use drafter_core::workspace::{RepoSpec, Workspace};
use drafter_core::RepoIndex;
use drafter_os::{Platform, TargetWindow};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use tauri::{AppHandle, Emitter, Manager};

const KEY_CURRENT_WS: &str = "current_workspace";
/// エディタ本文のフォント（CSS の font-family の名前。空なら既定）
const KEY_EDITOR_FONT: &str = "editor_font";
/// エディタ本文の文字サイズ（px。空なら既定）
const KEY_EDITOR_FONT_SIZE: &str = "editor_font_size";

/// 表示設定。None は既定。値が一覧にあるかどうかは UI 側（ui/src/fonts.ts）で確かめる
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplaySettings {
    pub editor_font: Option<String>,
    pub editor_font_size: Option<u32>,
}

pub fn load_display_settings(store: &Store) -> Result<DisplaySettings> {
    let get = |k| -> Result<Option<String>> { Ok(store.get_kv(k)?.filter(|s| !s.is_empty())) };
    Ok(DisplaySettings {
        editor_font: get(KEY_EDITOR_FONT)?,
        editor_font_size: get(KEY_EDITOR_FONT_SIZE)?.and_then(|s| s.parse().ok()),
    })
}

pub fn save_display_settings(store: &Store, s: &DisplaySettings) -> Result<()> {
    store.set_kv(KEY_EDITOR_FONT, s.editor_font.as_deref().unwrap_or(""))?;
    let size = s.editor_font_size.map(|n| n.to_string()).unwrap_or_default();
    store.set_kv(KEY_EDITOR_FONT_SIZE, &size)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatus {
    pub repo: String,
    pub source: String,
    /// pending / syncing / ready / error
    pub state: String,
    pub message: Option<String>,
    pub indexed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetView {
    pub handle: u64,
    pub title: String,
    pub app: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStateView {
    pub workspaces: Vec<Workspace>,
    pub current_workspace_id: Option<String>,
    pub target: Option<TargetView>,
    pub repo_status: Vec<RepoStatus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentView {
    #[serde(flatten)]
    pub fragment: Fragment,
    /// 本文の1行目から作ったタイトル
    pub display_title: String,
}

fn key(spec: &RepoSpec) -> String {
    format!("{}\u{0}{}", spec.name, spec.source)
}

pub struct App {
    store: Mutex<Store>,
    pub cache: RepoCache,
    indexes: RwLock<HashMap<String, Arc<RepoIndex>>>,
    status: Mutex<HashMap<String, RepoStatus>>,
    syncing: Mutex<HashSet<String>>,
    local_skills: RwLock<Vec<Skill>>,
    target: Mutex<Option<TargetWindow>>,
    pub platform: Box<dyn Platform>,
}

impl App {
    pub fn open(data_dir: &Path, platform: Box<dyn Platform>) -> Result<Self> {
        let store = Store::open(&data_dir.join("drafter.sqlite3"))?;
        let app = Self {
            store: Mutex::new(store),
            cache: RepoCache::new(data_dir.join("repos")),
            indexes: RwLock::default(),
            status: Mutex::default(),
            syncing: Mutex::default(),
            local_skills: RwLock::default(),
            target: Mutex::default(),
            platform,
        };
        app.reload_local_skills();
        Ok(app)
    }

    pub fn store(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---- ワークスペース -----------------------------------------------------

    pub fn current_workspace_id(&self) -> Option<String> {
        let store = self.store();
        let list = store.list_workspaces().ok()?;
        let saved = store.get_kv(KEY_CURRENT_WS).ok().flatten();
        match saved {
            Some(id) if list.iter().any(|w| w.id == id) => Some(id),
            _ => list.first().map(|w| w.id.clone()),
        }
    }

    pub fn set_current_workspace(&self, id: &str) -> Result<()> {
        self.store().set_kv(KEY_CURRENT_WS, id)
    }

    pub fn all_repos(&self) -> Vec<RepoSpec> {
        let mut out: Vec<RepoSpec> = vec![];
        for ws in self.store().list_workspaces().unwrap_or_default() {
            for r in ws.repos {
                if !out.contains(&r) {
                    out.push(r);
                }
            }
        }
        out
    }

    fn workspace(&self, id: &str) -> Option<Workspace> {
        self.store().get_workspace(id).ok().flatten()
    }

    pub fn workspace_indexes(&self, workspace_id: &str) -> Vec<Arc<RepoIndex>> {
        let Some(ws) = self.workspace(workspace_id) else { return vec![] };
        let idx = self.indexes.read().unwrap_or_else(|e| e.into_inner());
        ws.repos.iter().filter_map(|r| idx.get(&key(r)).cloned()).collect()
    }

    pub fn state_view(&self) -> Result<AppStateView> {
        let workspaces = self.store().list_workspaces()?;
        let current = self.current_workspace_id();
        let repo_status = self.status_list();
        Ok(AppStateView {
            workspaces,
            current_workspace_id: current,
            target: self.target().map(|t| TargetView {
                display_name: t.display_name(),
                handle: t.handle,
                title: t.title,
                app: t.app,
            }),
            repo_status,
        })
    }

    // ---- 送信先 -------------------------------------------------------------

    pub fn target(&self) -> Option<TargetWindow> {
        self.target
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .or_else(|| if cfg!(windows) { None } else { self.platform.foreground_window() })
    }

    pub fn set_target(&self, t: TargetWindow) {
        *self.target.lock().unwrap_or_else(|e| e.into_inner()) = Some(t);
    }

    // ---- スキル -------------------------------------------------------------

    pub fn reload_local_skills(&self) {
        let mut dirs = default_skill_dirs();
        for ws in self.store().list_workspaces().unwrap_or_default() {
            dirs.extend(ws.skill_dirs.iter().map(Into::into));
        }
        let mut skills: Vec<Skill> = vec![];
        for d in dirs {
            for s in scan_skill_dir(&d) {
                if !skills.iter().any(|x| x.name == s.name) {
                    skills.push(s);
                }
            }
        }
        *self.local_skills.write().unwrap_or_else(|e| e.into_inner()) = skills;
    }

    pub fn local_skills(&self) -> Vec<Skill> {
        self.local_skills.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    // ---- 断片の表示用 -------------------------------------------------------

    pub fn view(&self, f: Fragment) -> FragmentView {
        let indexes = self.workspace_indexes(&f.workspace_id);
        let refs: Vec<&RepoIndex> = indexes.iter().map(|i| i.as_ref()).collect();
        FragmentView {
            display_title: title_from_body(&f.body, &refs),
            fragment: f,
        }
    }

    pub fn views(&self, workspace_id: &str, list: Vec<Fragment>) -> Vec<FragmentView> {
        let indexes = self.workspace_indexes(workspace_id);
        let refs: Vec<&RepoIndex> = indexes.iter().map(|i| i.as_ref()).collect();
        list.into_iter()
            .map(|f| FragmentView {
                display_title: title_from_body(&f.body, &refs),
                fragment: f,
            })
            .collect()
    }

    // ---- 索引 ---------------------------------------------------------------

    pub fn status_list(&self) -> Vec<RepoStatus> {
        let st = self.status.lock().unwrap_or_else(|e| e.into_inner());
        self.all_repos()
            .into_iter()
            .map(|r| {
                st.get(&key(&r)).cloned().unwrap_or(RepoStatus {
                    repo: r.name.clone(),
                    source: r.source.clone(),
                    state: "pending".into(),
                    message: None,
                    indexed_at: None,
                })
            })
            .collect()
    }

    fn set_status(&self, spec: &RepoSpec, state: &str, message: Option<String>, indexed_at: Option<i64>) {
        let mut st = self.status.lock().unwrap_or_else(|e| e.into_inner());
        let prev = st.get(&key(spec)).and_then(|s| s.indexed_at);
        st.insert(
            key(spec),
            RepoStatus {
                repo: spec.name.clone(),
                source: spec.source.clone(),
                state: state.into(),
                message,
                indexed_at: indexed_at.or(prev),
            },
        );
    }

    fn put_index(&self, spec: &RepoSpec, idx: RepoIndex) {
        let at = idx.indexed_at;
        self.indexes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key(spec), Arc::new(idx));
        self.set_status(spec, "ready", None, Some(at));
    }

    /// 起動直後に、既にあるクローンから索引を作る（ネットワークを使わない）。
    pub fn load_existing_indexes(&self) {
        for spec in self.all_repos() {
            if self.cache.is_cloned(&spec) {
                if let Ok(idx) = self.cache.build_index(&spec) {
                    self.put_index(&spec, idx);
                }
            }
        }
    }

    /// 1つのリポジトリを取得して索引を作り直す。
    pub fn sync_one(&self, spec: &RepoSpec) {
        {
            let mut s = self.syncing.lock().unwrap_or_else(|e| e.into_inner());
            if !s.insert(key(spec)) {
                return;
            }
        }
        self.set_status(spec, "syncing", None, None);
        let result = self.cache.sync(spec).and_then(|_| self.cache.build_index(spec));
        match result {
            Ok(idx) => self.put_index(spec, idx),
            Err(e) => self.set_status(spec, "error", Some(format!("{e:#}")), None),
        }
        self.syncing.lock().unwrap_or_else(|e| e.into_inner()).remove(&key(spec));
    }
}

/// 呼び出したスレッドで順に取得する。
pub fn sync_now(handle: &AppHandle, repos: Vec<RepoSpec>) {
    let app = handle.state::<App>();
    for spec in repos {
        app.sync_one(&spec);
        let _ = handle.emit("index-updated", app.status_list());
    }
}

/// 別スレッドで取得する。
pub fn spawn_sync(handle: AppHandle, repos: Vec<RepoSpec>) {
    std::thread::spawn(move || {
        {
            let app = handle.state::<App>();
            let _ = handle.emit("index-updated", app.status_list());
        }
        sync_now(&handle, repos);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use drafter_core::complete::{complete, CompleteContext, Kind};
    use drafter_core::store::Status;
    use drafter_core::token::{render_for_send, RenderMode};
    use drafter_os::DummyPlatform;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    /// ワークスペース登録 → 取得 → 補完 → 送信（ダミーの貼り付け）→ アーカイブ、の一連の流れ。
    #[test]
    fn register_complete_and_send() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("api");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("src/auth.ts"), "x").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "リトライ回数を設定で変更可能に"]);

        let target = TargetWindow { handle: 42, title: "auth.ts - api - Cursor".into(), app: "Cursor".into() };
        let platform = Box::new(DummyPlatform::with_foreground(target.clone()));
        let app = App::open(&tmp.path().join("data"), platform).unwrap();

        let mut ws = Workspace::new("決済");
        ws.add_repo(RepoSpec::from_source(&repo.to_string_lossy()));
        app.store().save_workspace(&ws).unwrap();
        app.set_current_workspace(&ws.id).unwrap();
        app.sync_one(&ws.repos[0]);
        let st = app.status_list();
        assert_eq!(st[0].state, "ready", "{:?}", st[0].message);

        // @c リトライ → コミットの候補
        let indexes = app.workspace_indexes(&ws.id);
        let ctx = CompleteContext {
            indexes: indexes.iter().map(|i| i.as_ref()).collect(),
            local_skills: &[],
            fragments: &[],
            recent_refs: &[],
        };
        let commit = complete(&ctx, Some(Kind::Commit), "リトライ", 10).remove(0);
        let file = complete(&ctx, Some(Kind::File), "auth", 10).remove(0);
        assert_eq!(file.label, "auth.ts");

        let body = format!("{} の修正は {} を参考に", file.insert, commit.insert);
        let f = app.store().create_fragment(&ws.id, &body).unwrap();
        let view = app.view(f.clone());
        assert_eq!(view.display_title, format!("auth.ts の修正は {} を参考に", commit.label));

        // 送信：呼び出し元に貼り付けて記録し、アーカイブする
        app.set_target(target.clone());
        let text = render_for_send(&f.body, &RenderMode::Labels);
        let t = app.target().unwrap();
        app.platform.paste_into(&t, &text).unwrap();
        let sent = app.store().record_send(&f.id, &t.display_name(), &text, true).unwrap();
        assert_eq!(sent.status, Status::Archived);
        assert_eq!(sent.last_sent_to.as_deref(), Some("Cursor"));

        // 状態の表示
        let sv = app.state_view().unwrap();
        assert_eq!(sv.current_workspace_id.as_deref(), Some(ws.id.as_str()));
        assert_eq!(sv.target.unwrap().display_name, "Cursor");
    }

    #[test]
    fn display_settings_roundtrip() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(load_display_settings(&store).unwrap(), DisplaySettings::default());
        let s = DisplaySettings { editor_font: Some("Meiryo".into()), editor_font_size: Some(16) };
        save_display_settings(&store, &s).unwrap();
        assert_eq!(load_display_settings(&store).unwrap(), s);
        // 既定に戻すと空で保存し、None として読む
        save_display_settings(&store, &DisplaySettings::default()).unwrap();
        assert_eq!(load_display_settings(&store).unwrap(), DisplaySettings::default());
        // 壊れた値は既定として扱う
        store.set_kv(KEY_EDITOR_FONT_SIZE, "big").unwrap();
        assert_eq!(load_display_settings(&store).unwrap().editor_font_size, None);
    }
}
