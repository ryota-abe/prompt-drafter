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

const server = await createServer({ configFile: "vite.config.mts", server: { port: 1421, strictPort: false } });
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch();
let failed = 0;

async function test(name, fn) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 420 } });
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

const selectedTitle = (page) => page.textContent("#nav .row.selected .row-title");
const copied = (page) => page.evaluate(() => window.__mockCopied);
const archiveCount = async (page) => Number(await page.textContent(".archive-toggle .count"));
const archiveOpen = async (page) => (await page.getAttribute(".archive-toggle", "aria-expanded")) === "true";
// 作業中の行（アーカイブの折りたたみの中は含まない）
const rows = (page) => page.locator("#nav .nav-body > .row").count();
const archivedRows = (page) => page.locator("#nav .archive-rows .row").count();
const showArchived = async (page) => {
  if (!(await archiveOpen(page))) await page.click(".archive-toggle");
};

await test("Ctrl+Enter で本文をコピーする。アーカイブはしない", async (page) => {
  assert.equal(await selectedTitle(page), "認証のトークン更新を修正");
  await page.click(".cm-content");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast:has-text('コピーしました')");
  // 1行目（タイトル）も本文の一部としてコピーする。末尾の空白は除く
  assert.deepEqual(await copied(page), [
    "認証のトークン更新を修正\n\nsrc/lib/auth.ts の refreshToken を feature/login の変更に合わせて修正してください。\nただし",
  ]);
  assert.equal(await selectedTitle(page), "認証のトークン更新を修正");
  assert.equal(await archiveCount(page), 4);
  // ボタンでもコピーできる
  await page.click("#copy-main");
  await page.waitForFunction(() => window.__mockCopied.length === 2);
});

await test("前後の空行はコピーしない。本文が空なら知らせる", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+n");
  await page.keyboard.insertText("\n\n  字下げした1行目\n2行目\n\n");
  await page.keyboard.press("Control+Enter");
  await page.waitForFunction(() => window.__mockCopied.length === 1);
  assert.deepEqual(await copied(page), ["  字下げした1行目\n2行目"]);
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast.error:has-text('本文が空です')");
  assert.equal((await copied(page)).length, 1);
});

await test("ヘッダーのボタンでアーカイブして次の断片を開き、開いたアーカイブは作業中に戻せる", async (page) => {
  const title = await selectedTitle(page);
  await page.click("#archive-button");
  await page.waitForSelector(".toast:has-text('アーカイブしました')");
  assert.notEqual(await selectedTitle(page), title);
  assert.equal(await archiveCount(page), 5);
  // アーカイブの一覧から開くと、作業中に戻すボタンとお知らせを出す
  await showArchived(page);
  await page.locator("#nav .row", { hasText: title }).locator(".row-main").click();
  assert.equal(await page.isVisible("#banner"), true);
  assert.equal(await page.getAttribute("#archive-button", "aria-label"), "作業中に戻す（Alt+A）");
  await page.click("#banner button:has-text('作業中に戻す')");
  await page.waitForSelector("#banner", { state: "hidden" });
  assert.equal(await archiveCount(page), 4);
  // 作業中の並びに戻る
  assert.equal(await page.locator("#nav .nav-body > .row.selected").count(), 1);
  assert.equal(await selectedTitle(page), title);
});

await test("Alt+A で開いている断片をアーカイブして次の断片を開き、開いたアーカイブは Alt+A で作業中に戻す", async (page) => {
  const title = await selectedTitle(page);
  assert.equal(await page.getAttribute("#archive-button", "aria-label"), "アーカイブ（Alt+A）");
  await page.click(".cm-content");
  await page.keyboard.press("Alt+a");
  await page.waitForSelector(".toast:has-text('アーカイブしました')");
  assert.notEqual(await selectedTitle(page), title);
  assert.equal(await archiveCount(page), 5);
  // 本文に文字を入れない（Mac の Option+A の「å」なども）
  assert.equal(await page.evaluate(() => document.querySelector(".cm-content").textContent.includes("å")), false);
  await showArchived(page);
  await page.locator("#nav .row", { hasText: title }).locator(".row-main").click();
  assert.equal(await page.isVisible("#banner"), true);
  await page.click(".cm-content");
  const body = await page.textContent(".cm-content");
  await page.keyboard.press("Alt+a");
  await page.waitForSelector("#banner", { state: "hidden" });
  assert.equal(await archiveCount(page), 4);
  assert.equal(await selectedTitle(page), title);
  assert.equal(await page.textContent(".cm-content"), body, "本文は変えない");
});

await test("一覧の行のホバーアイコンでコピー・アーカイブする", async (page) => {
  const n = await rows(page);
  const row = page.locator("#nav .nav-body > .row").nth(1);
  const title = await row.locator(".row-title").textContent();
  const archiveBtn = row.locator(".row-action[title=アーカイブ]");
  assert.equal(await archiveBtn.isVisible(), false);
  await row.hover();
  assert.equal(await archiveBtn.isVisible(), true);
  // コピーは開かずにできる
  await row.locator(".row-action[title=コピー]").click();
  await page.waitForFunction(() => window.__mockCopied.length === 1);
  assert.ok((await copied(page))[0].startsWith(title));
  assert.notEqual(await selectedTitle(page), title);
  await archiveBtn.click();
  await page.waitForFunction((n) => document.querySelectorAll("#nav .nav-body > .row").length === n - 1, n);
  assert.equal(await archiveCount(page), 5);
});

await test("アーカイブ一覧のホバーアイコンで作業中に戻す", async (page) => {
  await showArchived(page);
  const n = await archivedRows(page);
  const active = await rows(page);
  const row = page.locator("#nav .archive-rows .row").first();
  const title = await row.locator(".row-title").textContent();
  await row.hover();
  await row.locator(".row-action[title=作業中に戻す]").click();
  await page.waitForFunction((n) => document.querySelectorAll("#nav .archive-rows .row").length === n - 1, n);
  assert.equal(await rows(page), active + 1);
  assert.ok((await page.locator("#nav .nav-body > .row .row-title").allTextContents()).includes(title));
  assert.equal(await archiveOpen(page), true);
});

await test("一覧の行の削除アイコンで、確かめてから断片を消す", async (page) => {
  const n = await rows(page);
  const row = page.locator("#nav .nav-body > .row").nth(1);
  const id = await row.getAttribute("data-id");
  const title = await row.locator(".row-title").textContent();
  await row.hover();
  await row.locator(".row-action[title=削除]").click();
  await page.waitForSelector("#trash-confirm[open]");
  assert.ok((await page.textContent("#trash-message")).includes(title));
  // 既定はキャンセル。Enter でも Esc でも消さない
  await page.keyboard.press("Enter");
  await page.waitForSelector("#trash-confirm", { state: "hidden" });
  await row.hover();
  await row.locator(".row-action[title=削除]").click();
  await page.keyboard.press("Escape");
  await page.waitForSelector("#trash-confirm", { state: "hidden" });
  assert.equal(await rows(page), n);
  assert.deepEqual(await page.evaluate(() => window.__mockTrashed), []);
  // 削除を押すと消える。開いている断片はそのまま
  const selected = await selectedTitle(page);
  await row.hover();
  await row.locator(".row-action[title=削除]").click();
  await page.click("#trash-ok");
  await page.waitForSelector(".toast:has-text('削除しました')");
  assert.equal(await rows(page), n - 1);
  assert.equal(await page.locator(`#nav .row[data-id="${id}"]`).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.__mockTrashed), [id]);
  assert.equal(await selectedTitle(page), selected);
});

await test("ヘッダーの削除ボタンで開いている断片を消し、次の断片を開く。アーカイブも消せる", async (page) => {
  const title = await selectedTitle(page);
  await page.click("#trash-button");
  await page.click("#trash-ok");
  await page.waitForSelector(".toast:has-text('削除しました')");
  assert.notEqual(await selectedTitle(page), title);
  assert.equal(await page.locator("#nav .row-title", { hasText: title }).count(), 0);
  // Ctrl+F でも見つからない
  await page.keyboard.press("Control+f");
  await page.keyboard.type(title);
  assert.equal(await page.locator(".switch-item").count(), 0);
  await page.keyboard.press("Escape");
  // アーカイブの断片も消せる
  await showArchived(page);
  const n = await archivedRows(page);
  const row = page.locator("#nav .archive-rows .row").first();
  await row.hover();
  await row.locator(".row-action[title=削除]").click();
  await page.click("#trash-ok");
  await page.waitForFunction((n) => document.querySelectorAll("#nav .archive-rows .row").length === n - 1, n);
  assert.equal(await archiveCount(page), n - 1);
});

await test("一覧の行は 1 件ずつ枠で囲み、すき間を空ける", async (page) => {
  const boxes = await page.$$eval("#nav .nav-body > .row", (els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, border: getComputedStyle(e).borderTopWidth };
    }),
  );
  for (let i = 1; i < boxes.length; i++) assert.ok(boxes[i].top - boxes[i - 1].bottom >= 4, `行 ${i} のすき間`);
  assert.ok(boxes.every((b) => b.border === "1px"));
});

await test("Ctrl+F で断片を検索して開く", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+f");
  await page.waitForSelector("#switch-input:focus");
  await page.keyboard.type("Webhook");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#switcher", { state: "hidden" });
  assert.equal(await selectedTitle(page), "決済Webhookの再送設計");
});

await test("Ctrl+P は画面で使わず、VS Code のクイックオープンに渡す", async (page) => {
  await page.click(".cm-content");
  // 本物の Ctrl+P はブラウザの印刷を開くことがあるので、keydown を送って止めていないかを見る
  const prevented = await page.evaluate(() => {
    const e = new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, bubbles: true, cancelable: true });
    document.querySelector(".cm-content").dispatchEvent(e);
    return e.defaultPrevented;
  });
  assert.equal(prevented, false);
  assert.equal(await page.locator("#switcher").isVisible(), false);
});

await test("Ctrl+F は既定で作業中とアーカイブを混ぜて探し、Tab で絞り込む", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+f");
  await page.waitForSelector("#switch-input:focus");
  const pill = () => page.textContent("#switch-pills .pill.on");
  const sections = () => page.$$eval("#switch-list .at-section", (els) => els.map((e) => e.textContent));
  assert.equal(await pill(), "すべて");
  assert.ok((await sections()).includes("作業中"));
  assert.ok((await sections()).includes("アーカイブ"));
  await page.keyboard.type("使い終えた");
  assert.deepEqual(await sections(), ["アーカイブ"]);
  await page.keyboard.press("Tab");
  assert.equal(await pill(), "作業中");
  assert.equal(await page.locator(".switch-item").count(), 0);
  await page.keyboard.press("Tab");
  assert.equal(await pill(), "アーカイブ");
  await page.keyboard.press("Tab");
  assert.equal(await pill(), "すべて");
  // アーカイブの断片を開くと、横の一覧のアーカイブの折りたたみを開く
  assert.equal(await archiveOpen(page), false);
  await page.keyboard.press("Enter");
  await page.waitForSelector("#switcher", { state: "hidden" });
  assert.ok((await selectedTitle(page)).startsWith("使い終えたプロンプト"));
  assert.equal(await archiveOpen(page), true);
  assert.equal(await page.locator("#nav .archive-rows .row.selected").count(), 1);
});

await test("Ctrl+F の一覧も一覧と同じく、本文の続きとタグと日時を出す", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+f");
  await page.waitForSelector("#switch-input:focus");
  const long = page.locator(".switch-main.long", { hasText: "決済Webhookの再送設計" });
  assert.equal(await long.locator(".row-preview").textContent(), "失敗時のバックオフと冪等性の扱いを整理して。");
  assert.deepEqual(await long.locator(".row-meta .tag").allTextContents(), ["調査", "あとで"]);
  // タイトルだけの断片は本文の続きを出さない
  const short = page.locator(".switch-main.short").first();
  assert.equal(await short.locator(".row-preview").count(), 0);
  assert.equal(await short.locator(".row-meta time").count(), 1);
});

await test("Ctrl+F は #タグ でも探せる", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+f");
  await page.waitForSelector("#switch-input:focus");
  await page.keyboard.type("#定型");
  assert.deepEqual(await page.locator(".switch-item .row-title").allTextContents(), ["いつもの締め：テストを追加し既存テストが通ることを確認してください。"]);
});

await test("Ctrl+F の一覧で Ctrl+Enter を押すと、開かずにコピーする", async (page) => {
  await page.click(".cm-content");
  const title = await selectedTitle(page);
  await page.keyboard.press("Control+f");
  await page.waitForSelector("#switch-input:focus");
  await page.keyboard.type("使い終えたプロンプト 2");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector("#switcher", { state: "hidden" });
  assert.deepEqual(await copied(page), ["使い終えたプロンプト 2"]);
  assert.equal(await selectedTitle(page), title);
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
  assert.equal(await page.textContent("#nav .row.selected .row-preview"), "2行目");
});

await test("タイトルだけの短い断片は、本文の続きを出さずタグと日時だけを出す", async (page) => {
  await page.click(".nav-head .icon-button");
  await page.keyboard.type("短いメモ");
  await page.waitForFunction(() => document.querySelector("#nav .row.selected .row-title")?.textContent === "短いメモ");
  assert.equal(await page.locator("#nav .row.selected .row-preview").count(), 0);
  assert.equal(await page.locator("#nav .row.selected .row-meta time").count(), 1);
});

// ---- タグ ----

const tagFilters = (page) =>
  page.$$eval(".tag-filter", (els) => els.map((e) => `${e.firstChild.textContent} ${e.querySelector(".count").textContent}`));

await test("タグで一覧を絞り、作業中のタグごとの件数とアーカイブの件数を出す", async (page) => {
  assert.equal(await rows(page), 5);
  assert.equal(await archiveCount(page), 4);
  assert.deepEqual(await tagFilters(page), ["すべて 5", "あとで 2", "調査 2", "定型 1", "タグなし 1"]);
  await page.click(".tag-filter[data-tag=あとで]");
  assert.equal(await rows(page), 2);
  assert.deepEqual(await page.locator("#nav .row-title").allTextContents(), ["認証のトークン更新を修正", "決済Webhookの再送設計"]);
  await page.click(".tag-filter:has-text('タグなし')");
  assert.deepEqual(await page.locator("#nav .row-title").allTextContents(), ["terraform/main.tf の差分を説明して"]);
  // もう一度押すと絞り込みをやめる
  await page.click(".tag-filter:has-text('タグなし')");
  assert.equal(await rows(page), 5);
  // タグの絞り込みはアーカイブの折りたたみにも効く
  await page.click(".tag-filter[data-tag=あとで]");
  assert.equal(await archiveCount(page), 0);
  await showArchived(page);
  assert.equal(await archivedRows(page), 0);
  await page.waitForSelector(".archive-section .nav-empty:has-text('このタグのアーカイブはありません')");
  await page.click(".tag-filter:has-text('タグなし')");
  assert.equal(await archiveCount(page), 4);
  assert.equal(await archivedRows(page), 4);
});

await test("作業中の下のアーカイブは折りたたまれていて、開いた状態を覚える", async (page) => {
  assert.equal(await archiveOpen(page), false);
  assert.equal(await archivedRows(page), 0);
  assert.equal(await page.locator(".status-tab").count(), 0);
  // アーカイブの見出しは作業中の行のあとに来る
  const order = await page.$$eval("#nav .nav-body > *", (els) => els.map((e) => e.className.split(" ")[0]));
  assert.equal(order.at(-1), "archive-section");
  assert.ok(order.slice(0, -1).every((c) => c === "row"));
  await page.click(".archive-toggle");
  assert.equal(await archivedRows(page), 4);
  await page.reload();
  await page.waitForSelector("#nav .row");
  assert.equal(await archiveOpen(page), true);
  assert.equal(await archivedRows(page), 4);
  await page.click(".archive-toggle");
  assert.equal(await archivedRows(page), 0);
});

await test("開いている断片にタグを付け外しする", async (page) => {
  await page.click(".tag-add");
  await page.waitForSelector("#tag-input:focus");
  await page.keyboard.type("急ぎ");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#tagbar .tag-edit:has-text('急ぎ')");
  // 続けて足せる。読点で区切ってもよい
  await page.keyboard.type("確認、あとで");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll("#tagbar .tag-edit")].map((e) => e.firstChild.textContent).join(",") === "あとで,急ぎ,確認");
  assert.deepEqual(await page.locator("#nav .row.selected .row-meta .tag").allTextContents(), ["あとで", "急ぎ", "確認"]);
  assert.ok((await tagFilters(page)).includes("急ぎ 1"));
  // Esc で入力を閉じてエディタに戻る
  await page.keyboard.press("Escape");
  await page.waitForSelector("#tag-input", { state: "detached" });
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("cm-content")), true);
  await page.click("#tagbar .tag-remove[aria-label='タグ「急ぎ」を外す']");
  await page.waitForSelector("#tagbar .tag-edit:has-text('急ぎ')", { state: "detached" });
  assert.equal((await tagFilters(page)).some((t) => t.startsWith("急ぎ")), false);
});

await test("タグで絞っているときに作った断片には、そのタグを付ける", async (page) => {
  await page.click(".tag-filter[data-tag=定型]");
  await page.click(".nav-head .nav-new");
  await page.keyboard.type("新しい定型文");
  await page.waitForFunction(() => document.querySelector("#nav .row.selected .row-title")?.textContent === "新しい定型文");
  assert.deepEqual(await page.locator("#tagbar .tag-edit").allTextContents(), ["定型×"]);
  assert.equal(await rows(page), 2);
});

// ---- ほかのエディタでの書き換え ----

await test("ほかのエディタでファイルを書き換えると、一覧と開いている本文に反映する", async (page) => {
  const id = await page.getAttribute("#nav .row.selected", "data-id");
  await page.evaluate((id) => window.__mockExternalEdit(id, "外で書き換えたタイトル\n外の本文"), id);
  await page.waitForFunction(() => document.querySelector("#nav .row.selected .row-title")?.textContent === "外で書き換えたタイトル");
  assert.equal(await page.textContent(".cm-content"), "外で書き換えたタイトル外の本文");
  // 開いている断片が消えたら次の断片を開く
  await page.evaluate((id) => window.__mockExternalEdit(id, null), id);
  await page.waitForFunction((id) => document.querySelector("#nav .row.selected")?.getAttribute("data-id") !== id, id);
  assert.equal(await page.locator(`#nav .row[data-id="${id}"]`).count(), 0);
});

await test("メニューから保存先のフォルダーを開く", async (page) => {
  await page.click("#menu-button");
  await page.click("#open-folder");
  await page.waitForFunction(() => window.__mockOpenedFolder === 1);
  assert.equal(await page.isVisible("#app-menu"), false);
});

const navWidth = (page) => page.evaluate(() => Math.round(document.getElementById("nav").getBoundingClientRect().width));

await test("一覧と本文のあいだの仕切りで幅を変え、次に開いたときも覚えている", async (page) => {
  const before = await navWidth(page);
  const box = await page.locator("#splitter").boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 120, y, { steps: 5 });
  await page.mouse.up();
  assert.equal(await navWidth(page), before + 120);
  // 本文の側は 320px より狭くしない
  await page.mouse.move(x + 120, y);
  await page.mouse.down();
  await page.mouse.move(990, y, { steps: 5 });
  await page.mouse.up();
  assert.equal(await navWidth(page), 1000 - 320);
  // ←→ でも変えられる
  await page.focus("#splitter");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await navWidth(page), 1000 - 320 - 16);
  await page.reload();
  await page.waitForSelector(".cm-content");
  assert.equal(await navWidth(page), 1000 - 320 - 16, "幅を覚えている");
  // ダブルクリックで元に戻す
  await page.dblclick("#splitter");
  assert.equal(await navWidth(page), before);
  await page.evaluate(() => localStorage.clear());
});

await test("Ctrl+B で一覧を隠す", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+b");
  assert.equal(await page.isVisible("#nav"), false);
  assert.equal(await page.isVisible("#splitter"), false);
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
  await page.click("#menu-button");
  await page.click("#open-display");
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

await test("表示設定でエディタの文字サイズを変える", async (page) => {
  assert.equal(await editorSize(page), "14px");
  await openDisplay(page);
  await page.selectOption("#editor-font-size", "18");
  await page.click("#display button[type=submit]");
  await page.waitForSelector("#display", { state: "hidden" });
  assert.equal(await editorSize(page), "18px");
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

// ---- 過去の入力からの補完 ----

const ghost = (page) => page.evaluate(() => document.querySelector("#editor .cm-ghost")?.textContent ?? null);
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

// ---- # でタグを選ぶ ----

const tagPopupItems = (page) => page.locator(".tag-popup:not([hidden]) .at-item .at-label").allTextContents();
const currentTags = (page) => page.$$eval("#tagbar .tag-edit", (els) => els.map((e) => e.firstChild.textContent));

await test("本文で # を打つとタグの一覧を出し、選ぶと本文から消してタグにする", async (page) => {
  await page.click(".nav-head .nav-new");
  await page.keyboard.type("ログの調査をして");
  await page.keyboard.type(" #");
  // 付いていないタグを多い順に出す
  assert.deepEqual(await tagPopupItems(page), ["#あとで", "#調査", "#定型"]);
  await page.keyboard.type("調");
  assert.deepEqual(await tagPopupItems(page), ["#調査", "新しいタグ #調"]);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#tagbar .tag-edit")?.firstChild.textContent === "調査");
  // # と前の空白は本文に残さない。予測のゴーストテキストも出さない
  assert.equal(await text(page), "ログの調査をして");
  assert.equal(await page.isVisible(".tag-popup"), false);
  // 付けたタグは一覧に出さない。新しい名前も付けられる（新しいタグは Tab か、↑↓ で選んで Enter）
  await page.keyboard.type(" ＃");
  assert.deepEqual(await tagPopupItems(page), ["#あとで", "#定型"]);
  await page.keyboard.type("急ぎ");
  assert.deepEqual(await tagPopupItems(page), ["新しいタグ #急ぎ"]);
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => document.querySelectorAll("#tagbar .tag-edit").length === 2);
  assert.deepEqual(await currentTags(page), ["調査", "急ぎ"]);
  assert.equal(await text(page), "ログの調査をして");
});

await test("# のタグの一覧は、見出しの「# 」、語の途中の #、Esc では閉じる。新しい名前は Enter だけでは付けない", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("#");
  assert.equal(await page.isVisible(".tag-popup"), true);
  await page.keyboard.type(" 見出し");
  assert.equal(await page.isVisible(".tag-popup"), false);
  await page.keyboard.press("Enter");
  await page.keyboard.type("https://example.com/page#top");
  assert.equal(await page.isVisible(".tag-popup"), false);
  await page.keyboard.press("Enter");
  await page.keyboard.type("#あ");
  assert.equal(await page.isVisible(".tag-popup"), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.isVisible(".tag-popup"), false);
  await page.keyboard.type("と");
  assert.equal(await page.isVisible(".tag-popup"), false, "Esc で閉じた # では開き直さない");
  // 「PR #42」の行末の Enter は改行のまま
  await page.keyboard.press("Enter");
  await page.keyboard.type("PR #42");
  assert.deepEqual(await tagPopupItems(page), ["新しいタグ #42"]);
  await page.keyboard.press("Enter");
  assert.equal(await text(page), "# 見出し\nhttps://example.com/page#top\n#あと\nPR #42\n");
  assert.deepEqual(await currentTags(page), []);
});

// ---- / でスキル名を補完する ----

const skillItems = (page) => page.locator(".skill-popup:not([hidden]) .at-item .at-label").allTextContents();

await test("/ を打つと過去に打ったスキル名を出し、続けて打った文字で部分一致で絞って Tab で確定する", async (page) => {
  await freshFragment(page);
  // まだ打ったことのないスキル名なので、一覧は出ない
  await page.keyboard.type("/code-review high で見て");
  await page.keyboard.press("Enter");
  await page.keyboard.type("まず /");
  assert.deepEqual(await skillItems(page), ["/code-review"]);
  await page.keyboard.type("anthropic-skills:grilling で詰めて");
  assert.equal(await page.isVisible(".skill-popup"), false);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/simplify して");
  await page.keyboard.press("Enter");
  // / だけで出す（同じくらいなら短い名前を上に）
  await page.keyboard.type("/");
  assert.deepEqual(await skillItems(page), ["/simplify", "/code-review", "/anthropic-skills:grilling"]);
  // 部分一致で絞り、打った部分を薄くする
  await page.keyboard.type("rev");
  assert.deepEqual(await skillItems(page), ["/code-review"]);
  assert.equal(await page.textContent(".skill-popup .at-item.selected .pl-typed"), "rev");
  await page.keyboard.type("i");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("gril");
  assert.deepEqual(await skillItems(page), ["/anthropic-skills:grilling"]);
  await page.keyboard.press("Tab");
  assert.equal(await page.isVisible(".skill-popup"), false);
  assert.ok((await text(page)).endsWith("\n/anthropic-skills:grilling"), await text(page));
});

await test("スキル名の一覧は ↑↓ で選ぶまで Enter を奪わない。Esc で閉じ、パスの / では出さない", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("/code-review して\n/code-review-lite して\n/simplify して\n");
  // 打ち終えたスキル名の行末の Enter は改行のまま
  await page.keyboard.type("/code-review");
  assert.deepEqual(await skillItems(page), ["/code-review-lite"]);
  await page.keyboard.press("Enter");
  assert.equal(await page.isVisible(".skill-popup"), false);
  // 最初の ↓ は 2 番目へ。選んだあとの Enter で確定する
  await page.keyboard.type("/");
  assert.deepEqual(await skillItems(page), ["/simplify", "/code-review", "/code-review-lite"]);
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.textContent(".skill-popup .at-item.selected .at-label"), "/code-review");
  await page.keyboard.press("Enter");
  assert.equal(await page.isVisible(".skill-popup"), false);
  await page.keyboard.press("Enter");
  // Esc で閉じた / では開き直さない
  await page.keyboard.type("/sim");
  assert.equal(await page.isVisible(".skill-popup"), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.isVisible(".skill-popup"), false);
  await page.keyboard.type("p");
  assert.equal(await page.isVisible(".skill-popup"), false);
  await page.keyboard.press("Enter");
  // パスや A/B の / では出さない
  await page.keyboard.type("src/");
  assert.equal(await page.isVisible(".skill-popup"), false);
  await page.keyboard.type("main.ts と A/");
  assert.equal(await page.isVisible(".skill-popup"), false);
  assert.equal(
    await text(page),
    "/code-review して\n/code-review-lite して\n/simplify して\n/code-review\n/code-review\n/simp\nsrc/main.ts と A/",
  );
});

await test("過去の断片から次の文節をゴーストテキストで出し、Tab で確定するとすぐ次の文節を出す。Ctrl+→ は 1 文節ずつ", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("現");
  assert.equal(await ghost(page), null);
  await page.keyboard.type("状");
  assert.equal(await ghost(page), "の Playwright ");
  await page.keyboard.press("Tab");
  assert.equal(await text(page), "現状の Playwright ");
  assert.equal(await ghost(page), "構成を");
  // 区切りの直後のゴーストテキスト（一覧は開かない）も、Esc で消すだけにする
  await page.keyboard.press("Escape");
  assert.equal(await ghost(page), null);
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
  // Esc は一覧だけを閉じる。閉じたあとの Enter は改行
  await page.keyboard.press("Escape");
  assert.equal(await ghost(page), null);
  assert.deepEqual(await list(), []);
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

await test("ゴーストテキストは行の途中には出さない。カーソルを動かしただけでも出さない", async (page) => {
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

await test("アーカイブした断片の URL も、https:// を省いて打って補完する", async (page) => {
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
  // Esc は一覧だけを閉じる。予測の一覧が出ないよう空の行で開く
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+j");
  await page.waitForSelector(".hist-popup:not([hidden])");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".hist-popup", { state: "hidden" });
  // 行頭の予測（前の行「提案してください」の続き）が出ていれば、Esc はそれを消すだけ
  assert.ok(await ghost(page));
  await page.keyboard.press("Escape");
  assert.equal(await ghost(page), null);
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

await test("長い文章を打ち進めても、打っている行がコピーのボタンに隠れない", async (page) => {
  await page.click(".cm-content");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  const long = "これは長い文章です。右下のコピーのボタンの下まで届くように長くしておきます。";
  for (let i = 0; i < 30; i++) await page.keyboard.insertText(`${i + 1}行目：${long}\n`);
  await page.keyboard.type(`最後の行：${long}`);
  await page.waitForTimeout(50);
  const s = await page.evaluate(() => {
    const btn = document.querySelector(".pane-float").getBoundingClientRect();
    const cursor = getSelection().getRangeAt(0).getClientRects()[0] ?? getSelection().focusNode.parentElement.getBoundingClientRect();
    return { buttonTop: btn.top, cursorBottom: cursor.bottom };
  });
  assert.ok(s.cursorBottom <= s.buttonTop, `カーソルの行がコピーのボタンより上にある: ${JSON.stringify(s)}`);
});

await test("一覧の上下キーでも端に着く前にスクロールする", async (page) => {
  await freshFragment(page);
  const words = Array.from({ length: 30 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${i}`).join(" ");
  await page.keyboard.insertText(words + "\n");
  // マウスが一覧に載るとキーの案内が出て一覧の高さが変わるので、外しておく
  await page.mouse.move(600, 20);
  await page.keyboard.press("Control+Space");
  await page.waitForSelector(".hist-popup .at-item");
  const n = await page.locator(".hist-popup .at-item").count();
  const state = () =>
    page.evaluate(() => {
      const list = document.querySelector(".hist-popup .at-list");
      const sel = document.querySelector(".hist-popup .at-item.selected");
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

await test("画像を貼り付けると添付する。本文のコピーには画像を含めない", async (page) => {
  await freshFragment(page);
  await page.keyboard.type("この画面のボタンが押せない");
  await pasteInto(page, [["image.png", "image/png", PNG_1X1]]);
  assert.equal(await thumbs(page), 1);
  assert.equal(await text(page), "この画面のボタンが押せない", "本文には何も入れない");
  // サムネイルに画像の中身が出る
  await page.waitForFunction(() => document.querySelector("#attachments img")?.src.startsWith("data:image/png;base64,"));
  assert.ok((await page.textContent("#nav .row.selected")).includes("画像 1 枚"));
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast:has-text('画像 1 枚はサムネイルから')");
  assert.deepEqual(await copied(page), ["この画面のボタンが押せない"]);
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
  assert.ok((await page.getAttribute("#attachments .att-open", "title")).startsWith("画像 1"));
  await page.waitForSelector(".toast.error:has-text('PNG・JPEG・GIF・WebP')");
});

await test("画像だけの断片は空として消さない", async (page) => {
  await freshFragment(page);
  await pasteInto(page, [["image.png", "image/png", PNG_1X1]]);
  const n = await rows(page);
  // 別の断片に移っても消えない
  await page.keyboard.press("Control+n");
  await page.waitForTimeout(100);
  assert.equal(await rows(page), n + 1);
  await page.locator("#nav .row", { hasText: "画像 1 枚" }).locator(".row-main").click();
  assert.equal(await thumbs(page), 1);
  // 本文は空なのでコピーせず、画像のコピーを案内する
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast.error:has-text('サムネイルのコピー')");
  assert.deepEqual(await copied(page), []);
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

await browser.close();
await server.close();
console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
