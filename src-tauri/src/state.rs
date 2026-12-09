//! アプリ全体の状態（保存先、索引、送信先のウィンドウ）。

use anyhow::{anyhow, bail, Result};
use drafter_core::caller::{check_paste, plan_send, InputSnapshot, Origin, PasteCheck, SendPlan};
use drafter_core::git::RepoCache;
use drafter_core::skills::{default_skill_dirs, scan_skill_dir, Skill};
use drafter_core::store::{Fragment, Store};
use drafter_core::title::title_from_body;
use drafter_core::token::{render_for_send, RenderMode};
use drafter_core::workspace::{detect_workspace, RepoSpec, Workspace};
use drafter_core::RepoIndex;
use drafter_os::{CallerInput, Platform, Shortcut, TargetWindow};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const KEY_CURRENT_WS: &str = "current_workspace";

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
    /// 呼び出し元の入力欄から取り込んだ断片の取り込み元（送信するまで）
    pub origin: Option<Origin>,
}

/// ホットキーで呼び出したときの、呼び出し元の入力欄の中身（改行などをそろえたもの）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallerInputView {
    #[serde(flatten)]
    pub input: InputSnapshot,
    /// 断片に取り込めるか（長すぎるもの、埋め込みのオブジェクトを含むものは取り込まない）
    pub importable: bool,
}

/// 呼び出したときに画面に渡すもの。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummonedView {
    #[serde(flatten)]
    pub state: AppStateView,
    /// 呼び出し元のフォーカスがテキスト欄にあるときだけ（ホットキーで呼び出したとき）
    pub caller_input: Option<CallerInputView>,
}

/// 送り方。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SendMode {
    /// 取り込んだ断片なら差分だけを、そうでなければ全体を貼る
    #[default]
    Auto,
    /// 呼び出し元で Ctrl+A してから全体を貼る
    ReplaceAll,
    /// クリップボードに入れるだけ
    Copy,
}

/// 差分で送れない理由。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfirmReason {
    /// 取り込んだ部分を直した、消した
    Edited,
    /// 呼び出し元の入力欄が取り込んだときと違う
    InputChanged,
    /// 呼び出し元の入力欄を読めない
    Unreadable,
    /// 送信先のウィンドウが取り込み元と違う
    TargetChanged,
    /// 全体を置き換えるつもりで Ctrl+A を送ったが、入力欄の中身が選ばれなかった
    SelectFailed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SendOutcome {
    Sent { fragment: FragmentView },
    /// 貼り付けたが、呼び出し元の入力欄が思った中身になっていない（二重に入った、足された、など）。
    /// 送信は記録するが、アーカイブはしない
    Mismatch { fragment: FragmentView },
    /// 貼り付けても呼び出し元の入力欄が変わらなかった。送信は記録しない（送る文はクリップボードにある）
    NotPasted,
    Copied { fragment: FragmentView },
    /// 取り込んだまま何も変えていないので送らなかった
    Unchanged,
    /// 差分で送れないので確かめる
    Confirm {
        reason: ConfirmReason,
        #[serde(rename = "canReplace")]
        can_replace: bool,
    },
}

/// 送信中に自分のウィンドウを隠す・出し直す。
pub trait SendUi {
    fn hide(&self);
    fn show(&self);
}

/// 貼り付けの結果。
enum PasteResult {
    /// 貼らずに確かめる
    Confirm(ConfirmReason),
    /// 貼った。入力欄を読めたときは、思った中身になったか
    Pasted(Option<PasteCheck>),
}

/// 呼び出し元のアプリが入力を処理するのを待つ（テストでは待たない）。
fn wait(ms: u64) {
    if cfg!(windows) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

fn snapshot(i: &CallerInput) -> InputSnapshot {
    InputSnapshot::new(&i.before, &i.selected, &i.after)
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
    /// 最後にホットキーで呼び出したときの呼び出し元の入力欄
    caller_input: Mutex<Option<(TargetWindow, InputSnapshot)>>,
    /// 送信中（二重に送らないため）
    sending: Mutex<()>,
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
            caller_input: Mutex::default(),
            sending: Mutex::default(),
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

    /// ホットキーを押した時点の前面ウィンドウを送信先として覚え、
    /// タイトルが登録済みのリポジトリ名と一致すればワークスペースも切り替える。
    pub fn remember_caller(&self, fg: TargetWindow) {
        // store のロックはこの文の終わりで外す。`if let Ok(..) = self.store()...` と書くと
        // 本体が終わるまでロックが残り、set_current_workspace で同じロックを取りにいって
        // メインスレッドが固まる（ホットキーもトレイのメニューも効かなくなる）
        let workspaces = self.store().list_workspaces().unwrap_or_default();
        if let Some(ws) = detect_workspace(&workspaces, &fg.title) {
            let _ = self.set_current_workspace(&ws.id);
        }
        self.set_target(fg);
    }

    // ---- 呼び出し元の入力の取り込み（docs/caller-import.md） ------------------

    /// 呼び出したときに読んだ入力欄を覚え、画面に渡すものを返す。
    pub fn remember_caller_input(&self, caller: Option<(TargetWindow, CallerInput)>) -> Option<CallerInputView> {
        let caller = caller.map(|(t, i)| (t, snapshot(&i)));
        let view = caller
            .as_ref()
            .map(|(_, input)| CallerInputView { importable: input.importable(), input: input.clone() });
        *self.caller_input.lock().unwrap_or_else(|e| e.into_inner()) = caller;
        view
    }

    /// 最後に呼び出したときの入力欄の中身を断片にする。`reuse` があればその断片を使い回す。
    /// 取り込めないとき（空、長すぎる、埋め込みのオブジェクトを含む）は空の断片にする。
    pub fn import_caller(&self, workspace_id: &str, reuse: Option<&str>) -> Result<FragmentView> {
        let (target, input) = self
            .caller_input
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| anyhow!("呼び出し元の入力がありません"))?;
        let origin = (!input.is_empty() && input.importable()).then(|| Origin {
            window: target.handle,
            app: target.app.clone(),
            input: input.clone(),
        });
        let body = origin.as_ref().map(|o| o.input.text()).unwrap_or_default();
        let f = {
            let store = self.store();
            let f = match reuse {
                Some(id) => store.update_body(id, &body)?,
                None => store.create_fragment(workspace_id, &body)?,
            };
            store.set_origin(&f.id, origin.as_ref())?;
            f
        };
        Ok(self.view(f))
    }

    /// 呼び出し元に送る。取り込んだ断片は、呼び出し元の入力欄がそのままなら差分だけを貼る。
    pub fn send(&self, id: &str, keep: bool, mode: SendMode, ui: &dyn SendUi) -> Result<SendOutcome> {
        // キーリピートや連打で二重に貼らない
        let Ok(_sending) = self.sending.try_lock() else { bail!("送信中です") };
        let fragment = self.store().get_fragment(id)?;
        let text = render_for_send(&fragment.body, &RenderMode::Labels);
        if mode == SendMode::Copy {
            self.platform.copy_text(&text)?;
            return Ok(SendOutcome::Copied { fragment: self.view(fragment) });
        }
        let target = self
            .target()
            .ok_or_else(|| anyhow!("送信先のウィンドウがありません。送り先のウィンドウでホットキーを押して呼び出してください"))?;
        let can_replace = target.select_all_selects_field();
        let confirm = |reason| Ok(SendOutcome::Confirm { reason, can_replace });
        let origin = self.store().origin(id)?;

        let mut paste = text.clone();
        let mut select_all = false;
        let mut expect = None;
        match (mode, origin) {
            (SendMode::ReplaceAll, _) => {
                if !can_replace {
                    bail!("{} では入力欄を置き換えられません", target.display_name());
                }
                select_all = true;
            }
            (_, None) => {}
            (_, Some(o)) => {
                if o.window != target.handle {
                    return confirm(ConfirmReason::TargetChanged);
                }
                match plan_send(&o.input, &text) {
                    SendPlan::Unchanged => return Ok(SendOutcome::Unchanged),
                    SendPlan::Edited => return confirm(ConfirmReason::Edited),
                    SendPlan::Insert(x) => {
                        paste = x;
                        expect = Some(o.input);
                    }
                }
            }
        }

        // 自分のウィンドウを隠してから、呼び出し元にフォーカスを戻して貼り付ける
        ui.hide();
        let check = match self.paste_to_caller(&target, &paste, select_all, expect.as_ref()) {
            Ok(PasteResult::Pasted(check)) => check,
            Ok(PasteResult::Confirm(reason)) => {
                ui.show();
                return confirm(reason);
            }
            Err(e) => {
                ui.show();
                return Err(e);
            }
        };
        match check {
            None | Some(PasteCheck::Ok) => {
                let f = self.store().record_send(id, &target.display_name(), &text, !keep)?;
                Ok(SendOutcome::Sent { fragment: self.view(f) })
            }
            Some(PasteCheck::Mismatch) => {
                ui.show();
                let f = self.store().record_send(id, &target.display_name(), &text, false)?;
                Ok(SendOutcome::Mismatch { fragment: self.view(f) })
            }
            Some(PasteCheck::NotPasted) => {
                ui.show();
                Ok(SendOutcome::NotPasted)
            }
        }
    }

    /// 呼び出し元にフォーカスを戻して貼り付ける。
    ///
    /// ターミナル以外では、貼る前に入力欄を読み（フォーカスが入力欄に戻るのを待つことにもなる）、
    /// 貼ったあとに読み直して思った中身になったか確かめる。入力欄を読めないアプリでは確かめずに貼る。
    /// - `expect`：取り込んだときの入力欄。貼る前の入力欄がこれと違えば貼らない。
    /// - `select_all`：Ctrl+A で入力欄の中身が選ばれたのを確かめてから貼る。
    fn paste_to_caller(
        &self,
        target: &TargetWindow,
        paste: &str,
        select_all: bool,
        expect: Option<&InputSnapshot>,
    ) -> Result<PasteResult> {
        // クリップボードは早めに入れておく（クリップボード履歴などが読みに来るのと、貼り付けが取り合わないよう）。
        // 取り込んだ断片は、確認を出すときにクリップボードを変えないよう、確かめてから入れる
        if expect.is_none() {
            self.platform.copy_text(paste)?;
        }
        self.platform.focus_window(target)?;
        wait(60);
        let readable = !target.is_terminal();
        let mut field = None;
        if let Some(expect) = expect {
            // 貼る直前に読み直し、取り込んだときと同じか確かめる。フォーカスが戻りきっていないこともある
            let (now, same) = self.poll_caller(target, 4, |now| now == expect);
            if !same {
                let reason = if now.is_some() { ConfirmReason::InputChanged } else { ConfirmReason::Unreadable };
                return Ok(PasteResult::Confirm(reason));
            }
            field = now;
            self.platform.copy_text(paste)?;
            wait(60);
        }
        if field.is_none() && readable {
            field = self.poll_caller(target, 4, |_| true).0;
        }
        if select_all {
            // 入力欄を読めるなら、中身が選ばれたのを確かめる。だめなら 1 度だけ送り直す
            let whole = |now: &InputSnapshot| now.before.is_empty() && now.after.is_empty();
            let mut selected = field.is_none();
            for _ in 0..2 {
                self.platform.send_shortcut(Shortcut::SelectAll)?;
                if field.is_none() {
                    break;
                }
                let (now, ok) = self.poll_caller(target, 4, whole);
                if ok {
                    field = now;
                    selected = true;
                    break;
                }
            }
            if !selected {
                return Ok(PasteResult::Confirm(ConfirmReason::SelectFailed));
            }
            // エディタが選択範囲を取り込むのを待つ
            wait(30);
        }
        self.platform.send_shortcut(Shortcut::Paste)?;
        let Some(before) = field else { return Ok(PasteResult::Pasted(None)) };
        let (now, _) = self.poll_caller(target, 8, |now| check_paste(&before, paste, now) == PasteCheck::Ok);
        Ok(PasteResult::Pasted(now.map(|now| check_paste(&before, paste, &now))))
    }

    /// 呼び出し元の入力欄を `ok` になるまで、`tries` 回まで 50ms おきに読む。
    /// 最後に読めた中身と、`ok` になったかを返す。
    fn poll_caller(
        &self,
        target: &TargetWindow,
        tries: usize,
        ok: impl Fn(&InputSnapshot) -> bool,
    ) -> (Option<InputSnapshot>, bool) {
        let mut last = None;
        for i in 0..tries {
            if i > 0 {
                wait(50);
            }
            if let Some(now) = self.platform.caller_input(target).map(|i| snapshot(&i)) {
                if ok(&now) {
                    return (Some(now), true);
                }
                last = Some(now);
            }
        }
        (last, false)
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
        let origin = self.store().origin(&f.id).ok().flatten();
        FragmentView {
            display_title: title_from_body(&f.body, &refs),
            fragment: f,
            origin,
        }
    }

    pub fn views(&self, workspace_id: &str, list: Vec<Fragment>) -> Vec<FragmentView> {
        let indexes = self.workspace_indexes(workspace_id);
        let refs: Vec<&RepoIndex> = indexes.iter().map(|i| i.as_ref()).collect();
        let mut origins = self.store().origins(workspace_id).unwrap_or_default();
        list.into_iter()
            .map(|f| FragmentView {
                display_title: title_from_body(&f.body, &refs),
                origin: origins.remove(&f.id),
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
    use drafter_os::{DummyPlatform, Pasted};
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

    /// 前面ウィンドウのタイトルがリポジトリ名と一致したら、固まらずにワークスペースを切り替える。
    #[test]
    fn remember_caller_switches_workspace_without_deadlock() {
        let tmp = tempfile::tempdir().unwrap();
        let app = std::sync::Arc::new(App::open(&tmp.path().join("data"), Box::new(DummyPlatform::default())).unwrap());
        let other = Workspace::new("その他");
        let mut pay = Workspace::new("決済");
        pay.add_repo(RepoSpec::from_source("https://github.com/acme/api.git"));
        app.store().save_workspace(&other).unwrap();
        app.store().save_workspace(&pay).unwrap();
        app.set_current_workspace(&other.id).unwrap();

        let target = TargetWindow { handle: 7, title: "auth.ts - api - Cursor".into(), app: "Cursor".into() };
        // ロックを二重に取ると戻ってこないので、別スレッドで動かして時間で打ち切る
        let (tx, rx) = std::sync::mpsc::channel();
        let (a, t) = (app.clone(), target.clone());
        std::thread::spawn(move || {
            a.remember_caller(t);
            let _ = tx.send(());
        });
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .expect("remember_caller が戻らない（store のロックを二重に取っている）");

        assert_eq!(app.current_workspace_id().as_deref(), Some(pay.id.as_str()));
        assert_eq!(app.target(), Some(target));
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
        let out = app.send(&f.id, false, SendMode::Auto, &NoUi).unwrap();
        let SendOutcome::Sent { fragment } = out else { panic!("{out:?}") };
        let sent = fragment.fragment;
        assert_eq!(app.store().list_sends(None, 1).unwrap()[0].text, text);
        assert_eq!(sent.status, Status::Archived);
        assert_eq!(sent.last_sent_to.as_deref(), Some("Cursor"));

        // 状態の表示
        let sv = app.state_view().unwrap();
        assert_eq!(sv.current_workspace_id.as_deref(), Some(ws.id.as_str()));
        assert_eq!(sv.target.unwrap().display_name, "Cursor");
    }

    // ---- 呼び出し元の入力の取り込み ----

    struct NoUi;
    impl SendUi for NoUi {
        fn hide(&self) {}
        fn show(&self) {}
    }

    fn input(before: &str, selected: &str, after: &str) -> CallerInput {
        CallerInput { before: before.into(), selected: selected.into(), after: after.into() }
    }

    struct Fixture {
        _tmp: tempfile::TempDir,
        app: App,
        ws: String,
        target: TargetWindow,
        dummy: Arc<DummyPlatform>,
    }

    impl Fixture {
        fn new(app_name: &str) -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let target = TargetWindow { handle: 42, title: "ChatGPT - Edge".into(), app: app_name.into() };
            let dummy = Arc::new(DummyPlatform::with_foreground(target.clone()));
            let app = App::open(&tmp.path().join("data"), Box::new(dummy.clone())).unwrap();
            let ws = Workspace::new("決済");
            app.store().save_workspace(&ws).unwrap();
            app.set_target(target.clone());
            Self { _tmp: tmp, app, ws: ws.id, target, dummy }
        }

        fn dummy(&self) -> &DummyPlatform {
            &self.dummy
        }

        /// ホットキーで呼び出したときに入力欄を読んだことにし、送るときにも同じ中身が読めるようにする。
        fn summon(&self, i: CallerInput) -> Option<CallerInputView> {
            *self.dummy().input.lock().unwrap() = Some(i.clone());
            self.app.remember_caller_input(Some((self.target.clone(), i)))
        }

        fn pasted(&self) -> Vec<Pasted> {
            self.dummy().pasted.lock().unwrap().clone()
        }
    }

    #[test]
    fn imports_caller_input_and_sends_only_the_rest() {
        let fx = Fixture::new("msedge");
        let view = fx.summon(input("fix the ", "", " bug\r\n")).unwrap();
        assert!(view.importable);
        assert_eq!(view.input, InputSnapshot::new("fix the ", "", " bug"));

        let f = fx.app.import_caller(&fx.ws, None).unwrap();
        assert_eq!(f.fragment.body, "fix the  bug");
        assert_eq!(f.origin.as_ref().unwrap().window, 42);
        // 一覧にも取り込み元が付く
        // store のロックを外してから views を呼ぶ（同じ文に書くとロックを二重に取って固まる）
        let fragments = fx.app.store().list_fragments(&fx.ws, None).unwrap();
        let list = fx.app.views(&fx.ws, fragments);
        assert!(list[0].origin.is_some());

        fx.app.store().update_body(&f.fragment.id, "fix the login bug").unwrap();
        let out = fx.app.send(&f.fragment.id, false, SendMode::Auto, &NoUi).unwrap();
        let SendOutcome::Sent { fragment } = out else { panic!("{out:?}") };
        assert_eq!(fragment.fragment.status, Status::Archived);
        assert_eq!(fragment.origin, None, "送ったら取り込み元との対応を切る");
        assert_eq!(fx.pasted(), vec![Pasted { target: fx.target.clone(), text: "login".into(), select_all: false }]);
        // 送信履歴には送った結果の全体を残す
        assert_eq!(fx.app.store().list_sends(None, 1).unwrap()[0].text, "fix the login bug");
    }

    #[test]
    fn reuses_fragment_and_imports_empty_or_unimportable_as_empty() {
        let fx = Fixture::new("msedge");
        fx.summon(input("first", "", ""));
        let f = fx.app.import_caller(&fx.ws, None).unwrap();
        // 別の入力欄（空）から呼び出し、手を加えていない取り込みを使い回す
        fx.summon(input("", "", ""));
        let g = fx.app.import_caller(&fx.ws, Some(&f.fragment.id)).unwrap();
        assert_eq!(g.fragment.id, f.fragment.id);
        assert_eq!(g.fragment.body, "");
        assert_eq!(g.origin, None);
        // 埋め込みのオブジェクトを含む
        let view = fx.summon(input("see \u{FFFC}", "", "")).unwrap();
        assert!(!view.importable);
        let h = fx.app.import_caller(&fx.ws, None).unwrap();
        assert_eq!((h.fragment.body.as_str(), h.origin), ("", None));
        // 入力欄でなければ取り込めない
        assert_eq!(fx.app.remember_caller_input(None), None);
        assert!(fx.app.import_caller(&fx.ws, None).is_err());
    }

    #[test]
    fn asks_when_import_was_edited_or_caller_changed() {
        let fx = Fixture::new("msedge");
        fx.summon(input("fix the bug", "", ""));
        let id = fx.app.import_caller(&fx.ws, None).unwrap().fragment.id;

        // 何も変えていない
        assert!(matches!(fx.app.send(&id, false, SendMode::Auto, &NoUi).unwrap(), SendOutcome::Unchanged));

        // 取り込んだ部分を直した
        fx.app.store().update_body(&id, "fix the login bug").unwrap();
        let out = fx.app.send(&id, false, SendMode::Auto, &NoUi).unwrap();
        assert!(matches!(out, SendOutcome::Confirm { reason: ConfirmReason::Edited, can_replace: true }), "{out:?}");

        // 呼び出し元で直接打った
        fx.app.store().update_body(&id, "fix the bug now").unwrap();
        *fx.dummy().input.lock().unwrap() = Some(input("fix the bug!", "", ""));
        let out = fx.app.send(&id, false, SendMode::Auto, &NoUi).unwrap();
        assert!(matches!(out, SendOutcome::Confirm { reason: ConfirmReason::InputChanged, .. }), "{out:?}");

        // 入力欄を読めない
        *fx.dummy().input.lock().unwrap() = None;
        let out = fx.app.send(&id, false, SendMode::Auto, &NoUi).unwrap();
        assert!(matches!(out, SendOutcome::Confirm { reason: ConfirmReason::Unreadable, .. }), "{out:?}");
        assert!(fx.pasted().is_empty());

        // 送信先が違う
        fx.app.set_target(TargetWindow { handle: 7, ..fx.target.clone() });
        let out = fx.app.send(&id, false, SendMode::Auto, &NoUi).unwrap();
        assert!(matches!(out, SendOutcome::Confirm { reason: ConfirmReason::TargetChanged, .. }), "{out:?}");
        fx.app.set_target(fx.target.clone());

        // コピーだけ：アーカイブも取り込み元の解除もしない
        let SendOutcome::Copied { fragment } = fx.app.send(&id, false, SendMode::Copy, &NoUi).unwrap() else { panic!() };
        assert_eq!(fragment.fragment.status, Status::Active);
        assert!(fragment.origin.is_some());
        assert_eq!(fx.dummy().copied.lock().unwrap().as_slice(), ["fix the bug now"]);

        // 全体を置き換えて送る
        let SendOutcome::Sent { fragment } = fx.app.send(&id, true, SendMode::ReplaceAll, &NoUi).unwrap() else { panic!() };
        assert_eq!(fragment.fragment.status, Status::Active);
        assert_eq!(fragment.origin, None);
        assert_eq!(fx.pasted(), vec![Pasted { target: fx.target.clone(), text: "fix the bug now".into(), select_all: true }]);
        // 対応を切ったので、次はふつうの送信
        fx.app.send(&id, true, SendMode::Auto, &NoUi).unwrap();
        assert_eq!(fx.pasted()[1], Pasted { target: fx.target.clone(), text: "fix the bug now".into(), select_all: false });
    }

    #[test]
    fn replace_all_only_where_ctrl_a_selects_the_field() {
        let fx = Fixture::new("notepad");
        fx.summon(input("abc", "", ""));
        let id = fx.app.import_caller(&fx.ws, None).unwrap().fragment.id;
        fx.app.store().update_body(&id, "xyz").unwrap();
        let out = fx.app.send(&id, false, SendMode::Auto, &NoUi).unwrap();
        assert!(matches!(out, SendOutcome::Confirm { reason: ConfirmReason::Edited, can_replace: false }), "{out:?}");
        assert!(fx.app.send(&id, false, SendMode::ReplaceAll, &NoUi).is_err());
        assert!(fx.pasted().is_empty());
    }

    /// 置き換え：Ctrl+A が効かなければ 1 度送り直し、それでもだめなら貼らずに確かめる。
    #[test]
    fn replace_all_checks_that_the_field_was_selected() {
        let fx = Fixture::new("msedge");
        let f = fx.app.store().create_fragment(&fx.ws, "new text").unwrap();
        *fx.dummy().input.lock().unwrap() = Some(input("old", "", " text"));
        fx.dummy().dropped.lock().unwrap().push(Shortcut::SelectAll);
        let out = fx.app.send(&f.id, false, SendMode::ReplaceAll, &NoUi).unwrap();
        assert!(matches!(out, SendOutcome::Confirm { reason: ConfirmReason::SelectFailed, can_replace: true }), "{out:?}");
        assert!(fx.pasted().is_empty(), "選ばれていないのに貼ると、後ろに足されてしまう");

        fx.dummy().dropped.lock().unwrap().clear();
        let out = fx.app.send(&f.id, false, SendMode::ReplaceAll, &NoUi).unwrap();
        assert!(matches!(out, SendOutcome::Sent { .. }), "{out:?}");
        assert_eq!(fx.pasted(), vec![Pasted { target: fx.target.clone(), text: "new text".into(), select_all: true }]);
        assert_eq!(fx.dummy().input.lock().unwrap().clone(), Some(input("new text", "", "")));
    }

    /// 貼ったあとに入力欄を読み直し、入っていなければ送信を記録せず、二重に入ったらアーカイブしない。
    #[test]
    fn checks_the_field_after_paste() {
        let fx = Fixture::new("msedge");
        let f = fx.app.store().create_fragment(&fx.ws, "hello").unwrap();
        *fx.dummy().input.lock().unwrap() = Some(input("abc", "", ""));

        fx.dummy().dropped.lock().unwrap().push(Shortcut::Paste);
        let out = fx.app.send(&f.id, false, SendMode::Auto, &NoUi).unwrap();
        assert!(matches!(out, SendOutcome::NotPasted), "{out:?}");
        assert!(fx.app.store().list_sends(None, 1).unwrap().is_empty());
        assert_eq!(fx.app.store().get_fragment(&f.id).unwrap().status, Status::Active);
        // 送る文はクリップボードに残っている
        assert_eq!(fx.dummy().copied.lock().unwrap().last().map(String::as_str), Some("hello"));

        fx.dummy().dropped.lock().unwrap().clear();
        *fx.dummy().paste_twice.lock().unwrap() = true;
        let out = fx.app.send(&f.id, false, SendMode::Auto, &NoUi).unwrap();
        let SendOutcome::Mismatch { fragment } = out else { panic!("{out:?}") };
        assert_eq!(fragment.fragment.status, Status::Active, "確かめられるようにアーカイブしない");
        assert_eq!(fx.app.store().list_sends(None, 1).unwrap()[0].text, "hello");

        *fx.dummy().paste_twice.lock().unwrap() = false;
        let out = fx.app.send(&f.id, false, SendMode::Auto, &NoUi).unwrap();
        let SendOutcome::Sent { fragment } = out else { panic!("{out:?}") };
        assert_eq!(fragment.fragment.status, Status::Archived);
    }

    /// 送信中にもう一度送っても貼らない。
    #[test]
    fn does_not_send_twice_at_once() {
        let fx = Fixture::new("msedge");
        let f = fx.app.store().create_fragment(&fx.ws, "hello").unwrap();
        let _sending = fx.app.sending.lock().unwrap();
        assert!(fx.app.send(&f.id, false, SendMode::Auto, &NoUi).is_err());
        assert!(fx.pasted().is_empty());
    }
}
