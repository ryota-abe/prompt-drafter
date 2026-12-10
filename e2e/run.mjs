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

await test("←→ で種類を切り替え、Tab でも確定し、Esc で閉じる（Ctrl+Space の一覧と同じ操作）", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.mouse.move(0, 0);
  await page.keyboard.type("@");
  await page.waitForSelector(".ref-popup .at-item");
  // 「すべて」のあいだは種類のタブとキーの案内を出さず、マウスを載せたときだけ出す
  assert.equal(await page.isVisible(".ref-popup .at-tabs"), false);
  assert.equal(await page.isVisible(".ref-popup .at-foot"), false);
  assert.equal(await page.textContent(".ref-popup .at-tab.on"), "すべて");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector(".ref-popup .at-tab.on")?.textContent === "b ブランチ");
  assert.ok((await doc(page)).endsWith("@b "));
  // 種類で絞っているあいだはタブを出す
  assert.equal(await page.isVisible(".ref-popup .at-tabs"), true);
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => document.querySelector(".ref-popup .at-tab.on")?.textContent === "すべて");
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => document.querySelector(".ref-popup .at-tab.on")?.textContent === "n 断片");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector(".ref-popup .at-tab.on")?.textContent === "b ブランチ");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".ref-popup", { state: "hidden" });
  // 閉じても文字はそのまま
  assert.ok((await doc(page)).endsWith("@b "));
  // Ctrl+Space で開き直し、Tab で確定する
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".ref-popup .at-item");
  const first = await page.textContent(".ref-popup .at-item.selected .at-label");
  const before = await page.locator(".cm-content .chip", { hasText: first }).count();
  await page.keyboard.press("Tab");
  await page.waitForSelector(".ref-popup", { state: "hidden" });
  assert.equal(await page.locator(".cm-content .chip", { hasText: first }).count(), before + 1);
  assert.ok(!(await doc(page)).includes("@b"));
});

await test("@・/ の一覧と Ctrl+Space の一覧を同時に出さない", async (page) => {
  const shown = () => page.$$eval(".at-popup:not([hidden])", (els) => els.map((e) => (e.classList.contains("ref-popup") ? "ref" : e.classList.contains("hist-popup") ? "hist" : "predict")));
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  // Ctrl+Space の一覧を開いたまま / や @ を打つと、そちらに切り替える
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup:not([hidden])");
  await page.keyboard.type("/rev");
  await page.waitForSelector(".ref-popup .at-item");
  assert.deepEqual(await shown(), ["ref"]);
  await page.keyboard.press("Escape");
  await page.waitForSelector(".ref-popup", { state: "hidden" });
  // Esc で閉じたあとの Ctrl+Space は、/ の一覧を開き直す（過去の入力の一覧は出さない）
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".ref-popup .at-item");
  assert.deepEqual(await shown(), ["ref"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup:not([hidden])");
  await page.keyboard.type("@");
  await page.waitForSelector(".ref-popup .at-item");
  assert.deepEqual(await shown(), ["ref"]);
  await page.keyboard.press("Escape");
  // 該当するスキルがない / で Ctrl+Space を押すと、/ の一覧に「候補がありません」と出す
  await page.keyboard.press("Enter");
  await page.keyboard.type("/zzz");
  await page.waitForTimeout(150);
  assert.deepEqual(await shown(), []);
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".ref-popup .at-empty");
  assert.deepEqual(await shown(), ["ref"]);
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

await test("Ctrl+P は既定で作業中とアーカイブを混ぜて探し、Tab で絞り込む", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+p");
  await page.waitForSelector("#switch-input:focus");
  const pill = () => page.textContent("#switch-pills .pill.on");
  const sections = () => page.$$eval("#switch-list .at-section", (els) => els.map((e) => e.textContent));
  assert.equal(await pill(), "すべて");
  assert.ok((await sections()).includes("作業中"));
  assert.ok((await sections()).includes("アーカイブ"));
  await page.keyboard.type("送信済み");
  assert.deepEqual(await sections(), ["アーカイブ"]);
  await page.keyboard.press("Tab");
  assert.equal(await pill(), "作業中");
  assert.equal(await page.locator(".switch-item").count(), 0);
  await page.keyboard.press("Tab");
  assert.equal(await pill(), "アーカイブ");
  await page.keyboard.press("Tab");
  assert.equal(await pill(), "すべて");
  // アーカイブの断片を開くと、横の一覧もアーカイブ側に切り替わる
  await page.keyboard.press("Enter");
  await page.waitForSelector("#switcher", { state: "hidden" });
  assert.ok((await selectedTitle(page)).startsWith("送信済みのプロンプト"));
  assert.ok((await page.textContent(".nav-filter")).includes("作業中に戻る"));
});

await test("Ctrl+P の一覧も2段で、短い断片の2段目は日時だけを出す", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+p");
  await page.waitForSelector("#switch-input:focus");
  const long = page.locator(".switch-main.long").first();
  assert.ok((await long.locator(".row-preview").textContent()).includes(" · "));
  const meta = page.locator(".switch-main.short .row-preview").first();
  assert.equal(await meta.locator("time").count(), 1);
  assert.equal(await meta.textContent(), await meta.locator("time").textContent());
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

await test("タイトルだけの短い断片も2段で、2段目は日時だけを出す", async (page) => {
  await page.click(".nav-head .icon-button");
  await page.keyboard.type("短いメモ");
  await page.waitForFunction(() => document.querySelector("#nav .row.selected .row-title")?.textContent === "短いメモ");
  const meta = page.locator("#nav .row.selected .row-preview");
  assert.equal(await meta.locator("time").count(), 1);
  assert.equal(await meta.textContent(), await meta.locator("time").textContent());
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

const lineCount = (page) => page.locator(".cm-content .cm-line").count();
const wrapped = (page) =>
  page.evaluate(() => {
    const line = document.querySelector(".cm-content .cm-line:last-child");
    return line.getClientRects().length > 1 || line.getBoundingClientRect().height > parseFloat(getComputedStyle(line).lineHeight) * 1.5;
  });

await test("Alt+Z とヘッダーのボタンで折り返しをその場で切り替え、次に開いたときも覚えている", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("長い行".repeat(60));
  const lines = await lineCount(page);
  assert.equal(await page.getAttribute("#wrap-button", "aria-pressed"), "true");
  assert.equal(await wrapped(page), true, "既定は折り返す");
  await page.keyboard.press("Alt+z");
  assert.equal(await page.getAttribute("#wrap-button", "aria-pressed"), "false");
  assert.equal(await wrapped(page), false);
  assert.equal(await lineCount(page), lines, "本文は変えない");
  const sc = await page.evaluate(() => { const s = document.querySelector("#editor .cm-scroller"); return s.scrollWidth > s.clientWidth; });
  assert.equal(sc, true, "横にスクロールできる");
  await page.reload();
  await page.waitForSelector(".cm-content");
  assert.equal(await page.getAttribute("#wrap-button", "aria-pressed"), "false", "設定を覚えている");
  await page.click("#wrap-button");
  assert.equal(await page.getAttribute("#wrap-button", "aria-pressed"), "true");
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("cm-content")), true, "エディタにフォーカスを戻す");
  await page.evaluate(() => localStorage.clear());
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

const editorLineHeight = (page) => page.evaluate(() => getComputedStyle(document.querySelector("#editor .cm-scroller")).lineHeight);

await test("表示設定でエディタの行の高さを変える", async (page) => {
  // 既定は文字サイズの 1.4 倍
  assert.equal(await editorLineHeight(page), "19.6px");
  await openDisplay(page);
  assert.equal(await page.inputValue("#editor-line-height"), "1.4");
  await page.selectOption("#editor-line-height", "1.6");
  // 選んだ時点でエディタとプレビューにも反映する
  assert.equal(await editorLineHeight(page), "22.4px");
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector("#font-preview")).lineHeight), "22.4px");
  await page.click("#display button[type=submit]");
  await page.waitForSelector("#display", { state: "hidden" });
  assert.equal(await editorLineHeight(page), "22.4px");
  await openDisplay(page);
  assert.equal(await page.inputValue("#editor-line-height"), "1.6");
  // キャンセルすると保存した値に戻す
  await page.selectOption("#editor-line-height", "2.4");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#display", { state: "hidden" });
  await page.waitForFunction(() => getComputedStyle(document.querySelector("#editor .cm-scroller")).lineHeight === "22.4px", null, { timeout: 2000 });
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

await test("過去の断片から次の文節をゴーストテキストで出し、Tab で確定するとすぐ次の文節を出す。Ctrl+→ は 1 文節ずつ", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("現");
  assert.equal(await ghost(page), null);
  await page.keyboard.type("状");
  assert.equal(await ghost(page), "の Playwright ");
  await page.keyboard.press("Tab");
  assert.equal(await text(page), "現状の Playwright ");
  assert.equal(await ghost(page), "構成を");
  // 区切りの直後のゴーストテキスト（一覧は開かない）も、Esc で消すだけで小窓は隠さない
  await page.keyboard.press("Escape");
  assert.equal(await ghost(page), null);
  assert.equal(await hiddenCount(page), 0);
  await page.keyboard.press("Backspace");
  await page.keyboard.type(" ");
  assert.equal(await ghost(page), "構成を");
  await page.keyboard.press("Tab");
  assert.equal(await ghost(page), "踏まえて、");
  await page.keyboard.press("Control+ArrowRight");
  assert.equal(await text(page), "現状の Playwright 構成を踏まえて、");
  // 区切りの直後でも次の文節を出す
  assert.equal(await ghost(page), "決済画面の");
  await page.keyboard.press("Control+ArrowRight");
  assert.equal(await text(page), "現状の Playwright 構成を踏まえて、決済画面の");
});

await test("打ちかけの文節の続きは一覧に並べ、↑↓ で選んで Enter で確定する。前の語の種類でも一致させる", async (page) => {
  await freshFragment(page);
  const list = () => page.$$eval(".predict-list:not([hidden]) .at-item", (els) => els.map((e) => e.textContent));
  const selected = () => page.textContent(".predict-list .at-item.selected");
  // 候補が出ていても、↑↓ で選ぶまでは Enter は改行
  await page.keyboard.type("PRの差分を確認して");
  assert.ok((await list()).length > 0);
  await page.keyboard.press("Enter");
  assert.equal(await text(page), "PRの差分を確認して\n");
  await page.keyboard.type("PRのレビューコメントを読んで");
  await page.keyboard.press("Enter");
  await page.keyboard.type("PRのレビューコメントを確認して");
  await page.keyboard.press("Enter");
  await page.keyboard.type("PRの");
  // 出てくる数の多いものが上。ゴーストテキストは選んでいる候補
  assert.deepEqual(await list(), ["PRのレビューコメントを", "PRの差分を"]);
  assert.equal(await ghost(page), "レビューコメントを");
  // 最初の ↓ で 2 番目へ。ゴーストテキストも選んだ候補になる
  await page.keyboard.press("ArrowDown");
  assert.equal(await selected(), "PRの差分を");
  assert.equal(await ghost(page), "差分を");
  await page.keyboard.press("ArrowDown");
  assert.equal(await selected(), "PRのレビューコメントを");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  assert.ok((await text(page)).endsWith("\nPRの差分を"), await text(page));
  assert.equal(await ghost(page), "確認して");
  // Esc は一覧だけを閉じる（小窓は隠さない）。閉じたあとの Enter は改行
  await page.keyboard.press("Escape");
  assert.equal(await ghost(page), null);
  assert.deepEqual(await list(), []);
  assert.equal(await hiddenCount(page), 0);
  await page.keyboard.press("Enter");
  // 空白・句読点の直後はゴーストテキストだけで、Enter は改行のまま
  await page.keyboard.type("feature/login にマージして、");
  await page.keyboard.press("Enter");
  await page.keyboard.type("fix/typo に");
  // ブランチ名の後ろに来た語は、別のブランチ名の後ろにも出す
  assert.equal(await ghost(page), "マージして、");
  await page.keyboard.press("Tab");
  assert.equal(await ghost(page), null);
  await page.keyboard.press("Enter");
  // クリックでも選べる
  await page.keyboard.type("PRの");
  const second = (await list())[1];
  await page.click(".predict-list .at-item:nth-child(2)");
  assert.ok((await text(page)).endsWith("\nfix/typo にマージして、\n" + second), await text(page));
});

await test("ゴーストテキストは行の途中や @ 補完の最中には出さない。カーソルを動かしただけでも出さない", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("現状");
  assert.ok(await ghost(page));
  await page.keyboard.press("ArrowLeft");
  assert.equal(await ghost(page), null);
  // 行末に戻しただけでは出さない。打てば出す
  await page.keyboard.press("End");
  assert.equal(await ghost(page), null);
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End");
  assert.equal(await ghost(page), null);
  await page.keyboard.press("Backspace");
  await page.keyboard.type("状");
  assert.ok(await ghost(page));
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(" @b ma");
  await page.waitForSelector(".at-item");
  assert.equal(await ghost(page), null);
});

await test("改行した行頭では、前の行の終わりを見て次の行の最初の文節を出す", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("リリース前の確認\nステージングに反映しました。\n動作確認をお願いします\n\nデモ環境に反映しました。");
  assert.equal(await ghost(page), null);
  await page.keyboard.press("Enter");
  assert.equal(await ghost(page), "動作確認を");
  // 行頭の予測は一覧を開かず、Enter は改行のまま
  assert.equal(await page.locator(".predict-list:not([hidden])").count(), 0);
  await page.keyboard.press("Enter");
  assert.ok((await text(page)).endsWith("デモ環境に反映しました。\n\n"), await text(page));
  assert.equal(await ghost(page), null);
  // 消して行頭に戻ったときも出す。Tab で確定するとすぐ次の文節を出す
  await page.keyboard.press("Backspace");
  assert.equal(await ghost(page), "動作確認を");
  await page.keyboard.press("Tab");
  assert.ok((await text(page)).endsWith("デモ環境に反映しました。\n動作確認を"), await text(page));
  assert.equal(await ghost(page), "お願いします");
  // カーソルを動かして空行に来ただけでは出さない
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowDown");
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
  // 「すべて」のあいだは種類のタブもキーの案内も出さない。マウスを載せると出す
  await page.keyboard.press("Enter");
  await page.keyboard.type("テストを提案してください");
  await page.keyboard.press("Enter");
  await page.keyboard.type("提案");
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup .at-item");
  assert.equal(await page.isVisible(".hist-popup .at-tabs"), false);
  assert.equal(await page.isVisible(".hist-popup .at-foot"), false);
  assert.equal(await page.locator(".hist-popup .at-section").count(), 0);
  await page.hover(".hist-popup .at-item");
  assert.equal(await page.isVisible(".hist-popup .at-tabs"), true);
  assert.equal(await page.isVisible(".hist-popup .at-foot"), true);
  assert.deepEqual(await page.$$eval(".hist-popup .at-tab", (els) => els.map((e) => e.textContent)), ["すべて", "単語", "言い回し", "URL"]);
  await page.mouse.move(600, 20);
  // ←→ で種類を絞ると、タブを出したままにする。Tab でも確定できる（予測の一覧と同じ）
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.textContent(".hist-popup .at-tab.on"), "言い回し");
  assert.equal(await page.isVisible(".hist-popup .at-tabs"), true);
  // 確定すると入る文字列を出し、打った部分は薄くする
  assert.equal(await page.textContent(".hist-popup .at-item.selected .at-label"), "提案してください");
  assert.equal(await page.textContent(".hist-popup .at-item.selected .pl-typed"), "提案");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.textContent(".hist-popup .at-tab.on"), "単語");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Tab");
  await page.waitForSelector(".hist-popup", { state: "hidden" });
  assert.ok((await text(page)).endsWith("\n提案してください"), await text(page));
  // Esc は一覧だけを閉じる（小窓は隠さない）。予測の一覧が出ないよう空の行で開く
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+j");
  await page.waitForSelector(".hist-popup:not([hidden])");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".hist-popup", { state: "hidden" });
  assert.equal(await hiddenCount(page), 0);
  // 行頭の予測（前の行「提案してください」の続き）が出ていれば、Esc はそれを消すだけ
  assert.ok(await ghost(page));
  await page.keyboard.press("Escape");
  assert.equal(await ghost(page), null);
  assert.equal(await hiddenCount(page), 0);
  // 候補が出ていなければ小窓を隠す
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.__mockHidden === 1);
});

await test("Ctrl+Space の一覧は、空白なしで打った日本語の末尾の文節で探し、その部分だけを置き換える", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("テストを提案してください");
  await page.keyboard.press("Enter");
  await page.keyboard.type("今日はテストを提");
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup .at-item");
  assert.equal(await page.textContent(".hist-popup .at-item.selected .at-label"), "テストを提案してください");
  assert.equal(await page.textContent(".hist-popup .at-item.selected .pl-typed"), "テストを提");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".hist-popup", { state: "hidden" });
  assert.ok((await text(page)).endsWith("\n今日はテストを提案してください"), await text(page));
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
  await page.keyboard.type("現状の Playw");
  assert.equal(await ghost(page), null);
  // 一覧は使える
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup .at-item");
  await page.evaluate(() => localStorage.clear());
});

await test("上下キーで端に着く前にスクロールし、カーソルの前後の行が見える", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.keyboard.type(Array.from({ length: 60 }, (_, i) => `行${i + 1}`).join("\n"));
  await page.keyboard.press("Control+Home");
  const gap = () =>
    page.evaluate(() => {
      const scroller = document.querySelector(".cm-scroller").getBoundingClientRect();
      const cursor = getSelection().getRangeAt(0).getClientRects()[0] ?? getSelection().focusNode.parentElement.getBoundingClientRect();
      return { below: scroller.bottom - cursor.bottom, above: cursor.top - scroller.top };
    });
  const line = await page.evaluate(() => document.querySelector(".cm-line").getBoundingClientRect().height);
  for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(50);
  assert.ok((await gap()).below >= line * 1.5, `下に ${line * 2}px ほど残す: ${JSON.stringify(await gap())}`);
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(50);
  assert.ok((await gap()).above >= line * 1.5, `上に ${line * 2}px ほど残す: ${JSON.stringify(await gap())}`);
});

await test("長い文章を打ち進めても、打っている行が送信ボタンに隠れない", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  const long = "これは長い文章です。右下の送信ボタンの下まで届くように長くしておきます。";
  for (let i = 0; i < 30; i++) await page.keyboard.insertText(`${i + 1}行目：${long}\n`);
  await page.keyboard.type(`最後の行：${long}`);
  await page.waitForTimeout(50);
  const s = await page.evaluate(() => {
    const btn = document.querySelector(".pane-float").getBoundingClientRect();
    const cursor = getSelection().getRangeAt(0).getClientRects()[0] ?? getSelection().focusNode.parentElement.getBoundingClientRect();
    return { buttonTop: btn.top, cursorBottom: cursor.bottom };
  });
  assert.ok(s.cursorBottom <= s.buttonTop, `カーソルの行が送信ボタンより上にある: ${JSON.stringify(s)}`);
});

await test("一覧の上下キーでも端に着く前にスクロールする", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("@");
  await page.waitForSelector(".at-item");
  const n = await page.locator(".at-popup .at-item").count();
  const state = () =>
    page.evaluate(() => {
      const list = document.querySelector(".at-popup .at-list");
      const sel = document.querySelector(".at-popup .at-item.selected");
      const l = list.getBoundingClientRect();
      const r = sel.getBoundingClientRect();
      return { scrollable: list.scrollHeight > list.clientHeight, below: l.top + list.clientTop + list.clientHeight - r.bottom, above: r.top - l.top, h: r.height };
    });
  const s0 = await state();
  if (!s0.scrollable) throw new Error(`候補 ${n} 件では一覧がスクロールしない`);
  for (let i = 0; i < n - 3; i++) {
    await page.keyboard.press("ArrowDown");
    const s = await state();
    assert.ok(s.below >= s.h - 1, `下の候補が見える (${i}): ${JSON.stringify(s)}`);
  }
});

// ---- 呼び出し元の入力の取り込み（docs/caller-import.md） ----

/** ホットキーで呼び出したことにする。input は呼び出し元のテキスト欄の中身（テキスト欄でなければ null） */
async function summon(page, input) {
  await page.evaluate((i) => window.__mockSummon(i), input);
  await page.waitForTimeout(200);
}
const rows = (page) => page.locator("#nav .row").count();
const sends = (page) => page.evaluate(() => window.__mockSent);
const field = (before, selected = "", after = "") => ({ before, selected, after });

await test("呼び出し元の入力を取り込み、キャレットの位置から続きを書いて差分だけを送る", async (page) => {
  const n = await rows(page);
  await summon(page, field("fix the ", "", " bug\r\n"));
  assert.equal(await text(page), "fix the  bug");
  assert.equal(await rows(page), n + 1);
  await page.keyboard.type("login");
  assert.equal(await text(page), "fix the login bug");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast");
  assert.deepEqual(await sends(page), [{ text: "login", keep: false, selectAll: false }]);
});

await test("選択範囲があれば選んだ状態で開き、打つと置き換わる", async (page) => {
  await summon(page, field("use ", "npm", " to build"));
  await page.keyboard.type("pnpm");
  assert.equal(await text(page), "use pnpm to build");
  await page.keyboard.press("Control+Shift+Enter");
  await page.waitForSelector(".toast");
  assert.deepEqual(await sends(page), [{ text: "pnpm", keep: true, selectAll: false }]);
});

await test("空のテキスト欄からは空の新しい断片、テキスト欄でなければ前回の断片のまま", async (page) => {
  const body = await text(page);
  await summon(page, null);
  assert.equal(await text(page), body);
  const n = await rows(page);
  await summon(page, field(""));
  await page.waitForSelector("#editor .cm-placeholder");
  assert.equal(await rows(page), n + 1);
  // 今の断片が空ならそれを使う
  await summon(page, field(""));
  assert.equal(await rows(page), n + 1);
  // 埋め込みのオブジェクト（メンションなど）を含むものは取り込まない
  await summon(page, field("ask ￼ about it"));
  await page.waitForSelector("#editor .cm-placeholder");
  assert.equal(await rows(page), n + 1);
});

await test("取り込んだまま手を加えていない断片は使い回す", async (page) => {
  await summon(page, field("first field"));
  const n = await rows(page);
  await summon(page, field("second field"));
  assert.equal(await text(page), "second field");
  assert.equal(await rows(page), n);
  await summon(page, field(""));
  await page.waitForSelector("#editor .cm-placeholder");
  assert.equal(await rows(page), n);
});

await test("同じ入力欄から呼び出し直すと、取り込んだ断片を開く", async (page) => {
  await summon(page, field("draft"));
  await page.keyboard.type(" more");
  const n = await rows(page);
  await page.keyboard.press("Control+n");
  await page.waitForSelector("#editor .cm-placeholder");
  await summon(page, field("draft"));
  assert.equal(await text(page), "draft more");
  assert.ok((await rows(page)) <= n, "新しく作らない");
  // カーソルは書き足した分の後ろ
  await page.keyboard.type("!");
  assert.equal(await text(page), "draft more!");
});

await test("取り込んだまま送ると、送らずに知らせる", async (page) => {
  await summon(page, field("nothing new"));
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast:has-text('同じ')");
  assert.deepEqual(await sends(page), []);
});

await test("取り込んだ部分を直すと確認を出し、全体を置き換えて送れる", async (page) => {
  await summon(page, field("fix the bug"));
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector("#send-confirm[open]");
  assert.ok((await page.textContent("#confirm-message")).includes("取り込んだ部分を変えて"));
  assert.equal(await page.isVisible("#confirm-replace"), true);
  // Esc では何もしない
  await page.keyboard.press("Escape");
  await page.waitForSelector("#send-confirm", { state: "hidden" });
  assert.equal(await hiddenCount(page), 0);
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector("#send-confirm[open]");
  await page.click("#confirm-replace");
  await page.waitForSelector(".toast:has-text('アーカイブ')");
  assert.deepEqual(await sends(page), [{ text: "ix the bug", keep: false, selectAll: true }]);
});

await test("呼び出し元の入力が変わっていたら確認を出し、クリップボードにコピーできる", async (page) => {
  await summon(page, field("fix"));
  await page.keyboard.type(" it");
  await page.evaluate(() => (window.__mockCaller = { before: "fix!", selected: "", after: "" }));
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector("#send-confirm[open]");
  assert.ok((await page.textContent("#confirm-message")).includes("変わっています"));
  await page.click("#confirm-copy");
  await page.waitForSelector(".toast:has-text('コピー')");
  assert.deepEqual(await page.evaluate(() => window.__mockCopied), ["fix it"]);
  assert.deepEqual(await sends(page), []);
  assert.equal(await text(page), "fix it", "断片はアーカイブしない");
});

// ---- 貼り付けの確かめ ----

await test("Ctrl+Enter を続けて押しても二重に送らない", async (page) => {
  await page.evaluate(() => (window.__mockSendDelay = 300));
  await page.click(".cm-content");
  await page.keyboard.press("Control+Enter");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast:has-text('アーカイブ')");
  await page.waitForTimeout(400);
  assert.equal((await sends(page)).length, 1);
});

await test("貼り付けられなかったら知らせ、断片をアーカイブしない", async (page) => {
  const title = await selectedTitle(page);
  await page.evaluate(() => (window.__mockPasteFailure = "notPasted"));
  await page.click(".cm-content");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast.error:has-text('貼り付けられませんでした')");
  assert.equal(await selectedTitle(page), title);
  assert.deepEqual(await sends(page), []);
});

await test("入力欄が送った文と違えば知らせ、断片を残す", async (page) => {
  const title = await selectedTitle(page);
  await page.evaluate(() => (window.__mockPasteFailure = "mismatch"));
  await page.click(".cm-content");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast.error:has-text('確かめてください')");
  assert.equal(await selectedTitle(page), title);
  assert.equal((await sends(page)).length, 1);
});

await test("置き換えで入力欄を選択できなければ確認を出す", async (page) => {
  await summon(page, field("fix the bug"));
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector("#send-confirm[open]");
  await page.evaluate(() => (window.__mockPasteFailure = "selectFailed"));
  await page.click("#confirm-replace");
  await page.waitForFunction(() => document.querySelector("#confirm-message")?.textContent.includes("選択できなかった"));
  assert.deepEqual(await sends(page), []);
  // もう一度置き換えれば送れる
  await page.click("#confirm-replace");
  await page.waitForSelector(".toast:has-text('アーカイブ')");
  assert.deepEqual(await sends(page), [{ text: "ix the bug", keep: false, selectAll: true }]);
});

// ---- 画像の添付（docs/image-attachments.md） ----

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** エディタに貼り付けたことにする。files は [名前, 形式, base64]、text は一緒に入っている文字列 */
async function pasteInto(page, files, text = "") {
  await page.evaluate(
    ([files, text]) => {
      const dt = new DataTransfer();
      for (const [name, type, b64] of files) dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type }));
      if (text) dt.setData("text/plain", text);
      document.querySelector(".cm-content").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    [files, text],
  );
  await page.waitForTimeout(150);
}

async function dropInto(page, files) {
  await page.evaluate((files) => {
    const dt = new DataTransfer();
    for (const [name, type, b64] of files) dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type }));
    const target = document.querySelector(".cm-content");
    target.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, files);
  await page.waitForTimeout(150);
}

const thumbs = (page) => page.locator("#attachments .att").count();

await test("画像を貼り付けると添付し、本文のあとに画像も送る", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("この画面のボタンが押せない");
  await pasteInto(page, [["image.png", "image/png", PNG_1X1]]);
  assert.equal(await thumbs(page), 1);
  assert.equal(await text(page), "この画面のボタンが押せない", "本文には何も入れない");
  // サムネイルに画像の中身が出る
  await page.waitForFunction(() => document.querySelector("#attachments img")?.src.startsWith("data:image/png;base64,"));
  assert.ok((await page.textContent("#nav .row.selected")).includes("画像 1 枚"));
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast:has-text('画像 1 枚')");
  assert.deepEqual(await sends(page), [{ text: "この画面のボタンが押せない", keep: false, selectAll: false, images: 1 }]);
});

await test("文字列も一緒に貼り付けたときは文字列を貼り、画像は添付しない", async (page) => {
  await freshFragment(page);
  await pasteInto(page, [["image.png", "image/png", PNG_1X1]], "A1 セルの値");
  assert.equal(await thumbs(page), 0);
  assert.equal(await text(page), "A1 セルの値");
});

await test("画像ファイルをドロップして添付し、画像でないファイルは断る", async (page) => {
  await freshFragment(page);
  await dropInto(page, [
    ["screen.png", "image/png", PNG_1X1],
    ["notes.pdf", "application/pdf", btoa("%PDF-1.4")],
  ]);
  assert.equal(await thumbs(page), 1);
  assert.ok((await page.getAttribute("#attachments .att-open", "title")).startsWith("screen.png"));
  await page.waitForSelector(".toast.error:has-text('PNG・JPEG・GIF・WebP')");
});

await test("画像だけの断片は空として消さず、本文がなくても画像だけを送れる", async (page) => {
  await freshFragment(page);
  await pasteInto(page, [["image.png", "image/png", PNG_1X1]]);
  const n = await rows(page);
  // 別の断片に移っても消えない
  await page.keyboard.press("Control+n");
  await page.waitForTimeout(100);
  assert.equal(await rows(page), n + 1);
  await page.locator("#nav .row", { hasText: "画像 1 枚" }).locator(".row-main").click();
  assert.equal(await thumbs(page), 1);
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast:has-text('画像 1 枚')");
  assert.deepEqual(await sends(page), [{ text: "", keep: false, selectAll: false, images: 1 }]);
});

await test("サムネイルから大きく表示し、コピーし、添付から外す", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("見て");
  await pasteInto(page, [["image.png", "image/png", PNG_1X1]]);
  await pasteInto(page, [["image.png", "image/png", PNG_1X1]]);
  assert.equal(await thumbs(page), 2);
  await page.click("#attachments .att:first-child .att-open");
  await page.waitForSelector("#image-view[open]");
  assert.equal(await page.textContent("#image-view-title"), "画像 1");
  await page.click("#image-view-copy");
  await page.waitForSelector(".toast:has-text('画像をコピーしました')");
  assert.equal((await page.evaluate(() => window.__mockCopiedImages)).length, 1);
  await page.keyboard.press("Escape");
  await page.waitForSelector("#image-view", { state: "hidden" });
  await page.hover("#attachments .att:first-child");
  await page.click("#attachments .att:first-child .att-remove");
  await page.waitForTimeout(100);
  assert.equal(await thumbs(page), 1);
  assert.ok((await page.textContent("#nav .row.selected")).includes("画像 1 枚"));
});

await test("書き出しに画像を含め、読み込むと画像も戻る", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("画像つきの断片");
  await pasteInto(page, [["image.png", "image/png", PNG_1X1]]);
  await page.click("#ws-button");
  await page.click("#export-data");
  await page.waitForSelector(".toast:has-text('書き出しました')");
  const files = await page.evaluate(() => window.__mockFiles);
  const [name, json] = Object.entries(files)[0];
  const data = JSON.parse(json);
  assert.equal(data.version, 2);
  assert.equal(data.attachments.length, 1);
  assert.equal(data.attachments[0].data, PNG_1X1);
  // 別の PC で書いた（ID の違う）断片として読み込む
  const f = data.fragments.find((x) => x.body === "画像つきの断片");
  const other = { ...data, fragments: [{ ...f, id: "from-other-pc" }], attachments: [{ ...data.attachments[0], id: "img-2", fragmentId: "from-other-pc" }] };
  await page.evaluate(([n, t]) => (window.__mockFiles[n] = t), [name, JSON.stringify(other)]);
  await page.click("#ws-button");
  await page.click("#import-data");
  await page.waitForSelector(".toast:has-text('画像 1 枚を取り込み')");
});

// ---- 更新（docs/update.md） ----

const UPDATE = {
  current: "0.1.0",
  latest: "0.1.95",
  pageUrl: "https://github.com/ryota-abe/prompt-drafter/releases/tag/v0.1.95",
  kind: "nsis",
  asset: { name: "Prompt.Drafter_0.1.95_x64-setup.exe", browserDownloadUrl: "https://github.com/x", size: 1, digest: null },
};

await test("更新を確認して、新しいバージョンがあれば入れて起動し直す", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("更新の前に書いていた文");
  await page.click("#ws-button");
  await page.click("#check-update");
  await page.waitForSelector(".toast:has-text('バージョン 0.1.0 が最新です')");
  assert.equal(await page.isHidden("#update-bar"), true);

  await page.evaluate((u) => (window.__mockUpdate = u), UPDATE);
  await page.click("#ws-button");
  await page.click("#check-update");
  await page.waitForSelector("#update-bar:has-text('新しいバージョン 0.1.95 があります（今は 0.1.0）')");
  await page.click(".cm-content");
  await page.keyboard.type("。");
  // 書きかけの本文は入れる前に保存する（保存を待たずに押す）
  await page.click("#update-install");
  await page.waitForFunction(() => window.__mockInstalled === 1);
  assert.ok((await page.textContent("#nav")).includes("更新の前に書いていた文。"));
});

await test("定期的な確認で見つかった更新を知らせ、「あとで」で隠す。失敗したら知らせる", async (page) => {
  await page.evaluate((u) => window.__mockUpdateFound(u), UPDATE);
  await page.waitForSelector("#update-bar:has-text('0.1.95')");
  await page.click("#update-later");
  await page.waitForSelector("#update-bar", { state: "hidden" });
  // 自分で確かめると、もう一度出す
  await page.evaluate((u) => (window.__mockUpdate = u), UPDATE);
  await page.click("#ws-button");
  await page.click("#check-update");
  await page.waitForSelector("#update-bar:has-text('0.1.95')");
  await page.evaluate(() => (window.__mockInstallError = "ダウンロードしたファイルのハッシュが合いません"));
  await page.click("#update-install");
  await page.waitForSelector(".toast.error:has-text('ハッシュが合いません')");
  await page.waitForSelector("#update-install");
});

await test("表示設定で更新の自動確認を切れる", async (page) => {
  await openDisplay(page);
  assert.equal(await page.isChecked("#update-check"), true);
  await page.uncheck("#update-check");
  await page.click("#display button[type=submit]");
  await page.waitForSelector("#display", { state: "hidden" });
  assert.equal(await page.evaluate(() => localStorage.getItem("drafter.ui.update_check")), "off");
  await openDisplay(page);
  assert.equal(await page.isChecked("#update-check"), false);
});

await browser.close();
await server.close();
console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
