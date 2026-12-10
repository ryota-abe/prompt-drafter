//! GitHub Releases からの更新（docs/update.md）。
//!
//! ここは通信も OS の操作もしない部分：リリースの JSON の読み取り、バージョンの比較、
//! インストールの形に合った成果物の選択、ダウンロードしたものの確かめ（SHA-256）、
//! ポータブル版の ZIP からの exe の取り出しと、実行中の exe の入れ替え。
//! 通信と再起動は Tauri 側（src-tauri/src/update.rs）が行う。

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fmt;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

/// リリースを置いているリポジトリ（CI が main への push ごとにリリースを作る）
pub const RELEASE_REPO: &str = "ryota-abe/prompt-drafter";

/// 最新のリリース（下書き・プレリリースを除く）を返す GitHub API の URL
pub fn latest_release_url() -> String {
    format!("https://api.github.com/repos/{RELEASE_REPO}/releases/latest")
}

/// ダウンロードしたものの大きさの上限（今のインストーラー・ZIP は数 MB）
pub const MAX_ASSET_SIZE: u64 = 200 * 1024 * 1024;

/// GitHub API のリリース（使う項目だけ）
#[derive(Debug, Clone, Deserialize)]
pub struct Release {
    pub tag_name: String,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: Vec<ReleaseAsset>,
}

/// リリースに置いたファイル
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAsset {
    pub name: String,
    #[serde(alias = "browser_download_url")]
    pub browser_download_url: String,
    #[serde(default)]
    pub size: u64,
    /// `sha256:<16 進>`。2025 年より前に置いたものにはない
    #[serde(default)]
    pub digest: Option<String>,
}

/// 「メジャー.マイナー.パッチ」（パッチは CI が付けるコミット数。scripts/set-version.mjs）
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(pub u64, pub u64, pub u64);

impl Version {
    /// `0.1.89`・`v0.1.89` を読む。プレリリースの印（`-beta` など）が付いたものは読まない
    pub fn parse(s: &str) -> Option<Version> {
        let s = s.trim();
        let s = s.strip_prefix('v').or_else(|| s.strip_prefix('V')).unwrap_or(s);
        let mut it = s.split('.').map(|p| {
            if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                None
            } else {
                p.parse::<u64>().ok()
            }
        });
        let v = Version(it.next()??, it.next()??, it.next()??);
        it.next().is_none().then_some(v)
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

/// 動いている exe がどう入れられたか。入れ替え方と、リリースから取るファイルが変わる
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InstallKind {
    /// NSIS のインストーラー（`*_x64-setup.exe`）で入れたもの。exe の隣に uninstall.exe がある
    Nsis,
    /// MSI（`*.msi`）で入れたもの
    Msi,
    /// ポータブル版（`prompt-drafter-portable-*.zip`）。exe を入れ替える
    Portable,
    /// 開発中のビルドなど。自動では入れ替えず、リリースのページを開く
    Manual,
}

/// MSI が入れるフォルダーの名前（tauri.conf.json の productName）
const PRODUCT_DIR: &str = "Prompt Drafter";

/// exe の場所から、どう入れられたかを決める。`portable` はポータブル版として動いているか。
pub fn install_kind(exe: &Path, portable: bool) -> InstallKind {
    if portable {
        return InstallKind::Portable;
    }
    let Some(dir) = exe.parent() else { return InstallKind::Manual };
    if dir.join("uninstall.exe").is_file() {
        InstallKind::Nsis
    } else if dir.file_name().is_some_and(|n| n.eq_ignore_ascii_case(PRODUCT_DIR)) {
        InstallKind::Msi
    } else {
        InstallKind::Manual
    }
}

/// インストールの形に合ったファイルを選ぶ。
/// GitHub はファイル名の空白を `.` に変えるので（`Prompt.Drafter_0.1.89_x64-setup.exe`）、末尾で見分ける。
pub fn pick_asset(release: &Release, kind: InstallKind) -> Option<&ReleaseAsset> {
    let lower = |a: &&ReleaseAsset| a.name.to_ascii_lowercase();
    release.assets.iter().find(|a| {
        let name = lower(a);
        match kind {
            InstallKind::Nsis => name.ends_with("_x64-setup.exe"),
            InstallKind::Msi => name.ends_with(".msi"),
            InstallKind::Portable => name.starts_with("prompt-drafter-portable-") && name.ends_with(".zip"),
            InstallKind::Manual => false,
        }
    })
}

/// 画面とトレイに出す、入れられる新しいバージョン
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    /// リリースのページ（手で入れるとき、変更点を見るとき）
    pub page_url: String,
    pub kind: InstallKind,
    /// 入れ替えに使うファイル。`None` ならリリースのページを開いて手で入れてもらう
    pub asset: Option<ReleaseAsset>,
}

/// `release` が今のバージョンより新しければ、入れる内容を返す。
pub fn find_update(current: &str, release: &Release, kind: InstallKind) -> Option<UpdateInfo> {
    if release.draft || release.prerelease {
        return None;
    }
    let latest = Version::parse(&release.tag_name)?;
    let now = Version::parse(current)?;
    if latest.cmp(&now) != Ordering::Greater {
        return None;
    }
    Some(UpdateInfo {
        current: now.to_string(),
        latest: latest.to_string(),
        page_url: release.html_url.clone(),
        kind,
        asset: pick_asset(release, kind).cloned(),
    })
}

/// ダウンロードしたものが、リリースに載っている大きさと SHA-256 に合うか確かめる。
pub fn verify_asset(asset: &ReleaseAsset, data: &[u8]) -> Result<()> {
    if asset.size != 0 && data.len() as u64 != asset.size {
        bail!("ダウンロードした大きさが合いません（{} バイトのはずが {} バイト）", asset.size, data.len());
    }
    if let Some(digest) = &asset.digest {
        let Some(expected) = digest.strip_prefix("sha256:") else {
            bail!("知らない形式のハッシュです: {digest}");
        };
        let actual = sha256_hex(data);
        if !actual.eq_ignore_ascii_case(expected) {
            bail!("ダウンロードしたファイルのハッシュが合いません");
        }
    }
    Ok(())
}

fn sha256_hex(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

/// ポータブル版の exe の名前（ZIP の中では `prompt-drafter/prompt-drafter.exe`）
pub const PORTABLE_EXE: &str = "prompt-drafter.exe";

/// ポータブル版の ZIP から exe を取り出す。
/// 古い PowerShell の Compress-Archive は区切りを `\` にするので、どちらの区切りでも探す。
pub fn extract_portable_exe(zip: &[u8]) -> Result<Vec<u8>> {
    let mut archive = zip::ZipArchive::new(Cursor::new(zip)).context("ZIP を開けません")?;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i)?;
        let name = file.name()?.to_string();
        let base = name.rsplit(['/', '\\']).next().unwrap_or(&name);
        if !file.is_file() || !base.eq_ignore_ascii_case(PORTABLE_EXE) {
            continue;
        }
        if file.size() > MAX_ASSET_SIZE {
            bail!("ZIP の中の exe が大きすぎます");
        }
        let mut out = Vec::with_capacity(file.size() as usize);
        file.read_to_end(&mut out)?;
        if !out.starts_with(b"MZ") {
            bail!("ZIP の中の {name} が exe ではありません");
        }
        return Ok(out);
    }
    Err(anyhow!("ZIP の中に {PORTABLE_EXE} がありません"))
}

fn sibling(exe: &Path, suffix: &str) -> PathBuf {
    let mut name = exe.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    exe.with_file_name(name)
}

/// 入れ替える前の exe の置き場所（次に起動したときに消す）
pub fn old_exe_path(exe: &Path) -> PathBuf {
    sibling(exe, ".old")
}

/// 実行中の exe を `new_exe` に入れ替える（ポータブル版）。
/// Windows では実行中の exe は消せないが名前は変えられるので、`<exe>.old` に退けてから新しいものを置く。
/// 途中で失敗したら元に戻す。
pub fn replace_exe(exe: &Path, new_exe: &[u8]) -> Result<()> {
    let staged = sibling(exe, ".new");
    let old = old_exe_path(exe);
    std::fs::write(&staged, new_exe).with_context(|| format!("{} に書けません", staged.display()))?;
    // 前回の入れ替えで残ったもの（消せなかったもの）があれば消しておく
    if old.exists() {
        if let Err(e) = std::fs::remove_file(&old) {
            let _ = std::fs::remove_file(&staged);
            return Err(e).with_context(|| format!("{} を消せません", old.display()));
        }
    }
    if let Err(e) = std::fs::rename(exe, &old) {
        let _ = std::fs::remove_file(&staged);
        return Err(e).with_context(|| format!("{} を退けられません", exe.display()));
    }
    if let Err(e) = std::fs::rename(&staged, exe) {
        let _ = std::fs::rename(&old, exe);
        let _ = std::fs::remove_file(&staged);
        return Err(e).with_context(|| format!("{} を置けません", exe.display()));
    }
    Ok(())
}

/// 前回の入れ替えで退けた exe を消す（起動したときに呼ぶ。まだ使われていれば何もしない）
pub fn remove_old_exe(exe: &Path) {
    let _ = std::fs::remove_file(old_exe_path(exe));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn asset(name: &str) -> ReleaseAsset {
        ReleaseAsset {
            name: name.into(),
            browser_download_url: format!("https://github.com/x/y/releases/download/v0.1.95/{name}"),
            size: 0,
            digest: None,
        }
    }

    fn release(tag: &str) -> Release {
        Release {
            tag_name: tag.into(),
            html_url: format!("https://github.com/x/y/releases/tag/{tag}"),
            draft: false,
            prerelease: false,
            assets: vec![
                asset("prompt-drafter-portable-0.1.95.zip"),
                asset("Prompt.Drafter_0.1.95_x64-setup.exe"),
                asset("Prompt.Drafter_0.1.95_x64_en-US.msi"),
            ],
        }
    }

    #[test]
    fn parses_versions() {
        assert_eq!(Version::parse("v0.1.89"), Some(Version(0, 1, 89)));
        assert_eq!(Version::parse("0.2.0"), Some(Version(0, 2, 0)));
        assert_eq!(Version::parse("0.1"), None);
        assert_eq!(Version::parse("0.1.2.3"), None);
        assert_eq!(Version::parse("0.1.2-beta"), None);
        assert_eq!(Version::parse("v.1.2"), None);
        // パッチ番号は数として比べる（文字列なら "100" < "99"）
        assert!(Version::parse("0.1.100") > Version::parse("0.1.99"));
        assert!(Version::parse("0.2.0") > Version::parse("0.1.999"));
    }

    #[test]
    fn reads_github_release_json() {
        let json = r#"{
          "tag_name": "v0.1.89", "html_url": "https://github.com/x/y/releases/tag/v0.1.89",
          "draft": false, "prerelease": false, "name": "v0.1.89",
          "assets": [{
            "name": "Prompt.Drafter_0.1.89_x64-setup.exe", "size": 3882814,
            "digest": "sha256:8f41fd543374df8bdecb8c2d3f4172544da59adc9132de452022bf22eee81434",
            "browser_download_url": "https://github.com/x/y/releases/download/v0.1.89/Prompt.Drafter_0.1.89_x64-setup.exe",
            "content_type": "application/x-msdownload"
          }]
        }"#;
        let r: Release = serde_json::from_str(json).unwrap();
        assert_eq!(r.tag_name, "v0.1.89");
        assert_eq!(r.assets[0].size, 3882814);
        assert!(r.assets[0].digest.as_deref().unwrap().starts_with("sha256:"));
    }

    #[test]
    fn finds_newer_release_only() {
        let r = release("v0.1.95");
        let u = find_update("0.1.89", &r, InstallKind::Nsis).unwrap();
        assert_eq!(u.current, "0.1.89");
        assert_eq!(u.latest, "0.1.95");
        assert_eq!(u.asset.unwrap().name, "Prompt.Drafter_0.1.95_x64-setup.exe");
        assert_eq!(find_update("0.1.95", &r, InstallKind::Nsis), None);
        assert_eq!(find_update("0.2.0", &r, InstallKind::Nsis), None);
        // 開発中のビルド（0.1.0）でも新しいものは知らせるが、ファイルは選ばない
        assert_eq!(find_update("0.1.0", &r, InstallKind::Manual).unwrap().asset, None);

        let mut pre = release("v0.1.96");
        pre.prerelease = true;
        assert_eq!(find_update("0.1.89", &pre, InstallKind::Nsis), None);
        assert_eq!(find_update("0.1.89", &release("nightly"), InstallKind::Nsis), None);
    }

    #[test]
    fn picks_asset_by_install_kind() {
        let r = release("v0.1.95");
        assert_eq!(pick_asset(&r, InstallKind::Portable).unwrap().name, "prompt-drafter-portable-0.1.95.zip");
        assert_eq!(pick_asset(&r, InstallKind::Msi).unwrap().name, "Prompt.Drafter_0.1.95_x64_en-US.msi");
        assert_eq!(pick_asset(&r, InstallKind::Nsis).unwrap().name, "Prompt.Drafter_0.1.95_x64-setup.exe");
        assert_eq!(pick_asset(&r, InstallKind::Manual), None);
    }

    #[test]
    fn detects_install_kind() {
        let tmp = tempfile::tempdir().unwrap();
        let nsis = tmp.path().join("nsis");
        std::fs::create_dir(&nsis).unwrap();
        std::fs::write(nsis.join("uninstall.exe"), "").unwrap();
        assert_eq!(install_kind(&nsis.join("prompt-drafter.exe"), false), InstallKind::Nsis);
        assert_eq!(install_kind(&nsis.join("prompt-drafter.exe"), true), InstallKind::Portable);

        let msi = tmp.path().join("Prompt Drafter");
        std::fs::create_dir(&msi).unwrap();
        assert_eq!(install_kind(&msi.join("prompt-drafter.exe"), false), InstallKind::Msi);

        let dev = tmp.path().join("release");
        std::fs::create_dir(&dev).unwrap();
        assert_eq!(install_kind(&dev.join("prompt-drafter.exe"), false), InstallKind::Manual);
    }

    #[test]
    fn verifies_size_and_digest() {
        let data = b"hello";
        let mut a = asset("x.zip");
        a.size = 5;
        a.digest = Some("sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824".into());
        verify_asset(&a, data).unwrap();
        assert!(verify_asset(&a, b"hellO").is_err());
        assert!(verify_asset(&a, b"hello!").is_err());
        a.digest = Some("md5:abc".into());
        assert!(verify_asset(&a, data).is_err());
        a.digest = None;
        verify_asset(&a, data).unwrap();
    }

    fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            for (name, data) in entries {
                w.start_file(*name, opts).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn extracts_exe_from_portable_zip() {
        let zip = make_zip(&[("prompt-drafter/portable.txt", b""), ("prompt-drafter/prompt-drafter.exe", b"MZ new")]);
        assert_eq!(extract_portable_exe(&zip).unwrap(), b"MZ new");
        let zip = make_zip(&[("prompt-drafter\\prompt-drafter.exe", b"MZ win")]);
        assert_eq!(extract_portable_exe(&zip).unwrap(), b"MZ win");
        let zip = make_zip(&[("prompt-drafter/portable.txt", b"")]);
        assert!(extract_portable_exe(&zip).is_err());
        let zip = make_zip(&[("prompt-drafter/prompt-drafter.exe", b"not an exe")]);
        assert!(extract_portable_exe(&zip).is_err());
        assert!(extract_portable_exe(b"not a zip").is_err());
    }

    #[test]
    fn replaces_exe_and_keeps_old_one_until_next_start() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("prompt-drafter.exe");
        std::fs::write(&exe, "MZ old").unwrap();
        // 前回の入れ替えの残り
        std::fs::write(old_exe_path(&exe), "MZ older").unwrap();

        replace_exe(&exe, b"MZ new").unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"MZ new");
        assert_eq!(std::fs::read(old_exe_path(&exe)).unwrap(), b"MZ old");
        assert!(!tmp.path().join("prompt-drafter.exe.new").exists());

        remove_old_exe(&exe);
        assert!(!old_exe_path(&exe).exists());
        // なくても何も起きない
        remove_old_exe(&exe);
    }

    #[test]
    fn replace_fails_cleanly_when_exe_is_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("prompt-drafter.exe");
        assert!(replace_exe(&exe, b"MZ new").is_err());
        assert!(!tmp.path().join("prompt-drafter.exe.new").exists());
        assert!(!exe.exists());
    }
}
