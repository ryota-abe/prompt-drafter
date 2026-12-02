import { describe, expect, it } from "vitest";
import { SuggestIndex, extractUrls, extractWords, insertText, listQueryFrom, nextWordLength } from "./suggest";

const meta = (time = 1, pinned = false) => ({ time, pinned });

function index(...bodies: string[]) {
  const ix = new SuggestIndex();
  bodies.forEach((b, i) => ix.setSource(`f${i}`, b, meta(i + 1)));
  return ix;
}

const texts = (ix: SuggestIndex, line: string, extra?: string) => ix.predict(line, extra).map((g) => g.text);

describe("predict", () => {
  it("打ちかけの文節の続きを、文節の終わりまで出す", () => {
    const ix = index("PRのレビューコメントを確認して修正してください\n次の行");
    expect(ix.ghost("PRのレ")?.text).toBe("ビューコメントを");
    expect(ix.ghost("PRのレビューコメントを確")?.text).toBe("認して");
  });

  it("文節の区切りまで打ったら、次の文節を出す。候補は複数", () => {
    const ix = index("PRの差分を確認して", "PRのレビューコメントを確認して", "PRのレビューコメントを読んで");
    expect(texts(ix, "PRの")).toEqual(["レビューコメントを", "差分を"]);
    // 同じくらいなら新しいものを上にする
    expect(texts(ix, "PRのレビューコメントを")).toEqual(["読んで", "確認して"]);
  });

  it("前の文節が長く一致するものを、出てくる数より優先する", () => {
    const ix = index("ログを確認して", "ログを確認して", "エラーのログを消して");
    expect(texts(ix, "エラーのログを")[0]).toBe("消して");
    expect(texts(ix, "ログを")[0]).toBe("確認して");
  });

  it("ブランチ名・識別子は、文字列が違っても種類が同じなら前の語として一致させる", () => {
    const ix = index("@[main](b://web/main)にマージして", "@[develop](b://web/develop)にマージして", "refreshToken を修正して");
    expect(ix.ghost("@[feature/x](b://web/feature/x)に")?.text).toBe("マージして");
    expect(ix.ghost("@[feature/x](b://web/feature/x)")?.text).toBe("にマージして");
    expect(ix.ghost("feature/login に")?.text).toBe("マージして");
    expect(ix.ghost("accessToken を")?.text).toBe("修正して");
  });

  it("送り仮名だけの短い続き（「て」）は次の文節までのばす", () => {
    const ix = index("内容を確認して修正してください");
    expect(ix.ghost("確認し")?.text).toBe("て修正してください");
  });

  it("打ちかけの語が短いときは、前の文節が一致したものだけ", () => {
    const ix = index("PRのレビューコメントを確認して", "レポートを書いて");
    expect(ix.ghost("レ")).toBeNull();
    expect(ix.ghost("PRのレ")?.text).toBe("ビューコメントを");
    expect(ix.ghost("re")).toBeNull();
  });

  it("英語は語ごと。2 つ以上の出所に出る長めの候補も出す", () => {
    const ix = index("fix the bug", "fix the typo", "fix the bug");
    expect(texts(ix, "fix the")).toEqual([" bug", " typo"]);
    expect(texts(ix, "fix ")).toEqual(["the ", "the bug"]);
  });

  it("行の先頭から長く一致するものを優先する", () => {
    const ix = index("テストを追加してください", "テストを追加して", "手順：テストを追加し、既存テストが通ることを確認");
    expect(ix.ghost("手順：テストを追加")?.text).toBe("し、既存テストが");
  });

  it("語の途中からは一致させない。大文字・小文字は区別しない", () => {
    expect(index("prefixed value").ghost("fixed")).toBeNull();
    expect(index("Review the diff").ghost("revi")?.text).toBe("ew");
  });

  it("続きのない候補（打った文字列と同じ）は出さない", () => {
    expect(index("review").ghost("review")).toBeNull();
  });

  it("https:// や www. を省いて打った URL にも一致させ、足す文字列を返す", () => {
    const ix = index("見て https://github.com/example/infra/pull/42 の件");
    expect(ix.ghost("github.com/ex")).toEqual({ text: "ample/infra/pull/42", wordFrom: 0, prefix: "https://", afterBreak: false });
    expect(ix.ghost("see https://github.com/ex")?.text).toBe("ample/infra/pull/42");
  });

  it("参照トークンの途中には一致させない", () => {
    const ix = index("@[auth.ts](f://web/src/lib/auth.ts) の refreshToken を修正");
    expect(ix.ghost("auth")).toBeNull();
    expect(ix.ghost("@[auth.ts](f://web/src/lib/auth.ts) の re")?.text).toBe("freshToken");
  });

  it("今編集している本文（extra）からも探す", () => {
    expect(index().ghost("deploy", "deploy to staging")?.text.trimEnd()).toBe(" to");
  });

  it("除外した行・単語を含む候補は出さない", () => {
    const ix = index("token の扱いを確認", "token ghp_secret123 を使う");
    expect(ix.ghost("token")?.text).toBe(" ghp_secret123 を");
    ix.excludes.add("ghp_secret123");
    expect(ix.ghost("token")?.text).toBe(" の扱いを");
    ix.excludes.add("token の扱いを確認");
    expect(ix.ghost("token")).toBeNull();
  });

  it("行が空のとき、短い文節の区切りの直後は出さない", () => {
    const ix = index("fix the bug", "その、件");
    expect(ix.ghost("")).toBeNull();
    expect(ix.ghost("の、")).toBeNull();
  });
});

describe("nextWordLength", () => {
  it("打ちかけの文節なら文節の終わりまで、切れ目からなら次の 1 文節", () => {
    expect(nextWordLength("PR", "のレビューコメント")).toBe(1);
    expect(nextWordLength("PRの", "レビューコメントを確認して")).toBe(9);
    expect(nextWordLength("確認", "して修正してください")).toBe(2);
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

  it("言い回し：2 つ以上の断片に出てくる文節の連なり", () => {
    const ix = index("ログを確認して修正してください", "エラーを確認して修正してください。", "一度だけ確認して終わる");
    const items = ix.list("確認", "phrase").map((i) => [i.text, i.count]);
    expect(items.slice(0, 2)).toEqual([
      ["確認して", 3],
      ["確認して修正してください", 2],
    ]);
    expect(items.map(([t]) => t)).not.toContain("確認して終わる");
    const [it] = ix.list("修正", "phrase");
    expect(insertText(it)).toBe("修正してください");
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
