//! プロンプトメモの中核ロジック。
//!
//! OS にも UI にも依存しない部分（断片と添付した画像の保存、タイトル、書き出しと読み込み）を
//! まとめている。Linux 上でそのままテストできるようにするため、Tauri や Windows API には触れない。

pub mod attachment;
pub mod backup;
pub mod store;
pub mod title;

pub use attachment::Attachment;
pub use backup::{ExportData, ImportSummary};
pub use store::{Fragment, Status, Store};

/// 現在時刻（UNIX ミリ秒）。
pub fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
