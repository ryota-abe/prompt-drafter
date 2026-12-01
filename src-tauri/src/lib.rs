//! Tauri のアプリ本体：コマンド、ホットキー、トレイ、リポジトリの定期取得。

mod state;

use drafter_core::backup::ImportSummary;
use drafter_core::complete::{complete as run_complete, Candidate, CompleteContext, Kind};
use drafter_core::store::Status;
use drafter_core::token::{render_for_send, RenderMode};
use drafter_core::workspace::{detect_workspace, import_code_workspace as import_ws, RepoSpec, Workspace};
use state::{App, AppStateView, FragmentView, RepoStatus};
use std::path::Path;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    format!("{e:#}")
}

/// 既定の呼び出しホットキー（設定 `hotkey` で変更できる）
const DEFAULT_HOTKEY: &str = "Ctrl+Alt+Space";
/// リポジトリを取得し直す間隔
const FETCH_INTERVAL: Duration = Duration::from_secs(10 * 60);

// ---- 状態 -------------------------------------------------------------------

#[tauri::command]
fn get_state(app: State<'_, App>) -> CmdResult<AppStateView> {
    app.state_view().map_err(err)
}

#[tauri::command]
fn set_current_workspace(app: State<'_, App>, id: String) -> CmdResult<()> {
    app.set_current_workspace(&id).map_err(err)
}

#[tauri::command]
fn save_workspace(handle: AppHandle, app: State<'_, App>, workspace: Workspace) -> CmdResult<Workspace> {
    let mut ws = Workspace { repos: vec![], ..workspace.clone() };
    for r in workspace.repos {
        let name = if r.name.trim().is_empty() { RepoSpec::from_source(&r.source).name } else { r.name };
        ws.add_repo(RepoSpec { name, source: r.source.trim().to_string() });
    }
    app.store().save_workspace(&ws).map_err(err)?;
    app.set_current_workspace(&ws.id).map_err(err)?;
    app.reload_local_skills();
    state::spawn_sync(handle, ws.repos.clone());
    Ok(ws)
}

#[tauri::command]
fn delete_workspace(app: State<'_, App>, id: String) -> CmdResult<()> {
    app.store().delete_workspace(&id).map_err(err)
}

#[tauri::command]
fn import_code_workspace(path: String) -> CmdResult<Workspace> {
    import_ws(Path::new(&path)).map_err(err)
}

// ---- 書き出しと読み込み -------------------------------------------------------

/// すべてのデータを JSON ファイルに書き出す。書き出した断片の数を返す。
#[tauri::command]
fn export_data(app: State<'_, App>, path: String) -> CmdResult<usize> {
    let data = app.store().export_to_file(Path::new(&path)).map_err(err)?;
    Ok(data.fragments.len())
}

/// 書き出したファイルを読み込んで統合し、増えたリポジトリを取得する。
#[tauri::command]
fn import_data(handle: AppHandle, app: State<'_, App>, path: String) -> CmdResult<ImportSummary> {
    let summary = app.store().import_from_file(Path::new(&path)).map_err(err)?;
    if summary.workspaces_added > 0 {
        app.reload_local_skills();
        state::spawn_sync(handle, app.all_repos());
    }
    Ok(summary)
}

// ---- 断片 -------------------------------------------------------------------

#[tauri::command]
fn list_fragments(app: State<'_, App>, workspace_id: String) -> CmdResult<Vec<FragmentView>> {
    let list = app.store().list_fragments(&workspace_id, None).map_err(err)?;
    Ok(app.views(&workspace_id, list))
}

#[tauri::command]
fn create_fragment(app: State<'_, App>, workspace_id: String, body: String) -> CmdResult<FragmentView> {
    let f = app.store().create_fragment(&workspace_id, &body).map_err(err)?;
    Ok(app.view(f))
}

#[tauri::command]
fn update_body(app: State<'_, App>, id: String, body: String) -> CmdResult<FragmentView> {
    let f = app.store().update_body(&id, &body).map_err(err)?;
    Ok(app.view(f))
}

#[tauri::command]
fn set_pinned(app: State<'_, App>, id: String, pinned: bool) -> CmdResult<FragmentView> {
    let f = app.store().set_pinned(&id, pinned).map_err(err)?;
    Ok(app.view(f))
}

#[tauri::command]
fn set_status(app: State<'_, App>, id: String, status: Status) -> CmdResult<FragmentView> {
    let f = app.store().set_status(&id, status).map_err(err)?;
    Ok(app.view(f))
}

#[tauri::command]
fn duplicate(app: State<'_, App>, id: String) -> CmdResult<FragmentView> {
    let f = app.store().duplicate(&id).map_err(err)?;
    Ok(app.view(f))
}

#[tauri::command]
fn delete_fragment(app: State<'_, App>, id: String) -> CmdResult<()> {
    app.store().delete_fragment(&id).map_err(err)
}

// ---- 補完 -------------------------------------------------------------------

#[tauri::command]
async fn complete(app: State<'_, App>, workspace_id: String, kind: Option<Kind>, query: String) -> CmdResult<Vec<Candidate>> {
    let (fragments, recent) = {
        let store = app.store();
        (
            store.list_fragments(&workspace_id, None).map_err(err)?,
            store.recent_refs(&workspace_id, 50).map_err(err)?,
        )
    };
    let indexes = app.workspace_indexes(&workspace_id);
    let local_skills = app.local_skills();
    let ctx = CompleteContext {
        indexes: indexes.iter().map(|i| i.as_ref()).collect(),
        local_skills: &local_skills,
        fragments: &fragments,
        recent_refs: &recent,
    };
    Ok(run_complete(&ctx, kind, &query, 30))
}

#[tauri::command]
fn touch_ref(app: State<'_, App>, workspace_id: String, token: String) -> CmdResult<()> {
    app.store().touch_ref(&workspace_id, &token).map_err(err)
}

#[tauri::command]
fn touch_fragment(app: State<'_, App>, id: String) -> CmdResult<()> {
    app.store().touch_used(&id).map_err(err)
}

// ---- 送信 -------------------------------------------------------------------

#[tauri::command]
async fn send(handle: AppHandle, app: State<'_, App>, id: String, keep: bool) -> CmdResult<FragmentView> {
    let fragment = app.store().get_fragment(&id).map_err(err)?;
    let text = render_for_send(&fragment.body, &RenderMode::Labels);
    let target = app
        .target()
        .ok_or("送信先のウィンドウがありません。送り先のウィンドウでホットキーを押して呼び出してください")?;

    // 自分のウィンドウを隠してから、呼び出し元にフォーカスを戻して貼り付ける
    let window = handle.get_webview_window("main");
    if cfg!(windows) {
        if let Some(w) = &window {
            let _ = w.hide();
        }
        tokio_sleep(Duration::from_millis(80)).await;
    }
    if let Err(e) = app.platform.paste_into(&target, &text) {
        if let Some(w) = &window {
            let _ = w.show();
            let _ = w.set_focus();
        }
        return Err(err(e));
    }
    let f = app
        .store()
        .record_send(&id, &target.display_name(), &text, !keep)
        .map_err(err)?;
    Ok(app.view(f))
}

async fn tokio_sleep(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

/// クリップボード履歴のテキスト（新しい順）。Windows の履歴は最大 25 件
#[tauri::command]
async fn clipboard_history(app: State<'_, App>, limit: Option<usize>) -> CmdResult<Vec<String>> {
    Ok(app.platform.clipboard_history(limit.unwrap_or(10).min(25)))
}

#[tauri::command]
fn refresh_repos(handle: AppHandle, app: State<'_, App>) -> CmdResult<()> {
    state::spawn_sync(handle, app.all_repos());
    Ok(())
}

#[tauri::command]
fn hide_window(handle: AppHandle) -> CmdResult<()> {
    if let Some(w) = handle.get_webview_window("main") {
        w.hide().map_err(err)?;
    }
    Ok(())
}

// ---- 画面の設定 ---------------------------------------------------------------

/// 画面の設定は `kv` に `ui.` を付けて置く（ホットキーなどアプリ本体の設定と混ざらないように）
fn ui_setting_key(key: &str) -> String {
    format!("ui.{key}")
}

#[tauri::command]
fn get_ui_setting(app: State<'_, App>, key: String) -> CmdResult<Option<String>> {
    app.store().get_kv(&ui_setting_key(&key)).map_err(err)
}

#[tauri::command]
fn set_ui_setting(app: State<'_, App>, key: String, value: String) -> CmdResult<()> {
    app.store().set_kv(&ui_setting_key(&key), &value).map_err(err)
}

#[tauri::command]
fn repo_status(app: State<'_, App>) -> Vec<RepoStatus> {
    app.status_list()
}

// ---- 呼び出し ---------------------------------------------------------------

/// ホットキーで呼び出す。前面のウィンドウを送信先として覚え、
/// タイトルがリポジトリ名と一致すればワークスペースも切り替える。
fn summon(handle: &AppHandle) {
    let Some(window) = handle.get_webview_window("main") else { return };
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
        let _ = window.hide();
        return;
    }
    let app = handle.state::<App>();
    if let Some(fg) = app.platform.foreground_window() {
        if !is_own_window(&window, fg.handle) {
            if let Ok(workspaces) = app.store().list_workspaces() {
                if let Some(ws) = detect_workspace(&workspaces, &fg.title) {
                    let _ = app.set_current_workspace(&ws.id);
                }
            }
            app.set_target(fg);
        }
    }
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    if let Ok(view) = app.state_view() {
        let _ = handle.emit("summoned", view);
    }
}

#[cfg(windows)]
fn is_own_window(window: &tauri::WebviewWindow, handle: u64) -> bool {
    window.hwnd().map(|h| h.0 as usize as u64 == handle).unwrap_or(false)
}

#[cfg(not(windows))]
fn is_own_window(_window: &tauri::WebviewWindow, _handle: u64) -> bool {
    false
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "開く", true, None::<&str>)?;
    let refresh = MenuItem::with_id(app, "refresh", "リポジトリを今すぐ取得", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &refresh, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("プロンプト下書き")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => summon(app),
            "refresh" => {
                let repos = app.state::<App>().all_repos();
                state::spawn_sync(app.clone(), repos);
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                summon(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn register_hotkey(app: &tauri::App) {
    let hotkey = app
        .state::<App>()
        .store()
        .get_kv("hotkey")
        .ok()
        .flatten()
        .unwrap_or_else(|| DEFAULT_HOTKEY.to_string());
    let shortcut: Shortcut = match hotkey.parse() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("ホットキー {hotkey} を解釈できません: {e}");
            return;
        }
    };
    let gs = app.global_shortcut();
    if let Err(e) = gs.on_shortcut(shortcut, |app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            summon(app);
        }
    }) {
        eprintln!("ホットキー {hotkey} を登録できませんでした: {e}");
    }
}

/// ポータブル版の目印。exe と同じフォルダーにこのファイルか `data` フォルダーがあれば、
/// データ（断片の DB、リポジトリのクローン、WebView のプロファイル）を `data` に置く。
const PORTABLE_MARKER: &str = "portable.txt";

/// ポータブル版ならデータの置き場所を返す。
pub fn portable_data_dir(exe_dir: &Path) -> Option<std::path::PathBuf> {
    let data = exe_dir.join("data");
    (exe_dir.join(PORTABLE_MARKER).is_file() || data.is_dir()).then_some(data)
}

/// メインウィンドウを作る。ポータブル版では WebView のプロファイルも `data` に置き、
/// `%LOCALAPPDATA%` に何も残さないようにする。
fn create_main_window(app: &tauri::App, portable: Option<&Path>) -> tauri::Result<()> {
    let Some(config) = app.config().app.windows.iter().find(|w| w.label == "main").cloned() else {
        return Ok(());
    };
    let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
    if let Some(dir) = portable {
        builder = builder.data_directory(dir.join("webview"));
    }
    builder.build()?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let portable = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().and_then(portable_data_dir));
            let data_dir = match &portable {
                Some(dir) => dir.clone(),
                None => app.path().app_data_dir()?,
            };
            create_main_window(app, portable.as_deref())?;
            let state = App::open(&data_dir, drafter_os::default_platform())?;
            app.manage(state);
            setup_tray(app)?;
            register_hotkey(app);

            // 既存のクローンから索引を作り、そのあと定期的に取得する
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let app = handle.state::<App>();
                app.load_existing_indexes();
                let _ = handle.emit("index-updated", app.status_list());
                loop {
                    state::sync_now(&handle, app.all_repos());
                    std::thread::sleep(FETCH_INTERVAL);
                }
            });

            if std::env::var_os("PROMPT_DRAFTER_SHOW").is_some() {
                summon(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 閉じても常駐を続ける
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            set_current_workspace,
            save_workspace,
            delete_workspace,
            import_code_workspace,
            export_data,
            import_data,
            list_fragments,
            create_fragment,
            update_body,
            set_pinned,
            set_status,
            duplicate,
            delete_fragment,
            complete,
            touch_ref,
            touch_fragment,
            send,
            clipboard_history,
            refresh_repos,
            hide_window,
            repo_status,
            get_ui_setting,
            set_ui_setting,
        ])
        .run(tauri::generate_context!())
        .expect("アプリを起動できませんでした");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_portable_mode() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(portable_data_dir(tmp.path()), None);
        std::fs::write(tmp.path().join(PORTABLE_MARKER), "").unwrap();
        assert_eq!(portable_data_dir(tmp.path()), Some(tmp.path().join("data")));

        let tmp2 = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp2.path().join("data")).unwrap();
        assert_eq!(portable_data_dir(tmp2.path()), Some(tmp2.path().join("data")));
    }
}
