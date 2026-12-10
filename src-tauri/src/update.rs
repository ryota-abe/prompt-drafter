//! GitHub Releases から新しいバージョンを確かめ、入れ替えて再起動する（docs/update.md）。
//!
//! - 起動して少ししてから、そのあと 6 時間ごとに最新のリリースを確かめる（表示設定で切れる）。
//!   新しいものがあれば、トレイのメニューと画面に知らせる。入れるのは利用者が選んだときだけ。
//! - 入れ方はインストールの形で変える：NSIS ならインストーラーを `/P /UPDATE /R`（進行だけ出し、終わったら起動）、
//!   MSI なら `msiexec /passive`、ポータブル版なら ZIP の中の exe と入れ替える。
//! - このプロセスが終わるのを待ってから入れて起動し直すよう、小さな PowerShell を残して終了する。
//! - ダウンロードしたものは、リリースに載っている大きさと SHA-256 で確かめてから使う。

use crate::state::App;
use anyhow::{anyhow, bail, Context, Result};
use drafter_core::update::{self as core, InstallKind, ReleaseAsset, UpdateInfo};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::MenuItem;
use tauri::{AppHandle, Emitter, Manager, Wry};

/// 起動してから最初に確かめるまでの待ち（起動直後のリポジトリの取得と重ねない）
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(60);
/// 確かめる間隔
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// 自動で確かめるかどうか（`kv`。表示設定の画面から `ui.` 付きで書く）。`off` なら確かめない
const AUTO_CHECK_KEY: &str = "ui.update_check";

/// 画面に渡す更新の状態
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub current: String,
    pub kind: InstallKind,
    /// 入れられる新しいバージョン
    pub available: Option<UpdateInfo>,
    pub installing: bool,
}

/// 更新の状態とトレイのメニュー項目
pub struct Updater {
    current: String,
    kind: InstallKind,
    exe: Option<PathBuf>,
    state: Mutex<(Option<UpdateInfo>, bool)>,
    tray_item: Mutex<Option<MenuItem<Wry>>>,
}

impl Updater {
    pub fn new(current: String, exe: Option<PathBuf>, portable: bool) -> Updater {
        let kind = exe.as_deref().map(|e| core::install_kind(e, portable)).unwrap_or(InstallKind::Manual);
        Updater { current, kind, exe, state: Mutex::new((None, false)), tray_item: Mutex::new(None) }
    }

    pub fn set_tray_item(&self, item: MenuItem<Wry>) {
        *self.tray_item.lock().unwrap_or_else(|e| e.into_inner()) = Some(item);
    }

    pub fn status(&self) -> UpdateStatus {
        let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        UpdateStatus { current: self.current.clone(), kind: self.kind, available: s.0.clone(), installing: s.1 }
    }

    fn set_tray_text(&self, text: &str, enabled: bool) {
        if let Some(item) = &*self.tray_item.lock().unwrap_or_else(|e| e.into_inner()) {
            let _ = item.set_text(text);
            let _ = item.set_enabled(enabled);
        }
    }
}

/// トレイの項目の文言（新しいものがなければ「更新を確認」）
pub fn tray_text(available: Option<&UpdateInfo>) -> String {
    match available {
        Some(u) if u.asset.is_some() => format!("バージョン {} に更新して再起動", u.latest),
        Some(u) => format!("バージョン {} をダウンロード…", u.latest),
        None => "更新を確認".to_string(),
    }
}

fn tooltip(current: &str, available: Option<&UpdateInfo>) -> String {
    match available {
        Some(u) => format!("プロンプト下書き {current}（{} に更新できます）", u.latest),
        None => format!("プロンプト下書き {current}"),
    }
}

/// 起動したときの片付けと、定期的な確認。
pub fn start(handle: &AppHandle) {
    let updater = handle.state::<Updater>();
    if let Some(exe) = &updater.exe {
        // ポータブル版で入れ替えた前の exe
        core::remove_old_exe(exe);
    }
    // インストーラーを置いた一時フォルダー（前回の更新の残り）
    let _ = std::fs::remove_dir_all(download_dir());

    if !cfg!(windows) {
        return;
    }
    let handle = handle.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK_DELAY);
        loop {
            let enabled = handle.state::<App>().store().get_kv(AUTO_CHECK_KEY).ok().flatten().as_deref() != Some("off");
            if enabled {
                if let Err(e) = check(&handle) {
                    eprintln!("更新を確かめられませんでした: {e:#}");
                }
            }
            std::thread::sleep(CHECK_INTERVAL);
        }
    });
}

/// 最新のリリースを確かめる。新しく見つかったら画面に `update-available` を送る。
pub fn check(handle: &AppHandle) -> Result<UpdateStatus> {
    let updater = handle.state::<Updater>();
    let release = net::latest_release()?;
    let found = core::find_update(&updater.current, &release, updater.kind);
    let changed = {
        let mut s = updater.state.lock().unwrap_or_else(|e| e.into_inner());
        // 入れている最中は覚えているものもトレイの文言も変えない
        (!s.1).then(|| {
            let changed = s.0 != found;
            s.0 = found.clone();
            changed
        })
    };
    let Some(changed) = changed else { return Ok(updater.status()) };
    updater.set_tray_text(&tray_text(found.as_ref()), true);
    if let Some(tray) = handle.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tooltip(&updater.current, found.as_ref())));
    }
    if changed {
        if let Some(info) = &found {
            let _ = handle.emit("update-available", info);
        }
    }
    Ok(updater.status())
}

/// トレイの「更新を確認」を押したとき
pub fn on_tray_click(handle: &AppHandle) {
    let handle = handle.clone();
    std::thread::spawn(move || {
        let updater = handle.state::<Updater>();
        if updater.status().available.is_some() {
            if let Err(e) = install(&handle) {
                eprintln!("更新できませんでした: {e:#}");
                updater.set_tray_text(&format!("更新できませんでした（{}）", short(&e)), true);
            }
            return;
        }
        updater.set_tray_text("更新を確かめています…", false);
        match check(&handle) {
            Ok(s) if s.available.is_none() => updater.set_tray_text(&format!("更新を確認（{} が最新です）", s.current), true),
            Ok(_) => {}
            Err(e) => updater.set_tray_text(&format!("更新を確認（確かめられませんでした：{}）", short(&e)), true),
        }
    });
}

/// トレイに出せるくらいに短くした理由
fn short(e: &anyhow::Error) -> String {
    let s = e.to_string();
    match s.char_indices().nth(40) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s,
    }
}

/// 見つけた新しいバージョンを入れ、このプロセスを終えて起動し直す。
/// 自動で入れ替えられないもの（開発中のビルド、リリースにファイルがない）はリリースのページを開く。
pub fn install(handle: &AppHandle) -> Result<()> {
    let updater = handle.state::<Updater>();
    let info = {
        let mut s = updater.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.1 {
            bail!("更新しています");
        }
        let info = s.0.clone().ok_or_else(|| anyhow!("新しいバージョンはありません"))?;
        s.1 = info.asset.is_some();
        info
    };
    let Some(asset) = info.asset.clone() else {
        return open_page(&info.page_url);
    };
    updater.set_tray_text(&format!("バージョン {} を入れています…", info.latest), false);
    let _ = handle.emit("update-installing", &info.latest);
    let result = prepare(&updater, &info, &asset).and_then(|after| {
        net::spawn_after_exit(&after).map_err(|e| match after {
            // ポータブル版は exe をもう入れ替えているので、次に起動すれば新しいバージョンになる
            AfterExit::Relaunch(_) => e.context("新しい exe には入れ替えました。終了して起動し直してください"),
            _ => e,
        })
    });
    if let Err(e) = result {
        updater.state.lock().unwrap_or_else(|e| e.into_inner()).1 = false;
        updater.set_tray_text(&tray_text(Some(&info)), true);
        return Err(e);
    }
    // 断片はその都度保存しているので、そのまま終えてよい
    handle.exit(0);
    Ok(())
}

/// このプロセスが終わったあとにすること
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AfterExit {
    /// 入れ替えた exe を起動する（ポータブル版）
    Relaunch(PathBuf),
    /// NSIS のインストーラーを進行だけ出して動かす。終わったらインストーラーがアプリを起動する
    Nsis(PathBuf),
    /// MSI を入れてから exe を起動する
    Msi { msi: PathBuf, exe: PathBuf },
}

/// ダウンロードして確かめ、終了後にすることを決める（ポータブル版はここで exe を入れ替える）
fn prepare(updater: &Updater, info: &UpdateInfo, asset: &ReleaseAsset) -> Result<AfterExit> {
    let exe = updater.exe.clone().ok_or_else(|| anyhow!("exe の場所が分かりません"))?;
    let data = net::download(asset)?;
    core::verify_asset(asset, &data)?;
    match info.kind {
        InstallKind::Portable => {
            let new_exe = core::extract_portable_exe(&data)?;
            core::replace_exe(&exe, &new_exe)?;
            Ok(AfterExit::Relaunch(exe))
        }
        InstallKind::Nsis => Ok(AfterExit::Nsis(save_download(&format!("prompt-drafter-{}-setup.exe", info.latest), &data)?)),
        InstallKind::Msi => Ok(AfterExit::Msi { msi: save_download(&format!("prompt-drafter-{}.msi", info.latest), &data)?, exe }),
        InstallKind::Manual => bail!("このビルドは自動では更新できません"),
    }
}

/// インストーラーを置く一時フォルダー（次に起動したときに消す）
fn download_dir() -> PathBuf {
    std::env::temp_dir().join("prompt-drafter-update")
}

fn save_download(name: &str, data: &[u8]) -> Result<PathBuf> {
    let dir = download_dir();
    std::fs::create_dir_all(&dir).with_context(|| format!("{} を作れません", dir.display()))?;
    let path = dir.join(name);
    std::fs::write(&path, data).with_context(|| format!("{} に書けません", path.display()))?;
    Ok(path)
}

/// 終了を待ってから `after` を行う PowerShell のスクリプト
#[cfg_attr(not(windows), allow(dead_code))]
pub fn after_exit_script(pid: u32, after: &AfterExit) -> String {
    let q = |p: &Path| format!("'{}'", p.display().to_string().replace('\'', "''"));
    let step = match after {
        AfterExit::Relaunch(exe) => format!("Start-Process -FilePath {}", q(exe)),
        AfterExit::Nsis(setup) => format!("Start-Process -FilePath {} -ArgumentList '/P','/UPDATE','/R'", q(setup)),
        AfterExit::Msi { msi, exe } => {
            // msiexec には空白を含むパスを引用符で渡す
            let msi = format!("'\"{}\"'", msi.display().to_string().replace('\'', "''"));
            format!(
                "Start-Process -FilePath 'msiexec.exe' -ArgumentList '/i',{msi},'/passive' -Wait; Start-Process -FilePath {}",
                q(exe)
            )
        }
    };
    format!("$ErrorActionPreference = 'SilentlyContinue'; Wait-Process -Id {pid} -Timeout 60; {step}")
}

/// リリースのページを既定のブラウザーで開く（GitHub のページだけ）
fn open_page(url: &str) -> Result<()> {
    if !url.starts_with("https://github.com/") {
        bail!("リリースのページが分かりません");
    }
    net::open_url(url)
}

#[cfg(windows)]
mod net {
    use super::*;
    use std::io::Read;
    use std::os::windows::process::CommandExt;

    fn client() -> Result<reqwest::blocking::Client> {
        Ok(reqwest::blocking::Client::builder()
            .user_agent(concat!("prompt-drafter-updater/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(300))
            .build()?)
    }

    pub fn latest_release() -> Result<core::Release> {
        let resp = client()?
            .get(core::latest_release_url())
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .context("GitHub に接続できません")?;
        let status = resp.status();
        if !status.is_success() {
            bail!("GitHub から最新のリリースを取れません（{status}）");
        }
        let body = resp.bytes()?;
        serde_json::from_slice(&body).context("リリースの情報を読めません")
    }

    pub fn download(asset: &ReleaseAsset) -> Result<Vec<u8>> {
        if !asset.browser_download_url.starts_with("https://github.com/") {
            bail!("知らない場所のファイルです: {}", asset.browser_download_url);
        }
        if asset.size > core::MAX_ASSET_SIZE {
            bail!("ファイルが大きすぎます");
        }
        let resp = client()?
            .get(&asset.browser_download_url)
            .send()
            .with_context(|| format!("{} をダウンロードできません", asset.name))?;
        let status = resp.status();
        if !status.is_success() {
            bail!("{} をダウンロードできません（{status}）", asset.name);
        }
        let mut data = Vec::with_capacity(asset.size as usize);
        resp.take(core::MAX_ASSET_SIZE + 1).read_to_end(&mut data)?;
        Ok(data)
    }

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// 終了を待って入れ替える PowerShell を動かす（このプロセスが終わっても動き続ける）
    pub fn spawn_after_exit(after: &AfterExit) -> Result<()> {
        let script = after_exit_script(std::process::id(), after);
        // 引用符の解釈の違いを避けるため、-EncodedCommand（UTF-16LE の base64）で渡す
        let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
        use base64::Engine;
        let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
        std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", &encoded])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .context("更新のための PowerShell を起動できません")?;
        Ok(())
    }

    pub fn open_url(url: &str) -> Result<()> {
        std::process::Command::new("explorer.exe").arg(url).spawn().context("ブラウザーを開けません")?;
        Ok(())
    }
}

#[cfg(not(windows))]
mod net {
    use super::*;

    const UNSUPPORTED: &str = "更新は Windows でだけ使えます";

    pub fn latest_release() -> Result<core::Release> {
        bail!(UNSUPPORTED)
    }

    pub fn download(_asset: &ReleaseAsset) -> Result<Vec<u8>> {
        bail!(UNSUPPORTED)
    }

    pub fn spawn_after_exit(_after: &AfterExit) -> Result<()> {
        bail!(UNSUPPORTED)
    }

    pub fn open_url(_url: &str) -> Result<()> {
        bail!(UNSUPPORTED)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(asset: bool) -> UpdateInfo {
        UpdateInfo {
            current: "0.1.89".into(),
            latest: "0.1.95".into(),
            page_url: "https://github.com/x/y/releases/tag/v0.1.95".into(),
            kind: InstallKind::Nsis,
            asset: asset.then(|| ReleaseAsset {
                name: "a".into(),
                browser_download_url: "https://github.com/x".into(),
                size: 1,
                digest: None,
            }),
        }
    }

    #[test]
    fn tray_texts() {
        assert_eq!(tray_text(None), "更新を確認");
        assert_eq!(tray_text(Some(&info(true))), "バージョン 0.1.95 に更新して再起動");
        assert_eq!(tray_text(Some(&info(false))), "バージョン 0.1.95 をダウンロード…");
        assert_eq!(tooltip("0.1.89", Some(&info(true))), "プロンプト下書き 0.1.89（0.1.95 に更新できます）");
    }

    #[test]
    fn scripts_wait_for_exit_and_quote_paths() {
        let s = after_exit_script(42, &AfterExit::Relaunch(PathBuf::from(r"C:\Users\o'brien\pd\prompt-drafter.exe")));
        assert!(s.contains("Wait-Process -Id 42"));
        assert!(s.ends_with(r"Start-Process -FilePath 'C:\Users\o''brien\pd\prompt-drafter.exe'"));

        let s = after_exit_script(7, &AfterExit::Nsis(PathBuf::from(r"C:\Temp\setup.exe")));
        assert!(s.ends_with(r"Start-Process -FilePath 'C:\Temp\setup.exe' -ArgumentList '/P','/UPDATE','/R'"));

        let s = after_exit_script(
            7,
            &AfterExit::Msi { msi: PathBuf::from(r"C:\Temp dir\a.msi"), exe: PathBuf::from(r"C:\Program Files\Prompt Drafter\prompt-drafter.exe") },
        );
        assert!(s.contains(r#"-ArgumentList '/i','"C:\Temp dir\a.msi"','/passive' -Wait"#));
        assert!(s.ends_with(r"Start-Process -FilePath 'C:\Program Files\Prompt Drafter\prompt-drafter.exe'"));
    }

    #[test]
    fn shortens_errors_for_tray() {
        let e = anyhow!("{}", "あ".repeat(50));
        assert_eq!(short(&e).chars().count(), 41);
        assert_eq!(short(&anyhow!("短い")), "短い");
    }
}
