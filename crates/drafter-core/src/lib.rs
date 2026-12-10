//! プロンプト下書きツールの中核ロジック。
//!
//! OS にも UI にも依存しない部分（断片の保存、ワークスペース、Git の索引、
//! `@` 補完、タイトル提案、送信用の展開）をまとめている。Linux 上でそのまま
//! テストできるようにするため、Tauri や Windows API には触れない。

pub mod attachment;
pub mod backup;
pub mod caller;
pub mod complete;
pub mod fuzzy;
pub mod git;
pub mod skills;
pub mod store;
pub mod title;
pub mod token;
pub mod update;
pub mod workspace;

pub use attachment::Attachment;
pub use backup::{ExportData, ImportSummary};
pub use caller::{plan_send, InputSnapshot, Origin, SendPlan};
pub use complete::{complete, Candidate, CompleteContext, Kind};
pub use git::{RepoCache, RepoIndex};
pub use store::{Fragment, SendRecord, Status, Store};
pub use token::{render_for_send, RefKind, RefToken, RenderMode};
pub use workspace::{RepoSpec, Workspace};

/// 現在時刻（UNIX ミリ秒）。
pub fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
