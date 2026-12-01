import { describe, expect, it } from "vitest";
import { SuggestIndex, extractUrls, extractWords, insertText, listQueryFrom, nextWordLength, segments } from "./suggest";

const meta = (time = 1, pinned = false) => ({ time, pinned });

function index(...bodies: string[]) {
  const ix = new SuggestIndex();
  bodies.forEach((b, i) => ix.setSource(`f${i}`, b, meta(i + 1)));
  return ix;
}

describe("segments", () => {
  it("文字の種類の変わり目で区切り、URL とトークンは丸ごと", () => {
    const text = "PRのレビューを https://example.com/a. @[auth.ts](f://web/src/auth.ts)";
    const segs = segments(text).map((s) => text.slice(s.from, s.to));
    expect(segs).toEqual(["PR", "の", "レビュー", "を", " ", "https://example.com/a", ".", " ", "@[auth.ts](f://web/src/auth.ts)"]);
  });
});

describe("ghost", () => {
  it("一致した箇所から行末までを出す", () => {
    const ix = index("PRのレビューコメントを確認して修正してください\n次の行");
    expect(ix.ghost("PRのレ")?.text).toBe("ビューコメントを確認して修正してください");
  });

  it("英数字だけなら 3 文字、日本語を含むなら 2 文字から", () => {
    const ix = index("review the diff", "確認してください");
    expect(ix.ghost("re")).toBeNull();
    expect(ix.ghost("rev")?.text).toBe("iew the diff");
    expect(ix.ghost("確")).toBeNull();
    expect(ix.ghost("確認")?.text).toBe("してください");
  });

  it("送り仮名だけの語は、前の語と合わせて長さを測る", () => {
    const ix = index("内容を確認して修正してください");
    expect(ix.ghost("確認し")?.text).toBe("て修正してください");
  });

  it("行の先頭から長く一致するものを優先する", () => {
    const ix = index("テストを追加してください", "テストを追加して", "手順：テストを追加し、既存テストが通ることを確認");
    // 「テストを追加し」で始まる行より、行頭からの一致が長いもの
    expect(ix.ghost("手順：テストを追加")?.text).toBe("し、既存テストが通ることを確認");
  });

  it("同じ長さで一致したら、出てくる数が多いものを出す", () => {
    const ix = index("fix the bug", "fix the typo", "fix the bug");
    expect(ix.ghost("fix")?.text).toBe(" the bug");
  });

  it("語の途中からは一致させない", () => {
    const ix = index("prefixed value");
    expect(ix.ghost("fixed")).toBeNull();
  });

  it("大文字・小文字を区別せずに探す", () => {
    const ix = index("Review the diff");
    expect(ix.ghost("revi")?.text).toBe("ew the diff");
  });

  it("続きのない候補（打った文字列と同じ）は出さない", () => {
    const ix = index("review");
    expect(ix.ghost("review")).toBeNull();
  });

  it("https:// や www. を省いて打った URL にも一致させ、足す文字列を返す", () => {
    const ix = index("見て https://github.com/example/infra/pull/42 の件");
    expect(ix.ghost("github.com/ex")).toEqual({ text: "ample/infra/pull/42 の件", wordFrom: 0, prefix: "https://" });
    expect(ix.ghost("see https://github.com/ex")?.text).toBe("ample/infra/pull/42 の件");
  });

  it("参照トークンの途中には一致させない", () => {
    const ix = index("@[auth.ts](f://web/src/lib/auth.ts) の refreshToken を修正");
    expect(ix.ghost("auth")).toBeNull();
    expect(ix.ghost("@[auth.ts](f://web/src/lib/auth.ts) の re")?.text).toBe("freshToken を修正");
  });

  it("今編集している本文（extra）からも探す", () => {
    const ix = index();
    expect(ix.ghost("deploy", "deploy to staging")?.text).toBe(" to staging");
  });

  it("除外した行・単語を含む候補は出さない", () => {
    const ix = index("token の扱いを確認", "token ghp_secret123 を使う");
    expect(ix.ghost("token")?.text).toBe(" ghp_secret123 を使う");
    ix.excludes.add("ghp_secret123");
    expect(ix.ghost("token")?.text).toBe(" の扱いを確認");
    ix.excludes.add("token の扱いを確認");
    expect(ix.ghost("token")).toBeNull();
  });

  it("空白で終わるとき、行が空のときは出さない", () => {
    const ix = index("fix the bug");
    expect(ix.ghost("fix ")).toBeNull();
    expect(ix.ghost("")).toBeNull();
  });
});

describe("nextWordLength", () => {
  it("打ちかけの語なら語の終わりまで、切れ目からなら次の 1 語", () => {
    expect(nextWordLength("PR", "のレビューコメント")).toBe(1);
    expect(nextWordLength("PRの", "レビューコメントを")).toBe(8);
    expect(nextWordLength("fix", " the bug")).toBe(4);
    expect(nextWordLength("revi", "ew the diff")).toBe(2);
    expect(nextWordLength("see https://git", "hub.com/a/b c")).toBe(11);
  });
});

describe("extract", () => {
  it("URL の末尾の句読点を外す", () => {
    expect(extractUrls("see https://example.com/a/b. and (https://x.dev/y)")).toEqual(["https://example.com/a/b", "https://x.dev/y"]);
    expect(extractUrls("https://example.com/日本語")).toEqual(["https://example.com/"]);
  });

  it("単語は英字を含む 3 文字以上。URL とトークンの中は除く", () => {
    expect(extractWords("run npm test in src/lib/auth.ts, 42 and @codemirror/view https://x.dev/abc @[a](f://r/abc.ts)")).toEqual([
      "run",
      "npm",
      "test",
      "src/lib/auth.ts",
      "and",
      "@codemirror/view",
    ]);
  });
});

describe("list", () => {
  it("部分一致で URL・単語・行を出し、先頭で一致したものを上にする", () => {
    const ix = index("https://github.com/example/infra/pull/42 を見て", "pull request を作る");
    const items = ix.list("pull", null);
    expect(items.map((i) => `${i.kind}:${i.text}`)).toEqual([
      "url:https://github.com/example/infra/pull/42",
      "line:pull request を作る",
      "line:https://github.com/example/infra/pull/42 を見て",
    ]);
  });

  it("種類を絞れる。同じ文字列は出てくる数を数える", () => {
    const ix = index("npm run build", "npm run test", "npm run build");
    const items = ix.list("npm", "line");
    expect(items.map((i) => [i.text, i.count])).toEqual([
      ["npm run build", 2],
      ["npm run test", 1],
    ]);
  });

  it("検索語が空なら新しい順", () => {
    const ix = new SuggestIndex();
    ix.setSource("a", "old line", meta(1));
    ix.setSource("b", "new line", meta(2));
    expect(ix.list("", "line").map((i) => i.text)).toEqual(["new line", "old line"]);
  });

  it("除外したものは出さない", () => {
    const ix = index("ghp_secret123 を貼る");
    ix.excludes.add("ghp_secret123");
    expect(ix.list("ghp", null)).toEqual([]);
  });

  it("出所を差し替え・削除できる", () => {
    const ix = index("alpha line");
    ix.setSource("f0", "beta line", meta());
    expect(ix.list("line", "line").map((i) => i.text)).toEqual(["beta line"]);
    ix.retain(new Set());
    expect(ix.list("line", "line")).toEqual([]);
  });
});

describe("insertText と listQueryFrom", () => {
  it("行の候補は一致したところから行末まで", () => {
    const ix = index("内容を確認して修正してください");
    const [it] = ix.list("確認", "line");
    expect(insertText(it)).toBe("確認して修正してください");
  });

  it("検索語は直前の空白・句読点の後ろから", () => {
    expect(listQueryFrom("まず、確認")).toBe(3);
    expect(listQueryFrom("see github.com/ex")).toBe(4);
    expect(listQueryFrom("")).toBe(0);
  });
});
