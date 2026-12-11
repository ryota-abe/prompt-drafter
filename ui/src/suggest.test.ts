import { describe, expect, it } from "vitest";
import { KIND_ORDER, SuggestIndex, extractSkills, extractUrls, extractWords, insertText, listQueries, listQueryFrom, nextWordLength } from "./suggest";

const meta = (time = 1) => ({ time });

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
    const ix = index("main にマージして", "develop にマージして", "refreshToken を修正して");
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

  it("行頭では、前の行の最後の文節の後ろで改行していたところの、次の行の最初の文節を出す", () => {
    const ix = index("PRを確認してください。\n- 差分を見て\n- テストを流して", "ログを確認してください。\n  エラーを探して");
    const at = (prev: string, line = "") => ix.predict(line, undefined, 5, prev).map((g) => g.text);
    expect(at("このPRを確認してください。")).toEqual(["- 差分を", "エラーを"]);
    // 前の行の 2 文節目まで一致したものを上にする
    expect(at("ログを確認してください。")).toEqual(["エラーを", "- 差分を"]);
    expect(at("- 差分を見て")).toEqual(["- テストを"]);
    // 行頭の空白（自動で付いた字下げ）はそのまま
    expect(ix.predict("  ", undefined, 5, "ログを確認してください。")[0]).toMatchObject({ text: "エラーを", wordFrom: 2, afterBreak: true });
    // 行の途中で終わる文節や、行の最後の文節でも次の行がないものは出さない
    expect(at("PRを確認して")).toEqual([]);
    expect(at("テストを流して")).toEqual([]);
    // 前の行が空、または短すぎるときは出さない
    expect(at("")).toEqual([]);
    expect(at("の、")).toEqual([]);
  });

  it("空行をはさんだ行は、前の行の続きとしない", () => {
    const ix = index("ログを確認してください。\n\nエラーを探して");
    expect(ix.predict("", undefined, 5, "ログを確認してください。")).toEqual([]);
  });

  it("打ちかけの行でも、前の行の終わりを前の文節として見る", () => {
    const ix = index("ログを確認してください。\nエラーを探して", "レポートを書いて");
    expect(ix.predict("エ", undefined, 5, "ログを確認してください。")[0]?.text).toBe("ラーを");
    // 前の行が違えば、短い打ちかけの語では出さない
    expect(ix.predict("エ", undefined, 5, "差分を見てください。")).toEqual([]);
    // 改行の位置が違うものは一致としない
    expect(index("ログを確認してください。エラーを探して").predict("エ", undefined, 5, "ログを確認してください。")).toEqual([]);
  });

  it("今編集している本文の、カーソルのある行（空にしたもの）の後ろの行を続きとしない", () => {
    const ix = index();
    expect(ix.predict("", "ログを確認してください。\n\nエラーを探して", 5, "ログを確認してください。")).toEqual([]);
    expect(ix.predict("", "ログを確認してください。\nエラーを探して\nログを確認してください。\n", 5, "ログを確認してください。")[0]?.text).toBe(
      "エラーを",
    );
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

  it("単語は英字を含む 3 文字以上。URL の中は除く", () => {
    expect(extractWords("run npm test in src/lib/auth.ts, 42 and @codemirror/view https://x.dev/abc")).toEqual([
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
  it("部分一致で単語・言い回し・URL の順に出す。行は出さない", () => {
    const ix = index("https://github.com/example/infra/pull/42 を見て", "pull_request を作って", "pull_request を作ってからマージ");
    const items = ix.list("pull", null);
    const shown = items.map((i) => `${i.kind}:${i.text}`);
    expect(shown[0]).toBe("word:pull_request");
    expect(shown[1]).toBe("phrase:pull_request を");
    expect(shown.at(-1)).toBe("url:https://github.com/example/infra/pull/42");
    expect(items.map((i) => i.kind)).toEqual([...items.map((i) => i.kind)].sort((a, b) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b)));
  });

  it("種類を絞れる。同じ文字列は出てくる数を数える", () => {
    const ix = index("npm run build", "npm run test", "npm run build");
    const items = ix.list("u", "word");
    expect(items.map((i) => [i.text, i.count])).toEqual([
      ["run", 3],
      ["build", 2],
    ]);
  });

  it("言い回し：文節の連なり。多くの断片に出てくるものを上に", () => {
    const ix = index("ログを確認して修正してください", "エラーを確認して修正してください。", "一度だけ確認して終わる");
    const items = ix.list("確認", "phrase").map((i) => [i.text, i.count]);
    expect(items.slice(0, 2)).toEqual([
      ["確認して", 3],
      ["確認して修正してください", 2],
    ]);
    // 1 つの断片にしか出てこないものも出す
    expect(items).toContainEqual(["確認して終わる", 1]);
    const [it] = ix.list("修正", "phrase");
    expect(insertText(it)).toBe("修正してください");
  });

  it("打った語の末尾の文節で探し、長い検索語で一致したものを上にする", () => {
    const ix = index("テストを実行してから結果を確認する", "ビルドを実行する");
    const items = ix.list("今日はテストを実", "phrase");
    // 「今日はテストを実」を含むものはないので「テストを実」「実」で探す
    expect(items[0]).toMatchObject({ text: "テストを実行してから", query: "テストを実", match: 0 });
    expect(items.map((i) => i.query)).toEqual([...items.map((i) => i.query)].sort((a, b) => b.length - a.length));
    expect(items).toContainEqual(expect.objectContaining({ text: "ビルドを実行する", query: "実" }));
    expect(insertText(items[0])).toBe("テストを実行してから");
  });

  it("打ったものと同じ候補は出さない", () => {
    const ix = index("テストを実行して", "テストを書く");
    expect(ix.list("テスト", "phrase").map((i) => i.text)).not.toContain("テスト");
  });

  it("検索語が空なら新しい順", () => {
    const ix = new SuggestIndex();
    ix.setSource("a", "old_word", meta(1));
    ix.setSource("b", "new_word", meta(2));
    expect(ix.list("", "word").map((i) => i.text)).toEqual(["new_word", "old_word"]);
  });

  it("除外したものは出さない", () => {
    const ix = index("ghp_secret123 を貼る");
    ix.excludes.add("ghp_secret123");
    expect(ix.list("ghp", null)).toEqual([]);
  });

  it("出所を差し替え・削除できる", () => {
    const ix = index("alpha_word");
    ix.setSource("f0", "beta_word", meta());
    expect(ix.list("word", "word").map((i) => i.text)).toEqual(["beta_word"]);
    ix.retain(new Set());
    expect(ix.list("word", "word")).toEqual([]);
  });
});

describe("insertText と listQueryFrom", () => {
  it("検索語は直前の空白・句読点の後ろから", () => {
    expect(listQueryFrom("まず、確認")).toBe(3);
    expect(listQueryFrom("see github.com/ex")).toBe(4);
    expect(listQueryFrom("")).toBe(0);
  });

  it("検索語は末尾の 1 文節、2 文節…の連なりを長い順に", () => {
    expect(listQueries("今日はテストを実")[0]).toBe("今日はテストを実");
    expect(listQueries("今日はテストを実")).toContain("テストを実");
    expect(listQueries("今日はテストを実").at(-1)).toBe("実");
    expect(listQueries("src/lib/au")).toEqual(["src/lib/au"]);
    expect(listQueries("")).toEqual([""]);
  });
});

describe("スキル名", () => {
  it("行頭・空白・括弧の直後の / から始まる名前を取る", () => {
    expect(extractSkills("/code-review high で見て")).toEqual(["/code-review"]);
    expect(extractSkills("まず /anthropic-skills:grilling で詰めて、（/init）も")).toEqual(["/anthropic-skills:grilling", "/init"]);
    // 文の終わりの句読点は含めない
    expect(extractSkills("最後に /review.")).toEqual(["/review"]);
    expect(extractSkills("日本語の直後の/simplify")).toEqual(["/simplify"]);
  });

  it("パス・日付・A/B・URL は取らない", () => {
    expect(extractSkills("src/main.ts と /usr/bin と ~/foo と ./bar")).toEqual([]);
    expect(extractSkills("12/25 に A/B テスト")).toEqual([]);
    expect(extractSkills("https://github.com/ryota-abe/prompt-drafter")).toEqual([]);
    expect(extractSkills("/ だけ、/a は短すぎる")).toEqual([]);
  });

  it("/ だけなら過去のスキル名を全部出す。多くの断片に出てくるもの、新しいものを上に", () => {
    const ix = index("/code-review を実行して", "/init して\n/code-review high", "/simplify で整えて");
    expect(ix.skills("").map((s) => s.text)).toEqual(["/code-review", "/simplify", "/init"]);
    expect(ix.skills("")[0]).toMatchObject({ count: 2, match: -1 });
  });

  it("続けて打った文字で部分一致で絞る。先頭、- や : の後ろ、途中の順", () => {
    const ix = index("/review-pr", "/code-review", "/preview", "/anthropic-skills:grilling");
    expect(ix.skills("rev").map((s) => s.text)).toEqual(["/review-pr", "/code-review", "/preview"]);
    expect(ix.skills("grill").map((s) => s.text)).toEqual(["/anthropic-skills:grilling"]);
    // 大文字・小文字は区別しない
    expect(ix.skills("REV").map((s) => s.text)).toHaveLength(3);
    expect(ix.skills("code-r")[0]).toMatchObject({ text: "/code-review", match: 0 });
  });

  it("打ったものと同じ名前と、除外した名前は出さない。今編集している断片の別の行からも出す", () => {
    const ix = index("/code-review と /code-review-lite");
    expect(ix.skills("code-review").map((s) => s.text)).toEqual(["/code-review-lite"]);
    ix.excludes.add("/code-review-lite");
    expect(ix.skills("code").map((s) => s.text)).toEqual(["/code-review"]);
    expect(ix.skills("sim", "/simplify して\n").map((s) => s.text)).toEqual(["/simplify"]);
  });
});
