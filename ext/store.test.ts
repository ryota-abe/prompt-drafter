import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoStore, createdAtOf, memoFolder, stamp } from "./store";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);

let dir: string;
let store: MemoStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-"));
  store = new MemoStore(path.join(dir, "メモ"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("MemoStore", () => {
  it("フォルダーがなければ空", () => {
    expect(store.list()).toEqual([]);
  });

  it("作る・書き換える・アーカイブ・タグ・消す", () => {
    const at = new Date(2026, 11, 10, 15, 30, 12);
    const f = store.create("決済の調査\n本文", at);
    expect(f.id).toBe("20261210-153012");
    expect(f.displayTitle).toBe("決済の調査");
    expect(f.status).toBe("active");
    expect(f.createdAt).toBe(at.getTime());
    // 同じ秒に作っても別のファイルになる
    const g = store.create("", at);
    expect(g.id).toBe("20261210-153012-2");

    const u = store.updateBody(f.id, "決済の調査\n書き足した");
    expect(u.body).toBe("決済の調査\n書き足した");
    expect(u.updatedAt).toBeGreaterThan(f.updatedAt);
    expect(fs.readFileSync(path.join(store.dir, `${f.id}.md`), "utf8")).toBe("決済の調査\n書き足した");

    const a = store.setStatus(f.id, "archived");
    expect(a.status).toBe("archived");
    const t = store.setTags(f.id, ["#あとで", "調査", "あとで", " "]);
    expect(t.tags).toEqual(["あとで", "調査"]);
    expect(fs.readFileSync(path.join(store.dir, `${f.id}.md`), "utf8")).toBe(
      '---\ntags: ["あとで", "調査"]\narchived: true\n---\n決済の調査\n書き足した',
    );
    expect(store.list().map((x) => x.id)).toEqual([f.id, g.id]);

    store.delete(f.id);
    expect(store.list().map((x) => x.id)).toEqual([g.id]);
  });

  it("外で書いたファイルも読む（知らない欄は残す）", () => {
    fs.mkdirSync(store.dir, { recursive: true });
    const p = path.join(store.dir, "20260101-090000.md");
    fs.writeFileSync(p, "---\r\ntags:\r\n  - 定型\r\n  - 'あとで'\r\nmemo: 手で書いた\r\n---\r\n# 締めの言葉\r\nテストも\r\n");
    fs.writeFileSync(path.join(store.dir, "readme.txt"), "対象外");
    fs.writeFileSync(path.join(store.dir, "メモ.md"), "名前の形が違うものは対象外");
    const [f] = store.list();
    expect(f.tags).toEqual(["定型", "あとで"]);
    expect(f.body).toBe("# 締めの言葉\nテストも\n");
    expect(f.displayTitle).toBe("締めの言葉");
    store.setStatus(f.id, "archived");
    expect(fs.readFileSync(p, "utf8")).toBe('---\ntags: ["定型", "あとで"]\narchived: true\nmemo: 手で書いた\n---\n# 締めの言葉\nテストも\n');
  });

  it("画像を足す・読む・外す", () => {
    const f = store.create("画像つき");
    const a = store.addAttachment(f.id, PNG);
    expect(a.attachments.map((x) => [x.id, x.mime, x.position])).toEqual([[`${f.id}/1.png`, "image/png", 1]]);
    const b = store.addAttachment(f.id, JPEG);
    expect(b.attachments.map((x) => x.id)).toEqual([`${f.id}/1.png`, `${f.id}/2.jpg`]);
    expect(b.updatedAt).toBeGreaterThan(f.updatedAt);
    expect(store.attachmentData(`${f.id}/2.jpg`)).toEqual({ mime: "image/jpeg", data: Buffer.from(JPEG) });
    expect(() => store.addAttachment(f.id, Uint8Array.from([1, 2, 3]))).toThrow("PNG・JPEG・GIF・WebP");
    store.removeAttachment(`${f.id}/1.png`);
    const c = store.removeAttachment(`${f.id}/2.jpg`);
    expect(c.attachments).toEqual([]);
    expect(fs.existsSync(path.join(store.dir, f.id))).toBe(false);
  });

  it("画像は 20 枚まで、消すと画像のフォルダーも消す", () => {
    const f = store.create("たくさん");
    for (let i = 0; i < 20; i++) store.addAttachment(f.id, PNG);
    expect(() => store.addAttachment(f.id, PNG)).toThrow("20 枚まで");
    store.delete(f.id);
    expect(fs.readdirSync(store.dir)).toEqual([]);
  });

  it("断片をゴミ箱に移す。移せなければそのまま消す", async () => {
    const f = store.create("要らないメモ");
    store.addAttachment(f.id, PNG);
    const moved: string[] = [];
    expect(await store.remove(f.id, async (p) => void (moved.push(path.basename(p)), fs.rmSync(p, { recursive: true })))).toBe(true);
    expect(moved).toEqual([`${f.id}.md`, f.id]);
    expect(store.list()).toEqual([]);
    expect(store.isOwnWrite(path.join(store.dir, `${f.id}.md`))).toBe(true);

    const g = store.create("ゴミ箱が使えない");
    expect(
      await store.remove(g.id, async () => {
        throw new Error("ゴミ箱がありません");
      }),
    ).toBe(false);
    expect(fs.readdirSync(store.dir)).toEqual([]);
    await expect(store.remove("../x")).rejects.toThrow("ID が正しくありません");
  });

  it("フォルダーの外を指す ID は受け付けない", () => {
    expect(() => store.get("../x")).toThrow("ID が正しくありません");
    expect(() => store.attachmentData("20260101-090000/../../x.png")).toThrow();
    expect(() => store.removeAttachment("../../etc/passwd")).toThrow();
  });

  it("自分で書いたファイルを見分ける", () => {
    const f = store.create("x");
    expect(store.isOwnWrite(path.join(store.dir, `${f.id}.md`))).toBe(true);
    expect(store.isOwnWrite(path.join(store.dir, "20000101-000000.md"))).toBe(false);
  });

  it("ファイル名の日時", () => {
    expect(stamp(new Date(2026, 0, 2, 3, 4, 5))).toBe("20260102-030405");
    expect(createdAtOf("20260102-030405-2")).toBe(new Date(2026, 0, 2, 3, 4, 5).getTime());
    expect(createdAtOf("x")).toBeNull();
  });

  it("保存先フォルダーの設定", () => {
    expect(memoFolder("", "/home/u")).toBe(path.join("/home/u", "Documents", "プロンプトメモ"));
    expect(memoFolder("~/memo", "/home/u")).toBe(path.join("/home/u", "memo"));
    expect(memoFolder("%USERPROFILE%\\メモ", "/h", { USERPROFILE: "C:\\Users\\u" })).toBe("C:\\Users\\u\\メモ");
    expect(memoFolder("%NOPE%\\x", "/h", {})).toBe("%NOPE%\\x");
  });
});
