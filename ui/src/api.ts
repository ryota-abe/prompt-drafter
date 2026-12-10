// バックエンド（Tauri の Rust 側）との境界。
// Tauri の外（ブラウザでの開発・E2E）では mock.ts の実装に切り替える。

export type Status = "active" | "archived";
export type Kind = "branch" | "commit" | "file" | "skill" | "fragment";

export interface RepoSpec {
  name: string;
  source: string;
}

export interface Workspace {
  id: string;
  name: string;
  repos: RepoSpec[];
  skillDirs: string[];
}

export interface Fragment {
  id: string;
  workspaceId: string;
  body: string;
  status: Status;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  lastSentAt: number | null;
  lastSentTo: string | null;
  /** 本文の1行目から作ったタイトル（コミットメッセージと同じ扱い） */
  displayTitle: string;
  /** 呼び出し元の入力欄から取り込んだ断片の取り込み元（送信するまで） */
  origin: Origin | null;
  /** 添付した画像（添付した順。中身は attachmentData で読む） */
  attachments: Attachment[];
}

/** 断片に添付した画像（docs/image-attachments.md） */
export interface Attachment {
  id: string;
  fragmentId: string;
  position: number;
  mime: string;
  /** 元のファイル名（ドロップしたとき） */
  name: string | null;
  /** 大きさ（バイト） */
  size: number;
  createdAt: number;
}

/** 呼び出し元の入力欄の中身。キャレットの前、選択範囲、キャレットの後（改行などはそろえてある） */
export interface InputSnapshot {
  before: string;
  selected: string;
  after: string;
}

/** 取り込み元（docs/caller-import.md） */
export interface Origin extends InputSnapshot {
  /** 呼び出し元のウィンドウのハンドル */
  window: number;
  app: string;
}

/** ホットキーで呼び出したときの、呼び出し元のテキスト欄の中身 */
export interface CallerInput extends InputSnapshot {
  /** 断片に取り込めるか（長すぎるもの、埋め込みのオブジェクトを含むものは取り込まない） */
  importable: boolean;
}

/** auto: 取り込んだ断片なら差分だけ、replaceAll: 呼び出し元で Ctrl+A してから全体、copy: クリップボードに入れるだけ */
export type SendMode = "auto" | "replaceAll" | "copy";

export type ConfirmReason = "edited" | "inputChanged" | "unreadable" | "targetChanged" | "selectFailed";

export type SendOutcome =
  /** images: 貼り付けた画像の枚数。imageNote: 送れなかった画像があるときの知らせ */
  | { kind: "sent"; fragment: Fragment; images: number; imageNote: string | null }
  /** 貼ったが、呼び出し元の入力欄が思った中身になっていない。送信は記録し、アーカイブはしない（画像は送らない） */
  | { kind: "mismatch"; fragment: Fragment }
  /** 貼り付けても呼び出し元の入力欄が変わらなかった（送る文はクリップボードにある） */
  | { kind: "notPasted" }
  | { kind: "copied"; fragment: Fragment }
  /** 取り込んだまま何も変えていないので送らなかった */
  | { kind: "unchanged" }
  /** 差分で送れないので確かめる。canReplace: 呼び出し元で入力欄を丸ごと置き換えられる */
  | { kind: "confirm"; reason: ConfirmReason; canReplace: boolean };

export interface Candidate {
  kind: Kind;
  section: string;
  label: string;
  detail: string | null;
  repo: string | null;
  time: number | null;
  insert: string;
  labelHighlights: [number, number][];
  detailHighlights: [number, number][];
  fragmentId: string | null;
  pinned: boolean;
  /** `@c` のツリー表示用（種類をコミットに絞ったときだけ） */
  commit: CommitNode | null;
}

export interface CommitNode {
  sha: string;
  /** 同じ見出しの中で線をつなぐ親（絞り込み時は一致したコミットのうち最も近い祖先） */
  parents: string[];
  /** ブランチ・タグ */
  refs: string[];
}

export interface TargetWindow {
  handle: number;
  title: string;
  app: string;
  displayName: string;
}

export interface RepoStatus {
  repo: string;
  source: string;
  state: "pending" | "syncing" | "ready" | "error";
  message: string | null;
  indexedAt: number | null;
}

export interface AppState {
  workspaces: Workspace[];
  currentWorkspaceId: string | null;
  target: TargetWindow | null;
  repoStatus: RepoStatus[];
}

/** データの読み込みの結果（件数） */
export interface ImportSummary {
  workspacesAdded: number;
  workspacesSkipped: number;
  fragmentsAdded: number;
  fragmentsUpdated: number;
  fragmentsSkipped: number;
  sendsAdded: number;
  attachmentsAdded: number;
}

/** どう入れられたか。nsis・msi・portable は自動で入れ替え、manual（開発中のビルド）はリリースのページを開く */
export type InstallKind = "nsis" | "msi" | "portable" | "manual";

/** リリースに置いたファイル */
export interface ReleaseAsset {
  name: string;
  browserDownloadUrl: string;
  size: number;
  digest: string | null;
}

/** 入れられる新しいバージョン（docs/update.md） */
export interface UpdateInfo {
  current: string;
  latest: string;
  /** リリースのページ */
  pageUrl: string;
  kind: InstallKind;
  /** 入れ替えに使うファイル。null ならリリースのページを開いて手で入れてもらう */
  asset: ReleaseAsset | null;
}

export interface UpdateStatus {
  current: string;
  kind: InstallKind;
  available: UpdateInfo | null;
  installing: boolean;
}

export interface Backend {
  getState(): Promise<AppState>;
  setCurrentWorkspace(id: string): Promise<void>;
  saveWorkspace(ws: Workspace): Promise<Workspace>;
  deleteWorkspace(id: string): Promise<void>;
  importCodeWorkspace(path: string): Promise<Workspace>;
  pickCodeWorkspace(): Promise<string | null>;

  /** 書き出し先を選ぶ。キャンセルなら null */
  pickExportPath(defaultName: string): Promise<string | null>;
  /** 読み込むファイルを選ぶ。キャンセルなら null */
  pickImportPath(): Promise<string | null>;
  /** すべてのデータを書き出し、書き出した断片の数を返す */
  exportData(path: string): Promise<number>;
  /** 書き出したファイルを読み込んで統合する */
  importData(path: string): Promise<ImportSummary>;

  listFragments(workspaceId: string): Promise<Fragment[]>;
  createFragment(workspaceId: string, body: string): Promise<Fragment>;
  updateBody(id: string, body: string): Promise<Fragment>;
  setPinned(id: string, pinned: boolean): Promise<Fragment>;
  setStatus(id: string, status: Status): Promise<Fragment>;
  duplicate(id: string): Promise<Fragment>;
  deleteFragment(id: string): Promise<void>;

  /** 断片に画像を添付する。data は画像のバイト列の base64 */
  addAttachment(fragmentId: string, name: string | null, data: string): Promise<Fragment>;
  removeAttachment(id: string): Promise<Fragment>;
  /** 添付した画像の中身（data URL） */
  attachmentData(id: string): Promise<string>;
  /** 添付した画像をクリップボードに入れる */
  copyAttachment(id: string): Promise<void>;

  complete(workspaceId: string, kind: Kind | null, query: string): Promise<Candidate[]>;
  touchRef(workspaceId: string, token: string): Promise<void>;
  touchFragment(id: string): Promise<void>;

  /** 呼び出し元のウィンドウに貼り付ける。keep=false ならアーカイブする */
  send(id: string, keep: boolean, mode?: SendMode): Promise<SendOutcome>;
  /** 最後に呼び出したときの入力欄の中身を断片にする。reuseId があればその断片を使い回す */
  importCaller(workspaceId: string, reuseId: string | null): Promise<Fragment>;
  /** クリップボード履歴のテキスト（新しい順、最大 limit 件） */
  clipboardHistory(limit: number): Promise<string[]>;
  refreshRepos(): Promise<void>;
  hideWindow(): Promise<void>;
  setExpanded(expanded: boolean): Promise<void>;
  /** 画面の設定（表示設定、補完の除外リストなど）。設定 DB に保存する */
  getUiSetting(key: string): Promise<string | null>;
  setUiSetting(key: string, value: string): Promise<void>;

  /** 最後に確かめた更新の状態（確かめには行かない） */
  updateStatus(): Promise<UpdateStatus>;
  /** 今すぐ GitHub Releases の最新を確かめる */
  checkUpdate(): Promise<UpdateStatus>;
  /** 新しいバージョンを入れて起動し直す（うまくいけばアプリが終了するので戻らない） */
  installUpdate(): Promise<void>;

  /** バックエンドからの通知。input は、ホットキーで呼び出し、呼び出し元のフォーカスがテキスト欄にあるときだけ */
  onSummoned(cb: (s: AppState, input: CallerInput | null) => void): void;
  onIndexUpdated(cb: (s: RepoStatus[]) => void): void;
  /** 定期的な確認で新しいバージョンが見つかった */
  onUpdateAvailable(cb: (u: UpdateInfo) => void): void;
  /** トレイから更新を始めた（引数は入れるバージョン） */
  onUpdateInstalling(cb: (version: string) => void): void;
}

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function tauriBackend(): Promise<Backend> {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
  return {
    getState: () => invoke("get_state"),
    setCurrentWorkspace: (id) => invoke("set_current_workspace", { id }),
    saveWorkspace: (workspace) => invoke("save_workspace", { workspace }),
    deleteWorkspace: (id) => invoke("delete_workspace", { id }),
    importCodeWorkspace: (path) => invoke("import_code_workspace", { path }),
    async pickCodeWorkspace() {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const r = await open({ filters: [{ name: "Code Workspace", extensions: ["code-workspace"] }] });
      return typeof r === "string" ? r : null;
    },
    async pickExportPath(defaultName) {
      const { save } = await import("@tauri-apps/plugin-dialog");
      return (await save({ defaultPath: defaultName, filters: [{ name: "JSON", extensions: ["json"] }] })) ?? null;
    },
    async pickImportPath() {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const r = await open({ filters: [{ name: "JSON", extensions: ["json"] }] });
      return typeof r === "string" ? r : null;
    },
    exportData: (path) => invoke("export_data", { path }),
    importData: (path) => invoke("import_data", { path }),
    listFragments: (workspaceId) => invoke("list_fragments", { workspaceId }),
    createFragment: (workspaceId, body) => invoke("create_fragment", { workspaceId, body }),
    updateBody: (id, body) => invoke("update_body", { id, body }),
    setPinned: (id, pinned) => invoke("set_pinned", { id, pinned }),
    setStatus: (id, status) => invoke("set_status", { id, status }),
    duplicate: (id) => invoke("duplicate", { id }),
    deleteFragment: (id) => invoke("delete_fragment", { id }),
    addAttachment: (fragmentId, name, data) => invoke("add_attachment", { fragmentId, name, data }),
    removeAttachment: (id) => invoke("remove_attachment", { id }),
    attachmentData: (id) => invoke("attachment_data", { id }),
    copyAttachment: (id) => invoke("copy_attachment", { id }),
    complete: (workspaceId, kind, query) => invoke("complete", { workspaceId, kind, query }),
    touchRef: (workspaceId, token) => invoke("touch_ref", { workspaceId, token }),
    touchFragment: (id) => invoke("touch_fragment", { id }),
    send: (id, keep, mode) => invoke("send", { id, keep, mode: mode ?? "auto" }),
    importCaller: (workspaceId, reuseId) => invoke("import_caller", { workspaceId, reuseId }),
    clipboardHistory: (limit) => invoke("clipboard_history", { limit }),
    refreshRepos: () => invoke("refresh_repos"),
    hideWindow: () => invoke("hide_window"),
    async setExpanded(expanded) {
      const w = getCurrentWindow();
      await w.setSize(expanded ? new LogicalSize(1100, 720) : new LogicalSize(640, 420));
    },
    getUiSetting: (key) => invoke("get_ui_setting", { key }),
    setUiSetting: (key, value) => invoke("set_ui_setting", { key, value }),
    onSummoned(cb) {
      listen<AppState & { callerInput: CallerInput | null }>("summoned", (e) => {
        const { callerInput, ...state } = e.payload;
        cb(state, callerInput ?? null);
      });
    },
    onIndexUpdated(cb) {
      listen<RepoStatus[]>("index-updated", (e) => cb(e.payload));
    },
    updateStatus: () => invoke("update_status"),
    checkUpdate: () => invoke("check_update"),
    installUpdate: () => invoke("install_update"),
    onUpdateAvailable(cb) {
      listen<UpdateInfo>("update-available", (e) => cb(e.payload));
    },
    onUpdateInstalling(cb) {
      listen<string>("update-installing", (e) => cb(e.payload));
    },
  };
}

export async function createBackend(): Promise<Backend> {
  if (inTauri) return tauriBackend();
  const { mockBackend } = await import("./mock");
  return mockBackend();
}
