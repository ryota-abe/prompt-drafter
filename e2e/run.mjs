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

await test("一覧のチェックでアーカイブする", async (page) => {
  const rows = page.locator("#nav .row input[type=checkbox]");
  const n = await rows.count();
  await rows.nth(1).click();
  await page.waitForFunction((n) => document.querySelectorAll("#nav .row input[type=checkbox]").length === n - 1, n);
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

await browser.close();
await server.close();
console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
