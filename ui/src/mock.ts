// ブラウザで UI を動かすための仮のバックエンド（Tauri の外でだけ使う）。
// 補完の並べ方は Rust 側（drafter-core::complete）を簡略化したもの。

import type {
  AppState,
  Attachment,
  Backend,
  Candidate,
  CallerInput,
  ConfirmReason,
  Fragment,
  ImportSummary,
  InputSnapshot,
  Kind,
  RepoStatus,
  SendOutcome,
  Status,
  UpdateInfo,
  UpdateStatus,
  Workspace,
} from "./api";
import { encodeToken, parseTokens, renderLabels } from "./tokens";

const now = Date.now();
const sec = (ago: number) => Math.floor((now - ago) / 1000);
const DAY = 86400_000;

const ws: Workspace = {
  id: "ws-1",
  name: "決済リニューアル",
  repos: [
    { name: "api", source: "C:\\src\\api" },
    { name: "web", source: "C:\\src\\web" },
    { name: "infra", source: "https://github.com/example/infra.git" },
  ],
  skillDirs: [],
};

const branches = [
  { repo: "web", name: "feature/login", time: sec(2 * 3600_000) },
  { repo: "api", name: "main", time: sec(5 * 3600_000) },
  { repo: "api", name: "fix/idempotency-key", time: sec(DAY) },
  { repo: "web", name: "main", time: sec(2 * DAY) },
  { repo: "infra", name: "main", time: sec(9 * DAY) },
];
// 各リポジトリの中では子が親より前（`git log --date-order` の順）
const commits: { repo: string; sha: string; subject: string; time: number; parents: string[]; refs: string[] }[] = [
  { repo: "api", sha: "e1f2a3b4c5d6e7f8", subject: "Merge branch 'fix/idempotency-key'", time: sec(2 * DAY), parents: ["a1b2c3d4e5f60718", "9f8e7d6c5b4a3921"], refs: ["main"] },
  { repo: "api", sha: "a1b2c3d4e5f60718", subject: "リトライ回数を設定で変更可能に", time: sec(3 * DAY), parents: ["c0c1c2c3c4c5c6c7"], refs: [] },
  { repo: "api", sha: "9f8e7d6c5b4a3921", subject: "決済APIのリトライ時に冪等キーを付与", time: sec(7 * DAY), parents: ["c0c1c2c3c4c5c6c7"], refs: ["fix/idempotency-key"] },
  { repo: "api", sha: "c0c1c2c3c4c5c6c7", subject: "決済APIの雛形", time: sec(10 * DAY), parents: ["b0b1b2b3b4b5b6b7"], refs: ["tag: v0.1.0"] },
  { repo: "api", sha: "b0b1b2b3b4b5b6b7", subject: "初期コミット", time: sec(12 * DAY), parents: [], refs: [] },
  { repo: "web", sha: "77aa88bb99cc00dd", subject: "ログイン画面のバリデーションを修正", time: sec(DAY), parents: ["5e5f6a6b7c7d8e8f"], refs: ["feature/login"] },
  { repo: "web", sha: "3b3c4d4e5f5a6b6c", subject: "CI を追加", time: sec(2 * DAY), parents: ["4c5d6e7f8a9b0c1d"], refs: ["main"] },
  { repo: "web", sha: "5e5f6a6b7c7d8e8f", subject: "ログインフォームを追加", time: sec(4 * DAY), parents: ["4c5d6e7f8a9b0c1d"], refs: [] },
  { repo: "web", sha: "4c5d6e7f8a9b0c1d", subject: "fetch ラッパーにリトライを追加", time: sec(14 * DAY), parents: ["d0d1d2d3d4d5d6d7"], refs: [] },
  { repo: "web", sha: "d0d1d2d3d4d5d6d7", subject: "初期コミット", time: sec(20 * DAY), parents: [], refs: [] },
];
const files = [
  ["web", "src/lib/auth.ts"],
  ["web", "src/lib/fetch.ts"],
  ["web", "src/pages/checkout.tsx"],
  ["api", "src/auth.ts"],
  ["api", "src/payments/charge.ts"],
  ["api", "src/payments/retry.ts"],
  ["infra", "terraform/main.tf"],
];
const skills = [
  { repo: "api", name: "review" },
  { repo: "", name: "deploy-staging" },
];

const tok = (k: "b" | "c" | "f" | "s", repo: string, value: string, label: string) =>
  encodeToken({ kind: k, repo, value, label });

let seq = 0;
function frag(body: string, opts: Partial<Fragment> = {}): Fragment {
  const t = opts.updatedAt ?? now - seq * 60_000;
  seq++;
  const f: Fragment = {
    id: `f-${seq}`,
    workspaceId: ws.id,
    body,
    status: "active",
    pinned: false,
    createdAt: t,
    updatedAt: t,
    lastUsedAt: null,
    lastSentAt: null,
    lastSentTo: null,
    displayTitle: "",
    origin: null,
    attachments: [],
    ...opts,
  };
  return withTitles(f);
}

function suggest(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "無題";
  const toks = parseTokens(trimmed);
  if (toks.length === 1 && toks[0].from === 0 && toks[0].to === trimmed.length) {
    const t = toks[0].token;
    if (t.kind === "c") return commits.find((c) => c.sha === t.value)?.subject ?? t.label;
    return t.value;
  }
  const line = renderLabels(trimmed.split("\n").find((l) => l.trim()) ?? "").trim().replace(/\s+/g, " ");
  return line.length > 40 ? line.slice(0, 40) + "…" : line;
}

function withTitles(f: Fragment): Fragment {
  return { ...f, displayTitle: suggest(f.body) };
}

let fragments: Fragment[] = [
  frag(
    `${tok("f", "web", "src/lib/auth.ts", "auth.ts")} のトークン更新を修正\n\n${tok("f", "web", "src/lib/auth.ts", "auth.ts")} の refreshToken を ${tok("b", "web", "feature/login", "feature/login")} の変更に合わせて修正してください。\nただし `,
  ),
  frag("決済画面のE2Eテスト方針\n現状の Playwright 構成を踏まえて、決済画面のE2Eテスト方針を提案してください。", {
    updatedAt: now - 38 * 60_000,
  }),
  frag("決済Webhookの再送設計\n失敗時のバックオフと冪等性の扱いを整理して。"),
  frag(`${tok("f", "infra", "terraform/main.tf", "main.tf")} の差分を説明して`, {
    updatedAt: now - DAY,
  }),
  frag(tok("f", "api", "src/errors.ts", "AuthError")),
  frag(tok("c", "api", "a1b2c3d4e5f60718", "a1b2c3d"), { pinned: true }),
  frag("いつもの締め：テストを追加し既存テストが通ることを確認してください。", { pinned: true }),
  ...Array.from({ length: 3 }, (_, i) =>
    frag(`送信済みのプロンプト ${i + 1}`, { status: "archived" as Status, lastSentTo: "Cursor", lastSentAt: now - DAY * (i + 2) }),
  ),
];

const recentRefs: string[] = [];
const history = [
  "TypeError: Cannot read properties of undefined (reading 'token')",
  "npm run test -- checkout",
  "https://github.com/example/infra/pull/42",
];

function fuzzy(q: string, text: string): [number, number][] | null {
  if (!q) return [];
  const t = text.toLowerCase();
  const idx = t.indexOf(q.toLowerCase());
  if (idx >= 0) return [[idx, idx + q.length]];
  let pos = 0;
  const hl: [number, number][] = [];
  for (const ch of q.toLowerCase()) {
    const i = t.indexOf(ch, pos);
    if (i < 0) return null;
    hl.push([i, i + 1]);
    pos = i + 1;
  }
  return hl;
}

function terms(q: string, text: string): [number, number][] | null {
  const out: [number, number][] = [];
  for (const term of q.split(/\s+/).filter(Boolean)) {
    const i = text.toLowerCase().indexOf(term.toLowerCase());
    if (i < 0) return null;
    out.push([i, i + term.length]);
  }
  return out;
}

function cand(c: Partial<Candidate> & Pick<Candidate, "kind" | "section" | "label" | "insert">): Candidate {
  return {
    detail: null,
    repo: null,
    time: null,
    labelHighlights: [],
    detailHighlights: [],
    fragmentId: null,
    pinned: false,
    commit: null,
    ...c,
  };
}

const matchCommit = (q: string, c: (typeof commits)[number]) =>
  /^[0-9a-f]{4,}$/i.test(q) && c.sha.startsWith(q.toLowerCase()) ? [] : terms(q, c.subject);

/** `@c`：リポジトリごとに履歴の順で返し、親を「一致したコミットのうち最も近い祖先」に置き換える */
function commitGraph(q: string): Candidate[] {
  const out: Candidate[] = [];
  for (const repo of ws.repos.map((r) => r.name)) {
    const list = commits.filter((c) => c.repo === repo);
    const bySha = new Map(list.map((c) => [c.sha, c]));
    const matched = new Set(list.filter((c) => matchCommit(q, c)).map((c) => c.sha));
    const parentsOf = (sha: string) => {
      const res: string[] = [];
      const seen = new Set<string>();
      const queue = [...bySha.get(sha)!.parents];
      while (queue.length) {
        const p = queue.shift()!;
        if (seen.has(p)) continue;
        seen.add(p);
        if (matched.has(p)) {
          if (!res.includes(p)) res.push(p);
        } else queue.push(...(bySha.get(p)?.parents ?? []));
      }
      return res;
    };
    for (const c of list) {
      const hl = matchCommit(q, c);
      if (!hl) continue;
      const short = c.sha.slice(0, 7);
      out.push(
        cand({
          kind: "commit",
          section: (q ? "コミット（メッセージで一致）" : "コミット") + ` · ${repo}`,
          label: short,
          detail: c.subject,
          detailHighlights: hl,
          repo,
          time: c.time,
          insert: tok("c", repo, c.sha, short),
          commit: { sha: c.sha, parents: parentsOf(c.sha), refs: c.refs },
        }),
      );
    }
  }
  return out;
}

function search(kind: Kind, q: string, limit: number): Candidate[] {
  const recentRank = (insert: string) => {
    const i = recentRefs.indexOf(insert);
    return i < 0 ? 1e9 : i;
  };
  let out: Candidate[] = [];
  if (kind === "branch") {
    out = branches.flatMap((b) => {
      const hl = fuzzy(q, b.name);
      if (!hl) return [];
      return [cand({ kind, section: "ブランチ", label: b.name, repo: b.repo, time: b.time, labelHighlights: hl, insert: tok("b", b.repo, b.name, b.name) })];
    });
  } else if (kind === "commit") {
    out = commits.flatMap((c) => {
      const short = c.sha.slice(0, 7);
      const hl = matchCommit(q, c);
      if (!hl) return [];
      return [cand({ kind, section: q ? "コミット（メッセージで一致）" : "コミット", label: short, detail: c.subject, detailHighlights: hl, repo: c.repo, time: c.time, insert: tok("c", c.repo, c.sha, short) })];
    });
  } else if (kind === "file") {
    out = files.flatMap(([repo, path]) => {
      const hl = fuzzy(q, path);
      if (!hl) return [];
      const base = path.split("/").pop()!;
      const dup = files.filter(([, p]) => p.endsWith("/" + base) || p === base).length > 1;
      const label = dup ? path.split("/").slice(-2).join("/") : base;
      return [cand({ kind, section: "ファイル", label, detail: path, detailHighlights: hl, repo, insert: tok("f", repo, path, label) })];
    });
  } else if (kind === "skill") {
    out = skills.flatMap((s) => {
      const hl = fuzzy(q.replace(/^\//, ""), s.name);
      if (!hl) return [];
      const label = `/${s.name}`;
      const labelHighlights = hl.map(([a, b]) => [a + 1, b + 1] as [number, number]);
      return [cand({ kind, section: "スキル", label, labelHighlights, repo: s.repo || null, insert: tok("s", s.repo, s.name, label) })];
    });
  } else {
    out = fragments
      .filter((f) => (q ? true : f.status === "active") && terms(q, f.displayTitle + "\n" + renderLabels(f.body)))
      .sort((a, b) => (a.status === b.status ? b.updatedAt - a.updatedAt : a.status === "active" ? -1 : 1))
      .map((f) =>
        cand({ kind, section: f.status === "archived" ? "断片（アーカイブ）" : "断片", label: f.displayTitle, detail: renderLabels(f.body).slice(0, 60), labelHighlights: terms(q, f.displayTitle) ?? [], insert: f.body, fragmentId: f.id, pinned: f.pinned }),
      );
  }
  if (kind !== "fragment") out.sort((a, b) => recentRank(a.insert) - recentRank(b.insert) || (b.time ?? 0) - (a.time ?? 0));
  return out.slice(0, limit);
}

// ---- 呼び出し元の入力の取り込み（drafter-core::caller を簡略化したもの） ----

const MAX_IMPORT_CHARS = 10_000;

function normalize(s: string) {
  return s.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
}

function snapshot(i: InputSnapshot): InputSnapshot {
  let after = normalize(i.after);
  if (after.endsWith("\n")) after = after.slice(0, -1);
  return { before: normalize(i.before), selected: normalize(i.selected), after };
}

const inputText = (i: InputSnapshot) => i.before + i.selected + i.after;
const sameInput = (a: InputSnapshot, b: InputSnapshot) => a.before === b.before && a.selected === b.selected && a.after === b.after;

/** 差分（貼る文字列）。取り込んだまま変えていなければ "unchanged"、差分で送れなければ null */
function planSend(o: InputSnapshot, rendered: string): string | "unchanged" | null {
  const f = normalize(rendered);
  if (f === inputText(o)) return "unchanged";
  if (f.length < o.before.length + o.after.length || !f.startsWith(o.before) || !f.endsWith(o.after)) return null;
  const x = f.slice(o.before.length, f.length - o.after.length);
  return x ? x : null;
}

const kindLetter: Record<Kind, string> = { branch: "b", commit: "c", file: "f", skill: "s", fragment: "n" };

function status(): RepoStatus[] {
  return ws.repos.map((r) => ({ repo: r.name, source: r.source, state: "ready", message: null, indexedAt: now }));
}

export function mockBackend(): Backend {
  const workspaces = [ws];
  let current: string | null = ws.id;
  const find = (id: string) => {
    const f = fragments.find((x) => x.id === id);
    if (!f) throw new Error("断片が見つかりません");
    return f;
  };
  const update = (id: string, patch: Partial<Fragment>, touch = true) => {
    const f = withTitles({ ...find(id), ...patch, ...(touch ? { updatedAt: Date.now() } : {}) });
    fragments = fragments.map((x) => (x.id === id ? f : x));
    return f;
  };
  const state = (): AppState => ({
    workspaces,
    currentWorkspaceId: current,
    target: { handle: 1, title: "auth.ts - web - Cursor", app: "Cursor", displayName: "Cursor" },
    repoStatus: status(),
  });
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
    __mockSent: { text: string; keep: boolean; selectAll: boolean; images?: number }[];
    __mockCopied: string[];
    __mockCopiedImages: string[];
    __mockHidden: number;
    __mockFiles: Record<string, string>;
    /** 呼び出し元の入力欄の今の中身（送るときに読み直す）。null は読めない */
    __mockCaller: InputSnapshot | null;
    /** ホットキーで呼び出したことにする。input は呼び出し元のテキスト欄の中身（テキスト欄でなければ null） */
    __mockSummon: (input: InputSnapshot | null) => void;
    /** 次に確かめたときに見つかることにする新しいバージョン */
    __mockUpdate: UpdateInfo | null;
    /** 定期的な確認で見つかったことにする（update-available） */
    __mockUpdateFound: (u: UpdateInfo) => void;
    /** installUpdate が呼ばれた回数と、失敗させるときの理由 */
    __mockInstalled: number;
    __mockInstallError: string | null;
    /** 次の送信で起きたことにする貼り付けの失敗（1 回で戻る） */
    __mockPasteFailure: "notPasted" | "mismatch" | "selectFailed" | null;
    /** 送信にかかる時間（ms）。二重に送らないことを確かめるため */
    __mockSendDelay: number;
  };
  w.__mockSent = [];
  w.__mockCopied = [];
  w.__mockCopiedImages = [];
  w.__mockHidden = 0;
  w.__mockCaller = null;
  w.__mockPasteFailure = null;
  w.__mockSendDelay = 0;
  w.__mockUpdate = null;
  w.__mockInstalled = 0;
  w.__mockInstallError = null;
  let updateFound: ((u: UpdateInfo) => void) | null = null;
  let knownUpdate: UpdateInfo | null = null;
  w.__mockUpdateFound = (u) => {
    knownUpdate = u;
    updateFound?.(u);
  };
  const updateStatus = (): UpdateStatus => ({ current: "0.1.0", kind: "nsis", available: knownUpdate, installing: false });
  let summoned: ((s: AppState, input: CallerInput | null) => void) | null = null;
  let lastInput: InputSnapshot | null = null;
  w.__mockSummon = (raw) => {
    lastInput = raw && snapshot(raw);
    w.__mockCaller = raw;
    const text = lastInput ? inputText(lastInput) : "";
    const input = lastInput && { ...lastInput, importable: !text.includes("\ufffc") && [...text].length <= MAX_IMPORT_CHARS };
    summoned?.(structuredClone(state()), input);
  };
  // 書き出したファイル（パス → 中身）。E2E から読み書きする
  w.__mockFiles = {};
  let lastExport: string | null = null;
  const api: Backend = {
    async getState() {
      return state();
    },
    async setCurrentWorkspace(id) {
      current = id;
    },
    async saveWorkspace(x) {
      const i = workspaces.findIndex((y) => y.id === x.id);
      if (i >= 0) workspaces[i] = x;
      else workspaces.push(x);
      return x;
    },
    async deleteWorkspace(id) {
      const i = workspaces.findIndex((y) => y.id === id);
      if (i >= 0) workspaces.splice(i, 1);
    },
    async importCodeWorkspace(path) {
      return { id: `ws-${Date.now()}`, name: path.replace(/.*[\\/]/, "").replace(/\.code-workspace$/, ""), repos: [], skillDirs: [] };
    },
    async pickCodeWorkspace() {
      return null;
    },
    async pickExportPath(defaultName) {
      return defaultName;
    },
    async pickImportPath() {
      return lastExport ?? Object.keys(w.__mockFiles)[0] ?? null;
    },
    async exportData(path) {
      const strip = ({ displayTitle: _d, attachments: _a, ...f }: Fragment) => f;
      const attachments = fragments.flatMap((f) => f.attachments.map((a) => ({ ...a, size: undefined, data: images.get(a.id)!.data })));
      const data = { format: "prompt-drafter-export", version: 2, exportedAt: Date.now(), workspaces, fragments: fragments.map(strip), sends: [], attachments };
      w.__mockFiles[path] = JSON.stringify(data, null, 2);
      lastExport = path;
      return fragments.length;
    },
    async importData(path) {
      const text = w.__mockFiles[path];
      if (text === undefined) throw new Error(`${path} を読めませんでした`);
      const data = JSON.parse(text);
      if (data.format !== "prompt-drafter-export") throw new Error("プロンプト下書きツールの書き出しファイルではありません");
      const sum: ImportSummary = { workspacesAdded: 0, workspacesSkipped: 0, fragmentsAdded: 0, fragmentsUpdated: 0, fragmentsSkipped: 0, sendsAdded: 0, attachmentsAdded: 0 };
      type FileAttachment = Attachment & { data: string };
      const fileImages = (data.attachments ?? []) as FileAttachment[];
      const withImages = (x: Fragment): Fragment => {
        const list = fileImages.filter((a) => a.fragmentId === x.id);
        for (const a of list) images.set(a.id, { mime: a.mime, data: a.data });
        sum.attachmentsAdded += list.length;
        return withTitles({ ...x, attachments: list.map(({ data, ...a }) => ({ ...a, size: atob(data).length })) });
      };
      for (const x of (data.workspaces ?? []) as Workspace[]) {
        if (workspaces.some((y) => y.id === x.id)) sum.workspacesSkipped++;
        else (workspaces.push(x), sum.workspacesAdded++);
      }
      for (const x of (data.fragments ?? []) as Fragment[]) {
        const local = fragments.find((y) => y.id === x.id);
        if (!local) (fragments.push(withImages(x)), sum.fragmentsAdded++);
        else if (x.updatedAt > local.updatedAt) (fragments = fragments.map((y) => (y.id === x.id ? withImages(x) : y)), sum.fragmentsUpdated++);
        else sum.fragmentsSkipped++;
      }
      return sum;
    },
    async listFragments(id) {
      return fragments.filter((f) => f.workspaceId === id).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    },
    async createFragment(workspaceId, body) {
      const f = frag(body, { workspaceId, updatedAt: Date.now() });
      fragments.push(f);
      return f;
    },
    async updateBody(id, body) {
      return find(id).body === body ? find(id) : update(id, { body });
    },
    async setPinned(id, pinned) {
      return update(id, { pinned }, false);
    },
    async setStatus(id, s) {
      return update(id, { status: s });
    },
    async duplicate(id) {
      const src = find(id);
      const attachments = src.attachments.map((a) => {
        const copy = { ...a, id: crypto.randomUUID() };
        images.set(copy.id, images.get(a.id)!);
        return copy;
      });
      const f = frag(src.body, { updatedAt: Date.now(), attachments });
      fragments.push(f);
      return f;
    },
    async deleteFragment(id) {
      fragments = fragments.filter((f) => f.id !== id);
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
    async complete(_ws, kind, query) {
      const q = query.trim();
      const out: Candidate[] = [];
      if (kind !== "fragment") {
        const letter = kind ? kindLetter[kind] : null;
        for (const f of fragments.filter((f) => f.pinned && f.status === "active")) {
          const toks = parseTokens(f.body);
          if (letter && !toks.some((t) => t.token.kind === letter)) continue;
          if (!terms(q, f.displayTitle + "\n" + renderLabels(f.body))) continue;
          const single = toks.length === 1 && f.body.trim() === f.body.slice(toks[0].from, toks[0].to);
          out.push(cand({ kind: "fragment", section: "断片（ピン留め）", label: single ? toks[0].token.label : f.displayTitle, detail: single ? f.displayTitle : null, repo: single ? toks[0].token.repo : null, insert: f.body, fragmentId: f.id, pinned: true }));
        }
      }
      if (kind === "commit") out.push(...commitGraph(q));
      else if (kind) out.push(...search(kind, q, 12));
      else for (const k of ["branch", "commit", "file", "skill", "fragment"] as Kind[]) out.push(...search(k, q, 3));
      return out;
    },
    async touchRef(_ws, token) {
      const i = recentRefs.indexOf(token);
      if (i >= 0) recentRefs.splice(i, 1);
      recentRefs.unshift(token);
    },
    async touchFragment(id) {
      update(id, { lastUsedAt: Date.now() }, false);
    },
    async send(id, keep, mode = "auto"): Promise<SendOutcome> {
      const f = find(id);
      const text = renderLabels(f.body);
      if (mode === "copy") {
        w.__mockCopied.push(text);
        return { kind: "copied", fragment: f };
      }
      const target = state().target!;
      const confirm = (reason: ConfirmReason): SendOutcome => ({ kind: "confirm", reason, canReplace: true });
      let paste = text;
      if (mode === "auto" && f.origin) {
        if (f.origin.window !== target.handle) return confirm("targetChanged");
        const plan = planSend(f.origin, text);
        if (plan === "unchanged" && !f.attachments.length) return { kind: "unchanged" };
        if (plan === null) return confirm("edited");
        if (!w.__mockCaller) return confirm("unreadable");
        if (!sameInput(snapshot(w.__mockCaller), f.origin)) return confirm("inputChanged");
        paste = plan === "unchanged" ? "" : plan;
      }
      if (w.__mockSendDelay) await new Promise((r) => setTimeout(r, w.__mockSendDelay));
      const failure = w.__mockPasteFailure;
      w.__mockPasteFailure = null;
      if (failure === "selectFailed" && mode === "replaceAll") return confirm("selectFailed");
      if (failure === "notPasted") return { kind: "notPasted" };
      const images = failure === "mismatch" ? 0 : f.attachments.length;
      w.__mockSent.push({ text: paste, keep, selectAll: mode === "replaceAll", ...(images ? { images } : {}) });
      const sent = { lastSentAt: Date.now(), lastSentTo: target.displayName, origin: null };
      if (failure === "mismatch") return { kind: "mismatch", fragment: update(id, sent) };
      const fragment = update(id, { status: keep ? f.status : "archived", ...sent });
      return { kind: "sent", fragment, images, imageNote: null };
    },
    async importCaller(workspaceId, reuseId) {
      if (!lastInput) throw new Error("呼び出し元の入力がありません");
      const text = inputText(lastInput);
      const ok = text !== "" && !text.includes("\ufffc") && [...text].length <= MAX_IMPORT_CHARS;
      const target = state().target!;
      const origin = ok ? { window: target.handle, app: target.app, ...lastInput } : null;
      const body = ok ? text : "";
      if (reuseId) return update(reuseId, { body, origin });
      const f = frag(body, { workspaceId, updatedAt: Date.now(), origin });
      fragments.push(f);
      return f;
    },
    async clipboardHistory(limit) {
      return history.slice(0, limit);
    },
    async refreshRepos() {},
    async hideWindow() {
      w.__mockHidden++;
    },
    async setExpanded() {},
    async getUiSetting(key) {
      try {
        return localStorage.getItem(`drafter.ui.${key}`);
      } catch {
        return null;
      }
    },
    async setUiSetting(key, value) {
      try {
        localStorage.setItem(`drafter.ui.${key}`, value);
      } catch {}
    },
    onSummoned(cb) {
      summoned = cb;
    },
    onIndexUpdated() {},
    async updateStatus() {
      return updateStatus();
    },
    async checkUpdate() {
      knownUpdate = w.__mockUpdate;
      return updateStatus();
    },
    async installUpdate() {
      w.__mockInstalled++;
      if (w.__mockInstallError) throw new Error(w.__mockInstallError);
    },
    onUpdateAvailable(cb) {
      updateFound = cb;
    },
    onUpdateInstalling() {},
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
