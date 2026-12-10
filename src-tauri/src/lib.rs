//! Tauri のアプリ本体：コマンド、ホットキー、トレイ、リポジトリの定期取得。

mod state;
mod update;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use drafter_core::backup::ImportSummary;
use drafter_core::complete::{complete as run_complete, Candidate, CompleteContext, Kind};
use drafter_core::store::Status;
use drafter_core::workspace::{import_code_workspace as import_ws, RepoSpec, Workspace};
use drafter_os::{place_popover, CallerAnchor, CallerContext, Rect, TargetWindow};
use state::{App, AppStateView, CallerInputView, FragmentView, RepoStatus, SendMode, SendOutcome, SendUi, SummonedView};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State, WindowEvent};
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

// ---- 添付した画像（docs/image-attachments.md） ---------------------------------------

/// 断片に画像を添付する。`data` は画像のバイト列の base64。
#[tauri::command]
fn add_attachment(app: State<'_, App>, fragment_id: String, name: Option<String>, data: String) -> CmdResult<FragmentView> {
    let bytes = BASE64.decode(data.as_bytes()).map_err(|_| "画像を読めませんでした".to_string())?;
    let f = {
        let store = app.store();
        store.add_attachment(&fragment_id, name.as_deref(), &bytes).map_err(err)?;
        store.get_fragment(&fragment_id).map_err(err)?
    };
    Ok(app.view(f))
}

#[tauri::command]
fn remove_attachment(app: State<'_, App>, id: String) -> CmdResult<FragmentView> {
    let f = {
        let store = app.store();
        let fragment_id = store.remove_attachment(&id).map_err(err)?;
        store.get_fragment(&fragment_id).map_err(err)?
    };
    Ok(app.view(f))
}

/// 添付した画像の中身（data URL）。サムネイルと拡大表示に使う。
#[tauri::command]
async fn attachment_data(app: State<'_, App>, id: String) -> CmdResult<String> {
    let (mime, data) = app.store().attachment_data(&id).map_err(err)?;
    Ok(format!("data:{mime};base64,{}", BASE64.encode(data)))
}

/// 添付した画像をクリップボードに入れる（送れなかったときに手で貼るため）。
#[tauri::command]
async fn copy_attachment(app: State<'_, App>, id: String) -> CmdResult<()> {
    let (mime, data) = app.store().attachment_data(&id).map_err(err)?;
    app.platform.copy_image(&mime, &data).map_err(err)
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

/// 呼び出し元の入力欄の中身を断片にする（ホットキーで呼び出したとき）。
/// `reuse_id` があればその断片（空、または取り込んだまま手を加えていないもの）を使い回す。
#[tauri::command]
fn import_caller(app: State<'_, App>, workspace_id: String, reuse_id: Option<String>) -> CmdResult<FragmentView> {
    app.import_caller(&workspace_id, reuse_id.as_deref()).map_err(err)
}

/// 送信中に小窓を隠す・出し直す。
struct WindowUi(Option<tauri::WebviewWindow>);

impl SendUi for WindowUi {
    fn hide(&self) {
        if cfg!(windows) {
            if let Some(w) = &self.0 {
                let _ = w.hide();
            }
            std::thread::sleep(Duration::from_millis(80));
        }
    }

    fn show(&self) {
        if let Some(w) = &self.0 {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

#[tauri::command]
async fn send(handle: AppHandle, id: String, keep: bool, mode: Option<SendMode>) -> CmdResult<SendOutcome> {
    // 呼び出し元の入力欄を読み直すあいだ待たされることがあるので、別のスレッドで送る
    tauri::async_runtime::spawn_blocking(move || {
        let ui = WindowUi(handle.get_webview_window("main"));
        handle.state::<App>().send(&id, keep, mode.unwrap_or_default(), &ui)
    })
    .await
    .map_err(err)?
    .map_err(err)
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

// ---- 更新（docs/update.md） -----------------------------------------------------

/// 最後に確かめた更新の状態（確かめには行かない）
#[tauri::command]
fn update_status(updater: State<'_, update::Updater>) -> update::UpdateStatus {
    updater.status()
}

/// 今すぐ GitHub Releases の最新を確かめる
#[tauri::command]
async fn check_update(handle: AppHandle) -> CmdResult<update::UpdateStatus> {
    tauri::async_runtime::spawn_blocking(move || update::check(&handle)).await.map_err(err)?.map_err(err)
}

/// 見つけた新しいバージョンを入れて起動し直す（うまくいけば戻らずに終了する）
#[tauri::command]
async fn install_update(handle: AppHandle) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || update::install(&handle)).await.map_err(err)?.map_err(err)
}

// ---- 呼び出し ---------------------------------------------------------------

/// 呼び出す。前面のウィンドウを送信先として覚え、
/// タイトルがリポジトリ名と一致すればワークスペースも切り替える。
/// `near_caller` なら（ホットキーで呼ばれたとき）、呼び出し元の入力欄のそばに出し、
/// 入力欄の中身を画面に渡す（新しい断片に取り込む。docs/caller-import.md）。
fn summon(handle: &AppHandle, near_caller: bool) {
    let Some(window) = handle.get_webview_window("main") else { return };
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
        let _ = window.hide();
        return;
    }
    let app = handle.state::<App>();
    let caller = app.platform.foreground_window().filter(|fg| !is_own_window(&window, fg.handle));
    if let Some(fg) = &caller {
        app.remember_caller(fg.clone());
    }
    match caller.filter(|_| near_caller) {
        Some(caller) => {
            // 入力欄の位置と中身は相手のアプリに問い合わせるので待たされることがある。
            // メインスレッド（ホットキーやトレイ）を止めないよう別のスレッドで調べてから出す
            let handle = handle.clone();
            std::thread::spawn(move || {
                let context = caller_context(&handle, caller.clone());
                let input = context.as_ref().and_then(|c| c.input.clone()).map(|i| (caller, i));
                let input = handle.state::<App>().remember_caller_input(input);
                let placed = context.and_then(|c| place_near_caller(&window, &c.anchor));
                show_window(&handle, &window, input);
                if let Some(r) = placed {
                    // 倍率の違うモニターへ移すと、表示したときに大きさが変わることがあるので合わせ直す
                    settle_placement(&window, r);
                }
            });
        }
        None => {
            app.remember_caller_input(None);
            show_window(handle, &window, None);
        }
    }
}

fn show_window(handle: &AppHandle, window: &tauri::WebviewWindow, caller_input: Option<CallerInputView>) {
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    if let Ok(state) = handle.state::<App>().state_view() {
        let _ = handle.emit("summoned", SummonedView { state, caller_input });
    }
}

/// 呼び出し元の入力欄の位置と中身を待つ上限。過ぎたら今の位置に出し、中身は取り込まない
const ANCHOR_TIMEOUT: Duration = Duration::from_millis(300);
/// 入力欄と小窓の間隔（論理ピクセル）
const POPOVER_GAP: f64 = 8.0;
/// 縮めるときの下限（論理ピクセル）。tauri.conf.json の minWidth / minHeight と同じ
const POPOVER_MIN: (f64, f64) = (420.0, 260.0);

/// 呼び出し元の入力欄とキャレットの位置、入力欄の中身。時間内に分からなければ `None`。
fn caller_context(handle: &AppHandle, caller: TargetWindow) -> Option<CallerContext> {
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = handle.clone();
    std::thread::spawn(move || {
        let _ = tx.send(handle.state::<App>().platform.caller_context(&caller));
    });
    rx.recv_timeout(ANCHOR_TIMEOUT).ok()
}

/// 小窓の大きさの覚え。画面に収めるために縮めた大きさで利用者の大きさを上書きしないよう、
/// 最後にこちらで合わせた大きさと今の大きさが違うときだけ（利用者が変えたとき）覚え直す。
#[derive(Default)]
struct PopoverSize {
    preferred: Option<LogicalSize<f64>>,
    applied: Option<PhysicalSize<u32>>,
}

/// 入力欄のそばに動かす。動かした矩形を返す。
fn place_near_caller(window: &tauri::WebviewWindow, anchor: &CallerAnchor) -> Option<Rect> {
    let anchor = anchor.sanitized();
    let (x, y) = anchor.focus_point()?;
    let monitor = window.monitor_from_point(x as f64, y as f64).ok().flatten()?;
    let scale = monitor.scale_factor();
    let wa = monitor.work_area();
    let work = Rect::from_pos_size(wa.position.x, wa.position.y, wa.size.width as i32, wa.size.height as i32);

    let sizes = window.state::<Mutex<PopoverSize>>();
    let preferred = {
        let mut s = sizes.lock().unwrap_or_else(|e| e.into_inner());
        let current = window.outer_size().ok()?;
        if s.preferred.is_none() || s.applied != Some(current) {
            s.preferred = Some(current.to_logical(window.scale_factor().ok()?));
        }
        s.preferred?
    };
    let px = |v: f64| (v * scale).round() as i32;
    let r = place_popover(
        &anchor,
        work,
        (px(preferred.width), px(preferred.height)),
        (px(POPOVER_MIN.0), px(POPOVER_MIN.1)),
        px(POPOVER_GAP),
    )?;
    apply_rect(window, r);
    Some(r)
}

fn apply_rect(window: &tauri::WebviewWindow, r: Rect) {
    let _ = window.set_position(PhysicalPosition::new(r.left, r.top));
    let _ = window.set_size(PhysicalSize::new(r.width() as u32, r.height() as u32));
    // 別の倍率のモニターに移ると大きさに合わせて位置がずれることがあるので、もう一度置く
    let _ = window.set_position(PhysicalPosition::new(r.left, r.top));
    if let Ok(size) = window.outer_size() {
        window.state::<Mutex<PopoverSize>>().lock().unwrap_or_else(|e| e.into_inner()).applied = Some(size);
    }
}

fn settle_placement(window: &tauri::WebviewWindow, r: Rect) {
    let pos = window.outer_position().ok();
    let size = window.outer_size().ok();
    let expected_size = PhysicalSize::new(r.width() as u32, r.height() as u32);
    if pos != Some(PhysicalPosition::new(r.left, r.top)) || size != Some(expected_size) {
        apply_rect(window, r);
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
    let check_update = MenuItem::with_id(app, "update", update::tray_text(None), true, None::<&str>)?;
    app.state::<update::Updater>().set_tray_item(check_update.clone());
    let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
    // どのビルドを使っているか分かるよう、exe と同じバージョンを出す（押せない項目）
    let version = format!("バージョン {}", app.package_info().version);
    let about = MenuItem::with_id(app, "version", &version, false, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&open, &refresh, &separator, &about, &check_update, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip(format!("プロンプト下書き {}", app.package_info().version))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => summon(app, false),
            "refresh" => {
                let repos = app.state::<App>().all_repos();
                state::spawn_sync(app.clone(), repos);
            }
            "update" => update::on_tray_click(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                summon(tray.app_handle(), false);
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
            summon(app, true);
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
            let exe = std::env::current_exe().ok();
            let portable = exe.as_deref().and_then(|exe| exe.parent().and_then(portable_data_dir));
            let data_dir = match &portable {
                Some(dir) => dir.clone(),
                None => app.path().app_data_dir()?,
            };
            create_main_window(app, portable.as_deref())?;
            let state = App::open(&data_dir, drafter_os::default_platform())?;
            app.manage(state);
            app.manage(Mutex::new(PopoverSize::default()));
            app.manage(update::Updater::new(app.package_info().version.to_string(), exe, portable.is_some()));
            setup_tray(app)?;
            register_hotkey(app);
            update::start(app.handle());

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
                summon(app.handle(), false);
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
            add_attachment,
            remove_attachment,
            attachment_data,
            copy_attachment,
            complete,
            touch_ref,
            touch_fragment,
            send,
            import_caller,
            clipboard_history,
            refresh_repos,
            hide_window,
            repo_status,
            get_ui_setting,
            set_ui_setting,
            update_status,
            check_update,
            install_update,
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
