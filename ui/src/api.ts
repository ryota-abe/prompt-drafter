// バックエンド（Tauri の Rust 側）との境界。
// Tauri の外（ブラウザでの開発・E2E）では mock.ts の実装に切り替える。

export type Status = "active" | "archived";

export interface Fragment {
  id: string;
  body: string;
  status: Status;
  createdAt: number;
  updatedAt: number;
  /** 本文の 1 行目から作ったタイトル（コミットメッセージと同じ扱い） */
  displayTitle: string;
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

/** データの読み込みの結果（件数） */
export interface ImportSummary {
  fragmentsAdded: number;
  fragmentsUpdated: number;
  fragmentsSkipped: number;
  attachmentsAdded: number;
}

export interface Backend {
  /** すべての断片（作業中もアーカイブも） */
  listFragments(): Promise<Fragment[]>;
  createFragment(body: string): Promise<Fragment>;
  updateBody(id: string, body: string): Promise<Fragment>;
  setStatus(id: string, status: Status): Promise<Fragment>;
  deleteFragment(id: string): Promise<void>;
  /** 本文をクリップボードにコピーする（アーカイブはしない） */
  copyFragment(id: string): Promise<void>;

  /** 断片に画像を添付する。data は画像のバイト列の base64 */
  addAttachment(fragmentId: string, name: string | null, data: string): Promise<Fragment>;
  removeAttachment(id: string): Promise<Fragment>;
  /** 添付した画像の中身（data URL） */
  attachmentData(id: string): Promise<string>;
  /** 添付した画像をクリップボードにコピーする */
  copyAttachment(id: string): Promise<void>;

  /** 書き出し先を選ぶ。キャンセルなら null */
  pickExportPath(defaultName: string): Promise<string | null>;
  /** 読み込むファイルを選ぶ。キャンセルなら null */
  pickImportPath(): Promise<string | null>;
  /** すべてのデータを書き出し、書き出した断片の数を返す */
  exportData(path: string): Promise<number>;
  /** 書き出したファイルを読み込んで統合する */
  importData(path: string): Promise<ImportSummary>;

  /** 画面の設定（表示設定、補完の除外リストなど）。設定 DB に保存する */
  getUiSetting(key: string): Promise<string | null>;
  setUiSetting(key: string, value: string): Promise<void>;
  /** ホットキーを登録できなかったときの理由 */
  hotkeyProblem(): Promise<string | null>;
  hideWindow(): Promise<void>;

  /** ホットキーやトレイから呼び出された */
  onSummoned(cb: () => void): void;
}

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function tauriBackend(): Promise<Backend> {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  return {
    listFragments: () => invoke("list_fragments"),
    createFragment: (body) => invoke("create_fragment", { body }),
    updateBody: (id, body) => invoke("update_body", { id, body }),
    setStatus: (id, status) => invoke("set_status", { id, status }),
    deleteFragment: (id) => invoke("delete_fragment", { id }),
    copyFragment: (id) => invoke("copy_fragment", { id }),
    addAttachment: (fragmentId, name, data) => invoke("add_attachment", { fragmentId, name, data }),
    removeAttachment: (id) => invoke("remove_attachment", { id }),
    attachmentData: (id) => invoke("attachment_data", { id }),
    copyAttachment: (id) => invoke("copy_attachment", { id }),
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
    getUiSetting: (key) => invoke("get_ui_setting", { key }),
    setUiSetting: (key, value) => invoke("set_ui_setting", { key, value }),
    hotkeyProblem: () => invoke("hotkey_problem"),
    hideWindow: () => invoke("hide_window"),
    onSummoned(cb) {
      listen("summoned", () => cb());
    },
  };
}

export async function createBackend(): Promise<Backend> {
  if (inTauri) return tauriBackend();
  const { mockBackend } = await import("./mock");
  return mockBackend();
}
