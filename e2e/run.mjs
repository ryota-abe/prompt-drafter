// ブラウザ（モックのバックエンド）で UI の主な操作を確かめる。
//   npm run e2e
// Playwright は devDependencies に入れていない。グローバルに入っているもの
// （NODE_PATH）か、`npm i -D playwright` したものを使う。

import { createRequire } from "node:module";
import { createServer } from "vite";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
function loadPlaywright() {
  const roots = [import.meta.url, ...(process.env.NODE_PATH ?? "").split(":").filter(Boolean).map((p) => p + "/")];
  for (const r of roots) {
    try {
      return createRequire(r)("playwright");
    } catch {}
  }
  return require("playwright");
}
const { chromium } = loadPlaywright();

const server = await createServer({ configFile: "vite.config.ts", server: { port: 1421, strictPort: false } });
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch();
let failed = 0;

async function test(name, fn) {
  const page = await browser.newPage({ viewport: { width: 640, height: 420 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(url);
    await page.waitForSelector(".cm-content");
    await page.waitForTimeout(150);
    await fn(page);
    assert.deepEqual(errors, []);
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message.split("\n").join("\n     ")}`);
  } finally {
    await page.close();
  }
}

const doc = (page) => page.evaluate(() => document.querySelector(".cm-content").innerText);

await test("@c でコミットを検索してチップを挿入する", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("@c 冪等");
  await page.waitForSelector(".at-item");
  const labels = await page.$$eval(".at-item .at-label", (els) => els.map((e) => e.textContent));
  assert.deepEqual(labels, ["9f8e7d6"]);
  await page.keyboard.press("Enter");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  assert.ok((await doc(page)).includes("ただし 9f8e7d6"));
  assert.equal(await page.locator(".cm-content .chip", { hasText: "9f8e7d6" }).count(), 1);
});

await test("@c はコミットを git log --graph のようなツリーで出す", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("@c ");
  await page.waitForSelector(".at-item.graph-row");
  const sections = await page.$$eval(".at-section", (els) => els.map((e) => e.textContent));
  assert.ok(sections.includes("コミット · api") && sections.includes("コミット · web"), String(sections));
  const rows = await page.$$eval(".at-item.graph-row", (els) =>
    els.map((e) => ({
      label: e.querySelector(".at-label").textContent,
      refs: [...e.querySelectorAll(".ref-badge")].map((b) => b.textContent),
      lanes: Number(e.querySelector("svg.graph").getAttribute("width")) / 12,
      merge: !!e.querySelector(".g-merge"),
    })),
  );
  // 履歴の順（マージ → 両側 → 分岐元）。マージは 2 列に分かれる
  assert.deepEqual(rows.slice(0, 4).map((r) => r.label), ["e1f2a3b", "a1b2c3d", "9f8e7d6", "c0c1c2c"]);
  assert.deepEqual(rows[0].refs, ["main"]);
  assert.equal(rows[0].merge, true);
  assert.deepEqual(rows.map((r) => r.lanes).slice(0, 5), [2, 2, 2, 2, 2]);
  assert.deepEqual(rows[3].refs, ["v0.1.0"]);
  // 絞り込んでも一致したもの同士を線でつなぐ
  await page.keyboard.type("リトライ");
  await page.waitForFunction(() => [...document.querySelectorAll(".at-section")].some((e) => e.textContent.includes("メッセージで一致")));
  const labels = await page.$$eval(".at-item.graph-row .at-label", (els) => els.map((e) => e.textContent));
  assert.deepEqual(labels, ["a1b2c3d", "9f8e7d6", "4c5d6e7"]);
});

await test("Tab で種類を切り替え、Esc で閉じる", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("@");
  await page.waitForSelector(".at-tab.on");
  assert.equal(await page.textContent(".at-tab.on"), "すべて");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => document.querySelector(".at-tab.on")?.textContent === "b ブランチ");
  assert.ok((await doc(page)).endsWith("@b "));
  await page.keyboard.press("Escape");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  // 閉じても文字はそのまま
  assert.ok((await doc(page)).endsWith("@b "));
});

await test("/ でスキルを検索し、スラッシュ付きで挿入する", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" /rev");
  await page.waitForSelector(".at-item");
  const labels = await page.$$eval(".at-item .at-label", (els) => els.map((e) => e.textContent));
  assert.deepEqual(labels, ["/review"]);
  assert.equal(await page.textContent(".at-tab.on"), "s スキル");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  assert.equal(await page.locator(".cm-content .chip", { hasText: "/review" }).count(), 1);
  // 送る文字列もスラッシュ付き
  await page.keyboard.press("Control+Shift+Enter");
  await page.waitForSelector(".toast");
  const sent = await page.evaluate(() => window.__mockSent);
  assert.ok(sent[0].text.trimEnd().endsWith(" /review"), sent[0].text);
});

await test("語の途中の / や、該当するスキルがない / では候補を出さない", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" src/lib");
  await page.waitForTimeout(150);
  assert.equal(await page.isVisible(".at-popup"), false);
  await page.keyboard.type(" /zzz");
  await page.waitForTimeout(150);
  assert.equal(await page.isVisible(".at-popup"), false);
  // 隠れているポップアップに Enter を取られない
  await page.keyboard.press("Enter");
  await page.keyboard.type("次の行");
  assert.ok((await doc(page)).includes("/zzz\n次の行"));
});

await test("Shift+Enter で挿入と同時に断片として保存する", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("@b login");
  await page.waitForSelector(".at-item");
  const before = await page.locator("#nav .row").count();
  await page.keyboard.press("Shift+Enter");
  await page.waitForFunction((n) => document.querySelectorAll("#nav .row").length === n + 1, before);
  assert.ok((await doc(page)).includes("feature/login"));
});

const selectedTitle = (page) => page.textContent("#nav .row.selected .row-title");

await test("Ctrl+Enter で送信してアーカイブし、次の断片を開く", async (page) => {
  const title = await selectedTitle(page);
  assert.equal(title, "auth.ts のトークン更新を修正");
  await page.click(".cm-content");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast");
  const sent = await page.evaluate(() => window.__mockSent);
  assert.equal(sent.length, 1);
  // 1行目（タイトル）も本文の一部として送る
  assert.ok(sent[0].text.startsWith("auth.ts のトークン更新を修正\n\nauth.ts の refreshToken を feature/login"));
  assert.equal(sent[0].keep, false);
  assert.notEqual(await selectedTitle(page), title);
  assert.ok((await page.textContent(".nav-filter")).includes("アーカイブ 4"));
});

await test("Ctrl+Shift+Enter は残して送信する", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+Shift+Enter");
  await page.waitForSelector(".toast");
  const sent = await page.evaluate(() => window.__mockSent);
  assert.equal(sent[0].keep, true);
  assert.ok((await page.textContent(".nav-filter")).includes("アーカイブ 3"));
});

await test("一覧の行のホバーアイコンでアーカイブ・ピン留めする", async (page) => {
  const rowCount = () => page.evaluate(() => document.querySelectorAll("#nav .row").length);
  const archiveCount = async () => Number((await page.textContent(".nav-filter")).match(/\d+/)[0]);
  const n = await rowCount();
  const a = await archiveCount();
  const row = page.locator("#nav .row").nth(1);
  const archiveBtn = row.locator(".row-action[title=アーカイブ]");
  assert.equal(await archiveBtn.isVisible(), false);
  await row.hover();
  assert.equal(await archiveBtn.isVisible(), true);
  await archiveBtn.click();
  await page.waitForFunction((n) => document.querySelectorAll("#nav .row").length === n - 1, n);
  assert.equal(await archiveCount(), a + 1);

  const last = page.locator("#nav .row").last();
  const id = await last.getAttribute("data-id");
  await last.hover();
  await last.locator(".row-action[title=ピン留め]").click();
  const pinned = page.locator(`#nav .row[data-id="${id}"]`);
  await pinned.hover();
  assert.equal(await pinned.locator(".row-action[aria-pressed=true]").getAttribute("title"), "ピン留めを外す");
  assert.ok((await page.textContent("#nav .nav-body")).startsWith("ピン留め"));
});

await test("アーカイブ一覧のホバーアイコンで作業中に戻す", async (page) => {
  await page.click(".nav-filter");
  const n = await page.evaluate(() => document.querySelectorAll("#nav .row").length);
  const row = page.locator("#nav .row").first();
  await row.hover();
  await row.locator(".row-action[title=作業中に戻す]").click();
  await page.waitForFunction((n) => document.querySelectorAll("#nav .row").length === n - 1, n);
  assert.ok((await page.textContent(".nav-filter")).includes("作業中に戻る"));
});

await test("Ctrl+P で断片を検索して開く", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+p");
  await page.waitForSelector("#switch-input:focus");
  await page.keyboard.type("Webhook");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#switcher", { state: "hidden" });
  assert.equal(await selectedTitle(page), "決済Webhookの再送設計");
});

await test("Ctrl+P の「最近コピーしたもの」から断片を作る", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+p");
  await page.waitForSelector(".switch-item.clip");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#switcher", { state: "hidden" });
  assert.ok((await doc(page)).startsWith("TypeError"));
});

await test("Ctrl+Shift+S で選択範囲を新しい断片にする", async (page) => {
  await page.click(".cm-content");
  const before = await page.locator("#nav .row").count();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+Shift+S");
  await page.waitForFunction((n) => document.querySelectorAll("#nav .row").length === n + 1, before);
});

await test("本文の1行目がタイトルになる", async (page) => {
  await page.click(".nav-head .icon-button");
  await page.keyboard.type("\n新しいプロンプトの1行目\n2行目");
  await page.waitForFunction(() => document.querySelector("#nav .row.selected .row-title")?.textContent === "新しいプロンプトの1行目");
  // 空行を飛ばした最初の行を太字で見せる
  assert.equal(await page.textContent(".cm-title-line"), "新しいプロンプトの1行目");
  assert.ok((await page.textContent("#nav .row.selected .row-preview")).endsWith("· 2行目"));
});

await test("ヘッダーの大部分を掴んでウィンドウを動かせる", async (page) => {
  const ratio = await page.evaluate(() => {
    const r = document.getElementById("header").getBoundingClientRect();
    let hit = 0;
    for (let x = 0; x < r.width; x++) {
      if (document.elementFromPoint(x, r.top + r.height / 2)?.hasAttribute("data-tauri-drag-region")) hit++;
    }
    return hit / r.width;
  });
  assert.ok(ratio > 0.5, `ドラッグできる幅が ${Math.round(ratio * 100)}% しかない`);
});

await test("Ctrl+B で一覧を隠す", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), false);
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), true);
});

const editorFont = (page) => page.evaluate(() => getComputedStyle(document.querySelector("#editor .cm-scroller")).fontFamily);

async function openDisplay(page) {
  await page.click("#ws-button");
  await page.click("#ws-menu .menu-item:has-text('表示設定')");
  await page.waitForSelector("#display[open]");
}

await test("表示設定でエディタのフォントを選び、既定のフォントを代替に付ける", async (page) => {
  const before = await editorFont(page);
  assert.ok(before.startsWith('"Yu Gothic UI"'), before);
  await openDisplay(page);
  await page.selectOption("#editor-font", "Meiryo");
  await page.click("#display button[type=submit]");
  await page.waitForSelector("#display", { state: "hidden" });
  // 選んだフォントのあとに既定の並びが続く（入っていなければそちらで表示される）
  assert.equal(await editorFont(page), `Meiryo, ${before}`);
  // UI の他の部分は変えない
  assert.ok((await page.evaluate(() => getComputedStyle(document.body).fontFamily)).startsWith('"Yu Gothic UI"'));
  // 開き直すと保存した値が選ばれている
  await openDisplay(page);
  assert.equal(await page.inputValue("#editor-font"), "Meiryo");
  assert.equal(await page.inputValue("#editor-font-size"), "14");
});

const editorSize = (page) => page.evaluate(() => getComputedStyle(document.querySelector("#editor .cm-editor")).fontSize);
const chipSize = (page) => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("#editor .chip")).fontSize));

await test("表示設定でエディタの文字サイズを変え、チップも合わせて大きくする", async (page) => {
  assert.equal(await editorSize(page), "14px");
  const chipBefore = await chipSize(page);
  await openDisplay(page);
  await page.selectOption("#editor-font-size", "18");
  await page.click("#display button[type=submit]");
  await page.waitForSelector("#display", { state: "hidden" });
  assert.equal(await editorSize(page), "18px");
  assert.ok((await chipSize(page)) > chipBefore);
  // UI の他の部分は変えない
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).fontSize), "13px");
  await openDisplay(page);
  assert.equal(await page.inputValue("#editor-font-size"), "18");
});

await test("表示設定をキャンセルすると元のフォントと文字サイズに戻す", async (page) => {
  const before = await editorFont(page);
  await openDisplay(page);
  await page.selectOption("#editor-font", "Yu Mincho");
  await page.selectOption("#editor-font-size", "22");
  // 選んだ時点でエディタにも反映して見比べられる
  assert.ok((await editorFont(page)).startsWith('"Yu Mincho"'));
  assert.equal(await editorSize(page), "22px");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#display", { state: "hidden" });
  // close イベントはダイアログが閉じたあとに届く
  await page.waitForFunction((b) => getComputedStyle(document.querySelector("#editor .cm-scroller")).fontFamily === b, before, { timeout: 2000 });
  assert.equal(await editorSize(page), "14px");
});

await test("データを書き出し、別の PC で書いた断片を読み込む", async (page) => {
  await page.click("#ws-button");
  await page.click("#export-data");
  await page.waitForSelector(".toast", { hasText: "書き出しました" });
  const files = await page.evaluate(() => window.__mockFiles);
  const [name] = Object.keys(files);
  assert.match(name, /^prompt-drafter-\d{8}\.json$/);
  const data = JSON.parse(files[name]);
  assert.equal(data.format, "prompt-drafter-export");
  assert.equal(data.workspaces[0].name, "決済リニューアル");
  assert.ok(data.fragments.some((f) => f.body.startsWith("決済Webhookの再送設計\n")));

  // 別の PC で断片を1つ足したファイルにする
  const t = Date.now();
  data.fragments.push({ ...data.fragments[0], id: "from-other-pc", body: "別の PC で書いた断片\n向こうで書いた", pinned: false, status: "active", createdAt: t, updatedAt: t });
  await page.evaluate(([n, text]) => (window.__mockFiles[n] = text), [name, JSON.stringify(data)]);

  const before = await page.locator("#nav .row").count();
  await page.click("#ws-button");
  await page.click("#import-data");
  await page.waitForSelector(".toast", { hasText: "断片 1 件を追加しました" });
  assert.equal(await page.locator("#nav .row").count(), before + 1);
  assert.equal(await page.locator("#nav .row", { hasText: "別の PC で書いた断片" }).count(), 1);

  // もう一度読み込んでも増えない
  await page.click("#ws-button");
  await page.click("#import-data");
  await page.waitForSelector(".toast", { hasText: "新しいデータはありませんでした" });
  assert.equal(await page.locator("#nav .row").count(), before + 1);
});

// ---- Vim ----

// ---- 過去の入力からの補完 ----

const ghost = (page) => page.evaluate(() => document.querySelector("#editor .cm-ghost")?.textContent ?? null);
const hiddenCount = (page) => page.evaluate(() => window.__mockHidden);
/** 本文（ゴーストテキストを除く） */
const text = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("#editor .cm-line")]
      .map((l) => {
        const c = l.cloneNode(true);
        c.querySelectorAll(".cm-ghost").forEach((g) => g.remove());
        return c.textContent;
      })
      .join("\n"),
  );

/** 設定（除外リストなど）を消して、新しい断片で書き始める */
async function freshFragment(page) {
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector(".cm-content");
  await page.waitForTimeout(150);
  await page.click(".cm-content");
  await page.keyboard.press("Control+n");
  await page.waitForSelector("#editor .cm-placeholder");
}

await test("過去の断片から続きをゴーストテキストで出し、Ctrl+→ で 1 語ずつ、Tab で全部確定する", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("現");
  assert.equal(await ghost(page), null);
  await page.keyboard.type("状");
  assert.equal(await ghost(page), "の Playwright 構成を踏まえて、決済画面のE2Eテスト方針を提案してください。");
  await page.keyboard.press("Control+ArrowRight");
  assert.equal(await text(page), "現状の");
  await page.keyboard.press("Control+ArrowRight");
  assert.equal(await text(page), "現状の Playwright");
  assert.equal(await ghost(page), " 構成を踏まえて、決済画面のE2Eテスト方針を提案してください。");
  await page.keyboard.press("Tab");
  assert.equal(await text(page), "現状の Playwright 構成を踏まえて、決済画面のE2Eテスト方針を提案してください。");
  assert.equal(await ghost(page), null);
});

await test("ゴーストテキストは行の途中や @ 補完の最中には出さない", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("現状");
  assert.ok(await ghost(page));
  await page.keyboard.press("ArrowLeft");
  assert.equal(await ghost(page), null);
  await page.keyboard.press("End");
  await page.keyboard.type(" @b ma");
  await page.waitForSelector(".at-item");
  assert.equal(await ghost(page), null);
});

await test("https:// を省いて打った URL をクリップボード履歴から補完する", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("github.com/ex");
  assert.equal(await ghost(page), "ample/infra/pull/42");
  await page.keyboard.press("Tab");
  assert.equal(await text(page), "https://github.com/example/infra/pull/42");
});

await test("Ctrl+Space の一覧で部分一致の候補を選んで挿入する", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("見て pull");
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup .at-item");
  const first = await page.textContent(".hist-popup .at-item.selected .at-label");
  assert.equal(first, "https://github.com/example/infra/pull/42");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".hist-popup", { state: "hidden" });
  assert.equal(await text(page), "見て https://github.com/example/infra/pull/42");
  // 行の候補は、一致したところから行末までを入れる。Tab で種類を絞れる
  await page.keyboard.press("Enter");
  await page.keyboard.type("提案して");
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup .at-item");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.textContent(".hist-popup .at-tab.on"), "行");
  await page.keyboard.press("Enter");
  assert.ok((await text(page)).endsWith("\n提案してください。"), await text(page));
  // Esc は一覧だけを閉じる（小窓は隠さない）
  await page.keyboard.press("Control+j");
  await page.waitForSelector(".hist-popup .at-tabs");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".hist-popup", { state: "hidden" });
  assert.equal(await hiddenCount(page), 0);
});

await test("一覧で Shift+Delete を押した候補は、以後ゴーストテキストにも一覧にも出さない", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("infra/pull");
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup .at-item");
  assert.equal(await page.textContent(".hist-popup .at-item.selected .at-label"), "https://github.com/example/infra/pull/42");
  await page.keyboard.press("Shift+Delete");
  await page.locator(".toast", { hasText: "候補から除外しました" }).waitFor();
  assert.equal(await page.locator(".hist-popup .at-item", { hasText: "pull/42" }).count(), 0);
  await page.keyboard.press("Escape");
  // 再読み込みしても残る
  await page.reload();
  await page.waitForSelector(".cm-content");
  await page.waitForTimeout(150);
  await page.click(".cm-content");
  await page.keyboard.press("Control+n");
  await page.keyboard.type("github.com/ex");
  assert.equal(await ghost(page), null);
  await page.evaluate(() => localStorage.clear());
});

await test("表示設定でゴーストテキストを切れる", async (page) => {
  await freshFragment(page);
  await openDisplay(page);
  assert.equal(await page.isChecked("#ghost-on"), true);
  await page.uncheck("#ghost-on");
  await page.click("#display button[type=submit]");
  await page.waitForSelector("#display", { state: "hidden" });
  await page.click(".cm-content");
  await page.keyboard.type("現状");
  assert.equal(await ghost(page), null);
  // 一覧は使える
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup .at-item");
  await page.evaluate(() => localStorage.clear());
});

const vimMode = (page) => page.textContent("#vim-toggle");
const hidden = (page) => page.evaluate(() => window.__mockHidden);

async function vimOn(page) {
  await page.click("#vim-toggle");
  await page.waitForFunction(() => document.querySelector("#vim-toggle")?.textContent === "NORMAL");
  await page.click(".cm-content");
}

await test("Vim：右下のボタンで切り替え、設定は再読み込み後も残る", async (page) => {
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector(".cm-content");
  assert.equal(await vimMode(page), "Vim");
  await vimOn(page);
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#vim-toggle")?.textContent === "NORMAL");
  await page.click("#vim-toggle");
  assert.equal(await vimMode(page), "Vim");
  await page.reload();
  await page.waitForSelector(".cm-content");
  await page.waitForTimeout(100);
  assert.equal(await vimMode(page), "Vim");
});

await test("Vim：挿入モードの Esc はノーマルへ戻り、ノーマルの Esc で小窓を隠す", async (page) => {
  await vimOn(page);
  await page.keyboard.press("G");
  await page.keyboard.press("o");
  assert.equal(await vimMode(page), "INSERT");
  await page.keyboard.type("追記した行");
  await page.keyboard.press("Escape");
  assert.equal(await vimMode(page), "NORMAL");
  assert.equal(await hidden(page), 0);
  assert.ok((await doc(page)).endsWith("追記した行"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.__mockHidden === 1);
});

await test("Vim：ビジュアルモードと入力途中のコマンドでも Esc で隠さない", async (page) => {
  await vimOn(page);
  await page.keyboard.press("v");
  assert.equal(await vimMode(page), "VISUAL");
  await page.keyboard.press("Escape");
  assert.equal(await vimMode(page), "NORMAL");
  await page.keyboard.press("d");
  await page.keyboard.press("Escape");
  await page.keyboard.press(":");
  await page.waitForSelector(".cm-vim-panel input");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(50);
  assert.equal(await hidden(page), 0);
});

await test("Vim：dd で行を消し、u で戻す", async (page) => {
  await vimOn(page);
  const before = await doc(page);
  await page.keyboard.press("g");
  await page.keyboard.press("g");
  await page.keyboard.press("d");
  await page.keyboard.press("d");
  assert.notEqual(await doc(page), before);
  await page.keyboard.press("u");
  assert.equal(await doc(page), before);
});

await test("Vim：@ 補完は挿入モードで出て、Esc 1回で候補を閉じてノーマルへ戻る", async (page) => {
  await vimOn(page);
  await page.keyboard.press("G");
  await page.keyboard.press("A");
  await page.keyboard.type(" @c 冪等");
  await page.waitForSelector(".at-item");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  assert.equal(await vimMode(page), "NORMAL");
  assert.equal(await hidden(page), 0);
  // ノーマルモードでカーソルを動かしても候補は出ない
  await page.keyboard.press("h");
  await page.waitForTimeout(100);
  assert.equal(await page.isVisible(".at-popup"), false);
  // 挿入モードで補完を確定する
  await page.keyboard.press("A");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("等");
  await page.waitForSelector(".at-item");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".at-popup", { state: "hidden" });
  assert.equal(await page.locator(".cm-content .chip", { hasText: "9f8e7d6" }).count(), 1);
  assert.equal(await vimMode(page), "INSERT");
});

await test("Vim：アプリのショートカット（Ctrl+B、Ctrl+Enter）が優先される", async (page) => {
  await vimOn(page);
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), false);
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), true);
  await page.keyboard.press("Control+Enter");
  await page.waitForFunction(() => window.__mockSent.length === 1);
});

await test("Vim：:w で保存、:q で小窓を隠す", async (page) => {
  await vimOn(page);
  await page.keyboard.type(":w");
  await page.keyboard.press("Enter");
  await page.locator(".toast", { hasText: "保存しました" }).waitFor();
  await page.keyboard.type(":q");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.__mockHidden === 1);
});

await test("Vim：ゴーストテキストは挿入モードでだけ出す", async (page) => {
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector(".cm-content");
  await page.click(".cm-content");
  await page.keyboard.press("Control+n");
  await vimOn(page);
  await page.keyboard.type("i現状");
  assert.ok(await ghost(page));
  await page.keyboard.press("Escape");
  assert.equal(await vimMode(page), "NORMAL");
  await page.waitForFunction(() => !document.querySelector("#editor .cm-ghost"));
  await page.evaluate(() => localStorage.clear());
});

await browser.close();
await server.close();
console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
