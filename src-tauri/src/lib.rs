//! Tauri のアプリ本体：コマンド、ホットキー、トレイ、小窓の位置の覚え方。

mod state;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use drafter_core::backup::ImportSummary;
use drafter_core::store::Status;
use state::{App, Area, FragmentView, WindowRect, WINDOW_RECT_KEY};
use std::path::Path;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    format!("{e:#}")
}

/// 既定の呼び出しホットキー（設定 `hotkey` で変更できる）
const DEFAULT_HOTKEY: &str = "Ctrl+Alt+Space";

// ---- 断片 -------------------------------------------------------------------

/// すべての断片（作業中もアーカイブも）。
#[tauri::command]
fn list_fragments(app: State<'_, App>) -> CmdResult<Vec<FragmentView>> {
    let list = app.store().list_fragments().map_err(err)?;
    Ok(app.views(list))
}

#[tauri::command]
fn create_fragment(app: State<'_, App>, body: String) -> CmdResult<FragmentView> {
    let f = app.store().create_fragment(&body).map_err(err)?;
    Ok(app.view(f))
}

#[tauri::command]
fn update_body(app: State<'_, App>, id: String, body: String) -> CmdResult<FragmentView> {
    let f = app.store().update_body(&id, &body).map_err(err)?;
    Ok(app.view(f))
}

#[tauri::command]
fn set_status(app: State<'_, App>, id: String, status: Status) -> CmdResult<FragmentView> {
    let f = app.store().set_status(&id, status).map_err(err)?;
    Ok(app.view(f))
}

#[tauri::command]
fn delete_fragment(app: State<'_, App>, id: String) -> CmdResult<()> {
    app.store().delete_fragment(&id).map_err(err)
}

/// 断片の本文をクリップボードにコピーする（アーカイブはしない）。
#[tauri::command]
async fn copy_fragment(app: State<'_, App>, id: String) -> CmdResult<()> {
    app.copy_fragment(&id).map_err(err)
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

/// 添付した画像をクリップボードにコピーする。
#[tauri::command]
async fn copy_attachment(app: State<'_, App>, id: String) -> CmdResult<()> {
    app.copy_attachment(&id).map_err(err)
}

// ---- 書き出しと読み込み -------------------------------------------------------

/// すべてのデータを JSON ファイルに書き出す。書き出した断片の数を返す。
#[tauri::command]
fn export_data(app: State<'_, App>, path: String) -> CmdResult<usize> {
    let data = app.store().export_to_file(Path::new(&path)).map_err(err)?;
    Ok(data.fragments.len())
}

/// 書き出したファイルを読み込んで統合する。
#[tauri::command]
fn import_data(app: State<'_, App>, path: String) -> CmdResult<ImportSummary> {
    app.store().import_from_file(Path::new(&path)).map_err(err)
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

/// ホットキーを登録できなかったときの理由（ほかのアプリが同じキーを使っているなど）
#[tauri::command]
fn hotkey_problem(app: State<'_, App>) -> Option<String> {
    app.hotkey_problem.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
fn hide_window(handle: AppHandle) -> CmdResult<()> {
    if let Some(w) = handle.get_webview_window("main") {
        hide(&w);
    }
    Ok(())
}

// ---- 小窓 -------------------------------------------------------------------

/// 呼び出す。前面に出ていれば隠す。位置と大きさは前回のまま（動かさない）。
fn summon(handle: &AppHandle) {
    let Some(window) = handle.get_webview_window("main") else { return };
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
        hide(&window);
        return;
    }
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    let _ = handle.emit("summoned", ());
}

/// 位置と大きさを覚えてから隠す。
fn hide(window: &WebviewWindow) {
    remember_rect(window);
    let _ = window.hide();
}

/// 見えている小窓の位置と大きさを覚える（次に起動したときに戻す）。
fn remember_rect(window: &WebviewWindow) {
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else { return };
    let rect = WindowRect { x: pos.x, y: pos.y, width: size.width, height: size.height };
    if let Ok(json) = serde_json::to_string(&rect) {
        let _ = window.state::<App>().store().set_kv(WINDOW_RECT_KEY, &json);
    }
}

/// 覚えている位置と大きさに戻す。その位置が今のモニターで見えなければ大きさだけ戻す。
fn restore_rect(window: &WebviewWindow) {
    let saved = window.state::<App>().store().get_kv(WINDOW_RECT_KEY).ok().flatten();
    let Some(rect) = saved.and_then(|s| serde_json::from_str::<WindowRect>(&s).ok()) else { return };
    let _ = window.set_size(PhysicalSize::new(rect.width, rect.height));
    let monitors: Vec<Area> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| Area { x: m.position().x, y: m.position().y, width: m.size().width, height: m.size().height })
        .collect();
    if rect.visible_on(&monitors) {
        let _ = window.set_position(PhysicalPosition::new(rect.x, rect.y));
    }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "開く", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
    // どのビルドを使っているか分かるよう、exe と同じバージョンを出す（押せない項目）
    let version = format!("バージョン {}", app.package_info().version);
    let about = MenuItem::with_id(app, "version", &version, false, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&open, &separator, &about, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip(format!("プロンプトメモ {}", app.package_info().version))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => summon(app),
            "quit" => {
                if let Some(w) = app.get_webview_window("main") {
                    remember_rect(&w);
                }
                app.exit(0)
            }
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
    let state = app.state::<App>();
    let hotkey = state.store().get_kv("hotkey").ok().flatten().unwrap_or_else(|| DEFAULT_HOTKEY.to_string());
    let problem = match hotkey.parse::<Shortcut>() {
        Err(e) => Some(format!("ホットキー {hotkey} を解釈できません: {e}")),
        Ok(shortcut) => app
            .global_shortcut()
            .on_shortcut(shortcut, |app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    summon(app);
                }
            })
            .err()
            .map(|e| format!("ホットキー {hotkey} を登録できませんでした（ほかのアプリが使っているかもしれません）: {e}")),
    };
    if let Some(p) = &problem {
        eprintln!("{p}");
    }
    *state.hotkey_problem.lock().unwrap_or_else(|e| e.into_inner()) = problem;
}

/// ポータブル版の目印。exe と同じフォルダーにこのファイルか `data` フォルダーがあれば、
/// データ（断片の DB、WebView のプロファイル）を `data` に置く。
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
            app.manage(App::open(&data_dir, drafter_os::default_platform())?);
            create_main_window(app, portable.as_deref())?;
            if let Some(w) = app.get_webview_window("main") {
                restore_rect(&w);
            }
            setup_tray(app)?;
            register_hotkey(app);
            if std::env::var_os("PROMPT_MEMO_SHOW").is_some() {
                summon(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 閉じても常駐を続ける
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                    hide(&w);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_fragments,
            create_fragment,
            update_body,
            set_status,
            delete_fragment,
            copy_fragment,
            add_attachment,
            remove_attachment,
            attachment_data,
            copy_attachment,
            export_data,
            import_data,
            get_ui_setting,
            set_ui_setting,
            hotkey_problem,
            hide_window,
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
