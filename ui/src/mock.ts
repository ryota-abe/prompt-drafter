// ブラウザで UI を動かすための仮のバックエンド（Tauri の外でだけ使う）。
// 補完の並べ方は Rust 側（drafter-core::complete）を簡略化したもの。

import type { AppState, Backend, Candidate, Fragment, ImportSummary, Kind, RepoStatus, Status, Workspace } from "./api";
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
const commits = [
  { repo: "api", sha: "a1b2c3d4e5f60718", subject: "リトライ回数を設定で変更可能に", time: sec(3 * DAY) },
  { repo: "api", sha: "9f8e7d6c5b4a3921", subject: "決済APIのリトライ時に冪等キーを付与", time: sec(7 * DAY) },
  { repo: "web", sha: "4c5d6e7f8a9b0c1d", subject: "fetch ラッパーにリトライを追加", time: sec(14 * DAY) },
  { repo: "web", sha: "77aa88bb99cc00dd", subject: "ログイン画面のバリデーションを修正", time: sec(DAY) },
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
function frag(body: string, title: string | null, opts: Partial<Fragment> = {}): Fragment {
  const t = opts.updatedAt ?? now - seq * 60_000;
  seq++;
  const f: Fragment = {
    id: `f-${seq}`,
    workspaceId: ws.id,
    title,
    body,
    status: "active",
    pinned: false,
    createdAt: t,
    updatedAt: t,
    lastUsedAt: null,
    lastSentAt: null,
    lastSentTo: null,
    displayTitle: "",
    suggestedTitle: "",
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
  const suggestedTitle = suggest(f.body);
  return { ...f, suggestedTitle, displayTitle: f.title?.trim() ? f.title : suggestedTitle };
}

let fragments: Fragment[] = [
  frag(
    `${tok("f", "web", "src/lib/auth.ts", "auth.ts")} の refreshToken を ${tok("b", "web", "feature/login", "feature/login")} の変更に合わせて修正してください。\nただし `,
    "auth.ts のトークン更新を修正",
  ),
  frag("現状の Playwright 構成を踏まえて、決済画面のE2Eテスト方針を提案してください。", "決済画面のE2Eテスト方針", {
    updatedAt: now - 38 * 60_000,
  }),
  frag("決済Webhookの再送設計について、失敗時のバックオフと冪等性の扱いを整理して。", "決済Webhookの再送設計"),
  frag(`${tok("f", "infra", "terraform/main.tf", "main.tf")} の差分を説明して`, "infra の Terraform 差分を説明", {
    updatedAt: now - DAY,
  }),
  frag(tok("f", "api", "src/errors.ts", "AuthError"), "エラー型"),
  frag(tok("c", "api", "a1b2c3d4e5f60718", "a1b2c3d"), "リトライ処理を入れたコミット", { pinned: true }),
  frag("いつもの締め：テストを追加し既存テストが通ることを確認してください。", "いつもの締め：テスト追加", { pinned: true }),
  ...Array.from({ length: 3 }, (_, i) =>
    frag(`送信済みのプロンプト ${i + 1}`, null, { status: "archived" as Status, lastSentTo: "Cursor", lastSentAt: now - DAY * (i + 2) }),
  ),
];

const recentRefs: string[] = [];
const history = ["TypeError: Cannot read properties of undefined (reading 'token')", "npm run test -- checkout"];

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
    suggestedTitle: null,
    ...c,
  };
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
      return [cand({ kind, section: "ブランチ", label: b.name, repo: b.repo, time: b.time, labelHighlights: hl, insert: tok("b", b.repo, b.name, b.name), suggestedTitle: b.name })];
    });
  } else if (kind === "commit") {
    out = commits.flatMap((c) => {
      const short = c.sha.slice(0, 7);
      const hl = /^[0-9a-f]{4,}$/i.test(q) && c.sha.startsWith(q.toLowerCase()) ? [] : terms(q, c.subject);
      if (!hl) return [];
      return [cand({ kind, section: q ? "コミット（メッセージで一致）" : "コミット", label: short, detail: c.subject, detailHighlights: hl, repo: c.repo, time: c.time, insert: tok("c", c.repo, c.sha, short), suggestedTitle: c.subject })];
    });
  } else if (kind === "file") {
    out = files.flatMap(([repo, path]) => {
      const hl = fuzzy(q, path);
      if (!hl) return [];
      const base = path.split("/").pop()!;
      const dup = files.filter(([, p]) => p.endsWith("/" + base) || p === base).length > 1;
      const label = dup ? path.split("/").slice(-2).join("/") : base;
      return [cand({ kind, section: "ファイル", label, detail: path, detailHighlights: hl, repo, insert: tok("f", repo, path, label), suggestedTitle: path })];
    });
  } else if (kind === "skill") {
    out = skills.flatMap((s) => {
      const hl = fuzzy(q, s.name);
      if (!hl) return [];
      return [cand({ kind, section: "スキル", label: s.name, labelHighlights: hl, repo: s.repo || null, insert: tok("s", s.repo, s.name, s.name), suggestedTitle: s.name })];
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
  const w = window as unknown as { __mockSent: { text: string; keep: boolean }[]; __mockFiles: Record<string, string> };
  w.__mockSent = [];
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
      const strip = ({ displayTitle: _d, suggestedTitle: _s, ...f }: Fragment) => f;
      const data = { format: "prompt-drafter-export", version: 1, exportedAt: Date.now(), workspaces, fragments: fragments.map(strip), sends: [] };
      w.__mockFiles[path] = JSON.stringify(data, null, 2);
      lastExport = path;
      return fragments.length;
    },
    async importData(path) {
      const text = w.__mockFiles[path];
      if (text === undefined) throw new Error(`${path} を読めませんでした`);
      const data = JSON.parse(text);
      if (data.format !== "prompt-drafter-export") throw new Error("プロンプト下書きツールの書き出しファイルではありません");
      const sum: ImportSummary = { workspacesAdded: 0, workspacesSkipped: 0, fragmentsAdded: 0, fragmentsUpdated: 0, fragmentsSkipped: 0, sendsAdded: 0 };
      for (const x of (data.workspaces ?? []) as Workspace[]) {
        if (workspaces.some((y) => y.id === x.id)) sum.workspacesSkipped++;
        else (workspaces.push(x), sum.workspacesAdded++);
      }
      for (const x of (data.fragments ?? []) as Fragment[]) {
        const local = fragments.find((y) => y.id === x.id);
        if (!local) (fragments.push(withTitles(x)), sum.fragmentsAdded++);
        else if (x.updatedAt > local.updatedAt) (fragments = fragments.map((y) => (y.id === x.id ? withTitles(x) : y)), sum.fragmentsUpdated++);
        else sum.fragmentsSkipped++;
      }
      return sum;
    },
    async listFragments(id) {
      return fragments.filter((f) => f.workspaceId === id).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    },
    async createFragment(workspaceId, body, title) {
      const f = frag(body, title, { workspaceId, updatedAt: Date.now() });
      fragments.push(f);
      return f;
    },
    async updateBody(id, body) {
      return find(id).body === body ? find(id) : update(id, { body });
    },
    async setTitle(id, title) {
      return update(id, { title: title?.trim() || null });
    },
    async setPinned(id, pinned) {
      return update(id, { pinned }, false);
    },
    async setStatus(id, s) {
      return update(id, { status: s });
    },
    async duplicate(id) {
      const src = find(id);
      const f = frag(src.body, src.title, { updatedAt: Date.now() });
      fragments.push(f);
      return f;
    },
    async deleteFragment(id) {
      fragments = fragments.filter((f) => f.id !== id);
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
      if (kind) out.push(...search(kind, q, 12));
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
    async send(id, keep) {
      w.__mockSent.push({ text: renderLabels(find(id).body), keep });
      return update(id, { status: keep ? find(id).status : "archived", lastSentAt: Date.now(), lastSentTo: "Cursor" });
    },
    async clipboardHistory() {
      return history;
    },
    async refreshRepos() {},
    async hideWindow() {},
    async setExpanded() {},
    onSummoned() {},
    onIndexUpdated() {},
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
