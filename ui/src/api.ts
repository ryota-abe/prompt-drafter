// 画面（Webview）と拡張（ext/extension.ts）との境界。
// VS Code の外（ブラウザでの開発・E2E）では mock.ts の実装に切り替える。

import { copyImageToClipboard } from "./image";
import type { Fragment, Status } from "./memo";

export type { Attachment, Fragment, Status } from "./memo";

export interface Backend {
  /** すべての断片（作業中もアーカイブも） */
  listFragments(): Promise<Fragment[]>;
  createFragment(body: string): Promise<Fragment>;
  updateBody(id: string, body: string): Promise<Fragment>;
  setStatus(id: string, status: Status): Promise<Fragment>;
  setTags(id: string, tags: string[]): Promise<Fragment>;
  /** 空の断片を片付ける（そのまま消す） */
  deleteFragment(id: string): Promise<void>;
  /** 使う人が選んで断片を消す。ゴミ箱に移せたら true */
  trashFragment(id: string): Promise<boolean>;
  /** 本文をクリップボードにコピーする（アーカイブはしない） */
  copyFragment(id: string): Promise<void>;

  /** 断片に画像を添付する。data は画像のバイト列の base64 */
  addAttachment(fragmentId: string, data: string): Promise<Fragment>;
  removeAttachment(id: string): Promise<Fragment>;
  /** 添付した画像の中身（data URL） */
  attachmentData(id: string): Promise<string>;
  /** 添付した画像をクリップボードにコピーする */
  copyAttachment(id: string): Promise<void>;

  /** 画面の設定（表示設定、補完の除外リストなど） */
  getUiSetting(key: string): Promise<string | null>;
  setUiSetting(key: string, value: string): Promise<void>;
  /** 保存先のフォルダーをエクスプローラーで開く */
  openFolder(): Promise<void>;

  /** ほかのエディタでファイルが書き換わった */
  onChanged(cb: () => void): void;
}

interface VsCodeApi {
  postMessage(m: unknown): void;
}
declare const acquireVsCodeApi: (() => VsCodeApi) | undefined;

export const inVscode = typeof acquireVsCodeApi === "function";

/** 拡張に呼び出しを送り、返事を待つ */
function vscodeBackend(): Backend {
  const vscode = acquireVsCodeApi!();
  let seq = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners: (() => void)[] = [];
  window.addEventListener("message", (e: MessageEvent) => {
    const m = e.data;
    if (m?.kind === "reply") {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m.value);
      else p.reject(new Error(m.error));
    } else if (m?.kind === "event" && m.name === "changed") {
      for (const cb of listeners) cb();
    }
  });
  const call = <T>(method: string, ...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      vscode.postMessage({ kind: "call", id, method, args });
    });

  // VS Code は Webview の中で押したキーを自分のキー割り当てにも渡す（Ctrl+P でクイックオープンが開くなど）。
  // 画面が処理したキー（preventDefault したもの）は、ウィンドウに届く前に止めて渡さない。
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) e.stopPropagation();
  });

  return {
    listFragments: () => call("listFragments"),
    createFragment: (body) => call("createFragment", body),
    updateBody: (id, body) => call("updateBody", id, body),
    setStatus: (id, status) => call("setStatus", id, status),
    setTags: (id, tags) => call("setTags", id, tags),
    deleteFragment: (id) => call("deleteFragment", id),
    trashFragment: (id) => call("trashFragment", id),
    copyFragment: (id) => call("copyFragment", id),
    addAttachment: (fragmentId, data) => call("addAttachment", fragmentId, data),
    removeAttachment: (id) => call("removeAttachment", id),
    attachmentData: (id) => call("attachmentData", id),
    async copyAttachment(id) {
      // 拡張の API は文字列しかクリップボードに入れられないので、画面の側で入れる
      await copyImageToClipboard(await call<string>("attachmentData", id));
    },
    getUiSetting: (key) => call("getUiSetting", key),
    setUiSetting: (key, value) => call("setUiSetting", key, value),
    openFolder: () => call("openFolder"),
    onChanged(cb) {
      listeners.push(cb);
    },
  };
}

export async function createBackend(): Promise<Backend> {
  if (inVscode) return vscodeBackend();
  const { mockBackend } = await import("./mock");
  return mockBackend();
}
