// ブラウザで UI を動かすための仮のバックエンド（VS Code の外でだけ使う）。

import type { Attachment, Backend, Fragment, Status } from "./api";
import { MAX_ATTACHMENTS, normalizeTags, sniffImage, textToCopy, titleOf } from "./memo";

const now = Date.now();
const DAY = 86400_000;

let seq = 0;
function frag(body: string, opts: Partial<Fragment> = {}): Fragment {
  const t = opts.updatedAt ?? now - seq * 60_000;
  seq++;
  const f: Fragment = {
    id: `f-${seq}`,
    body,
    status: "active",
    tags: [],
    createdAt: t,
    updatedAt: t,
    displayTitle: "",
    attachments: [],
    ...opts,
  };
  return { ...f, displayTitle: titleOf(f.body) };
}

let fragments: Fragment[] = [
  frag("認証のトークン更新を修正\n\nsrc/lib/auth.ts の refreshToken を feature/login の変更に合わせて修正してください。\nただし ", { tags: ["あとで"] }),
  frag("決済画面のE2Eテスト方針\n現状の Playwright 構成を踏まえて、決済画面のE2Eテスト方針を提案してください。", {
    updatedAt: now - 38 * 60_000,
    tags: ["調査"],
  }),
  frag("決済Webhookの再送設計\n失敗時のバックオフと冪等性の扱いを整理して。", { tags: ["調査", "あとで"] }),
  frag("terraform/main.tf の差分を説明して", { updatedAt: now - DAY }),
  frag("いつもの締め：テストを追加し既存テストが通ることを確認してください。", { tags: ["定型"] }),
  frag("インフラの指摘に対応して\nhttps://github.com/example/infra/pull/42", { status: "archived", updatedAt: now - 2 * DAY }),
  ...Array.from({ length: 3 }, (_, i) => frag(`使い終えたプロンプト ${i + 1}`, { status: "archived" as Status, updatedAt: now - DAY * (i + 3) })),
];

export function mockBackend(): Backend {
  const find = (id: string) => {
    const f = fragments.find((x) => x.id === id);
    if (!f) throw new Error("断片が見つかりません");
    return f;
  };
  const update = (id: string, patch: Partial<Fragment>) => {
    const old = find(id);
    const f = { ...old, ...patch, updatedAt: Math.max(old.updatedAt + 1, Date.now()) };
    f.displayTitle = titleOf(f.body);
    fragments = fragments.map((x) => (x.id === id ? f : x));
    return f;
  };
  // 添付した画像の中身（ID → 形式と base64）
  const images = new Map<string, { mime: string; data: string }>();
  const w = window as unknown as {
    /** コピーした本文 */
    __mockCopied: string[];
    /** コピーした画像の ID */
    __mockCopiedImages: string[];
    /** 削除（ゴミ箱に移した）断片の ID */
    __mockTrashed: string[];
    /** 保存先のフォルダーを開いた回数 */
    __mockOpenedFolder: number;
    /** ほかのエディタで書き換えたことにする（本文、または null で消す） */
    __mockExternalEdit: (id: string, body: string | null) => void;
    /** 今の断片 */
    __mockFragments: () => Fragment[];
  };
  w.__mockCopied = [];
  w.__mockCopiedImages = [];
  w.__mockTrashed = [];
  w.__mockOpenedFolder = 0;
  const listeners: (() => void)[] = [];
  w.__mockExternalEdit = (id, body) => {
    if (body === null) fragments = fragments.filter((f) => f.id !== id);
    else update(id, { body });
    for (const cb of listeners) cb();
  };
  w.__mockFragments = () => structuredClone(fragments);

  const api: Backend = {
    async listFragments() {
      return [...fragments].sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async createFragment(body) {
      const f = frag(body, { updatedAt: Date.now(), createdAt: Date.now() });
      fragments.push(f);
      return f;
    },
    async updateBody(id, body) {
      return find(id).body === body ? find(id) : update(id, { body });
    },
    async setStatus(id, s) {
      return update(id, { status: s });
    },
    async setTags(id, tags) {
      return update(id, { tags: normalizeTags(tags) });
    },
    async deleteFragment(id) {
      fragments = fragments.filter((f) => f.id !== id);
    },
    async trashFragment(id) {
      find(id);
      fragments = fragments.filter((f) => f.id !== id);
      for (const k of [...images.keys()]) if (k.startsWith(`${id}/`)) images.delete(k);
      w.__mockTrashed.push(id);
      return true;
    },
    async copyFragment(id) {
      const text = textToCopy(find(id).body);
      if (!text) throw new Error("本文が空です");
      w.__mockCopied.push(text);
    },
    async addAttachment(fragmentId, data) {
      const f = find(fragmentId);
      const bytes = Uint8Array.from(atob(data.slice(0, 24)), (c) => c.charCodeAt(0));
      const mime = sniffImage(bytes);
      if (!mime) throw new Error("PNG・JPEG・GIF・WebP の画像だけ添付できます");
      if (f.attachments.length >= MAX_ATTACHMENTS) throw new Error(`画像は 1 つの断片に ${MAX_ATTACHMENTS} 枚までです`);
      const position = (f.attachments.at(-1)?.position ?? 0) + 1;
      const a: Attachment = {
        id: `${fragmentId}/${position}`,
        fragmentId,
        position,
        mime,
        size: atob(data).length,
        createdAt: Date.now(),
      };
      images.set(a.id, { mime, data });
      return update(fragmentId, { attachments: [...f.attachments, a] });
    },
    async removeAttachment(id) {
      const f = fragments.find((x) => x.attachments.some((a) => a.id === id));
      if (!f) throw new Error("画像が見つかりません");
      images.delete(id);
      return update(f.id, { attachments: f.attachments.filter((a) => a.id !== id) });
    },
    async attachmentData(id) {
      const img = images.get(id);
      if (!img) throw new Error("画像が見つかりません");
      return `data:${img.mime};base64,${img.data}`;
    },
    async copyAttachment(id) {
      if (!images.has(id)) throw new Error("画像が見つかりません");
      w.__mockCopiedImages.push(id);
    },
    async getUiSetting(key) {
      try {
        return localStorage.getItem(`memo.ui.${key}`);
      } catch {
        return null;
      }
    },
    async setUiSetting(key, value) {
      try {
        localStorage.setItem(`memo.ui.${key}`, value);
      } catch {}
    },
    async openFolder() {
      w.__mockOpenedFolder++;
    },
    onChanged(cb) {
      listeners.push(cb);
    },
  };
  // 拡張と同じく、戻り値は毎回コピーにする（UI 側の変更がモックの状態に混ざらないように）
  const rec = api as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const k of Object.keys(rec)) {
    if (k.startsWith("on")) continue;
    const fn = rec[k];
    rec[k] = async (...a: unknown[]) => structuredClone(await fn(...a));
  }
  return api;
}
