// ブラウザで UI を動かすための仮のバックエンド（Tauri の外でだけ使う）。

import type { Attachment, Backend, Fragment, ImportSummary, Status } from "./api";

const now = Date.now();
const DAY = 86400_000;

/** Rust 側（drafter-core::title）と同じく、空行を除いた 1 行目をタイトルにする */
function titleOf(body: string): string {
  const first = body.split("\n").find((l) => l.trim()) ?? "";
  const line = first.trim().replace(/^[#\-* ]+/, "").split(/\s+/).filter(Boolean).join(" ");
  if (!line) return "無題";
  return [...line].length > 40 ? [...line].slice(0, 40).join("") + "…" : line;
}

let seq = 0;
function frag(body: string, opts: Partial<Fragment> = {}): Fragment {
  const t = opts.updatedAt ?? now - seq * 60_000;
  seq++;
  const f: Fragment = {
    id: `f-${seq}`,
    body,
    status: "active",
    createdAt: t,
    updatedAt: t,
    displayTitle: "",
    attachments: [],
    ...opts,
  };
  return { ...f, displayTitle: titleOf(f.body) };
}

let fragments: Fragment[] = [
  frag("認証のトークン更新を修正\n\nsrc/lib/auth.ts の refreshToken を feature/login の変更に合わせて修正してください。\nただし "),
  frag("決済画面のE2Eテスト方針\n現状の Playwright 構成を踏まえて、決済画面のE2Eテスト方針を提案してください。", {
    updatedAt: now - 38 * 60_000,
  }),
  frag("決済Webhookの再送設計\n失敗時のバックオフと冪等性の扱いを整理して。"),
  frag("terraform/main.tf の差分を説明して", { updatedAt: now - DAY }),
  frag("いつもの締め：テストを追加し既存テストが通ることを確認してください。"),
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
  const sniff = (b64: string) => {
    const head = atob(b64.slice(0, 16));
    if (head.startsWith("\x89PNG")) return "image/png";
    if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
    if (head.startsWith("GIF8")) return "image/gif";
    if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
    return null;
  };
  const w = window as unknown as {
    /** コピーした本文 */
    __mockCopied: string[];
    /** コピーした画像の ID */
    __mockCopiedImages: string[];
    __mockHidden: number;
    /** 書き出したファイル（パス → 中身）。E2E から読み書きする */
    __mockFiles: Record<string, string>;
    /** ホットキーで呼び出したことにする */
    __mockSummon: () => void;
    /** ホットキーを登録できなかったことにする（読み込む前に入れておく） */
    __mockHotkeyProblem?: string;
  };
  w.__mockCopied = [];
  w.__mockCopiedImages = [];
  w.__mockHidden = 0;
  w.__mockFiles = {};
  let summoned: (() => void) | null = null;
  w.__mockSummon = () => summoned?.();
  let lastExport: string | null = null;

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
    async deleteFragment(id) {
      fragments = fragments.filter((f) => f.id !== id);
    },
    async copyFragment(id) {
      const lines = find(id).body.split("\n");
      while (lines.length && !lines[0].trim()) lines.shift();
      const text = lines.join("\n").trimEnd();
      if (!text) throw new Error("本文が空です");
      w.__mockCopied.push(text);
    },
    async addAttachment(fragmentId, name, data) {
      const f = find(fragmentId);
      const mime = sniff(data);
      if (!mime) throw new Error("PNG・JPEG・GIF・WebP の画像だけ添付できます");
      if (f.attachments.length >= 20) throw new Error("画像は 1 つの断片に 20 枚までです");
      const a: Attachment = {
        id: crypto.randomUUID(),
        fragmentId,
        position: f.attachments.length ? f.attachments[f.attachments.length - 1].position + 1 : 0,
        mime,
        name,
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
    async pickExportPath(defaultName) {
      return defaultName;
    },
    async pickImportPath() {
      return lastExport ?? Object.keys(w.__mockFiles)[0] ?? null;
    },
    async exportData(path) {
      const strip = ({ displayTitle: _d, attachments: _a, ...f }: Fragment) => f;
      const attachments = fragments.flatMap((f) =>
        f.attachments.map(({ size: _s, ...a }) => ({ ...a, data: images.get(a.id)!.data })),
      );
      const data = { format: "prompt-memo-export", version: 1, exportedAt: Date.now(), fragments: fragments.map(strip), attachments };
      w.__mockFiles[path] = JSON.stringify(data, null, 2);
      lastExport = path;
      return fragments.length;
    },
    async importData(path) {
      const text = w.__mockFiles[path];
      if (text === undefined) throw new Error(`${path} を読めませんでした`);
      const data = JSON.parse(text);
      if (data.format !== "prompt-memo-export") throw new Error("プロンプトメモの書き出しファイルではありません");
      const sum: ImportSummary = { fragmentsAdded: 0, fragmentsUpdated: 0, fragmentsSkipped: 0, attachmentsAdded: 0 };
      type FileAttachment = Omit<Attachment, "size"> & { data: string };
      const fileImages = (data.attachments ?? []) as FileAttachment[];
      const withImages = (x: Omit<Fragment, "displayTitle" | "attachments">): Fragment => {
        const list = fileImages.filter((a) => a.fragmentId === x.id);
        for (const a of list) images.set(a.id, { mime: a.mime, data: a.data });
        sum.attachmentsAdded += list.length;
        return { ...x, displayTitle: titleOf(x.body), attachments: list.map(({ data, ...a }) => ({ ...a, size: atob(data).length })) };
      };
      for (const x of data.fragments ?? []) {
        const local = fragments.find((y) => y.id === x.id);
        if (!local) (fragments.push(withImages(x)), sum.fragmentsAdded++);
        else if (x.updatedAt > local.updatedAt) (fragments = fragments.map((y) => (y.id === x.id ? withImages(x) : y)), sum.fragmentsUpdated++);
        else sum.fragmentsSkipped++;
      }
      return sum;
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
    async hotkeyProblem() {
      return w.__mockHotkeyProblem ?? null;
    },
    async hideWindow() {
      w.__mockHidden++;
    },
    onSummoned(cb) {
      summoned = cb;
    },
  };
  // Tauri と同じく、戻り値は毎回コピーにする（UI 側の変更がモックの状態に混ざらないように）
  const rec = api as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const k of Object.keys(rec)) {
    if (k.startsWith("on")) continue;
    const fn = rec[k];
    rec[k] = async (...a: unknown[]) => structuredClone(await fn(...a));
  }
  return api;
}
