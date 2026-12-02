import { describe, expect, it } from "vitest";
import { atomClass, phrases } from "./phrase";

const show = (text: string) => phrases(text).map((p) => text.slice(p.from, p.to)).join("|");

describe("phrases", () => {
  it("助詞・助動詞・補助動詞を前の語に付ける", () => {
    expect(show("PRのレビューコメントを確認して修正してください")).toBe("PRの|レビューコメントを|確認して|修正してください");
    expect(show("まずは原因を調べて、わかったことを報告してください")).toBe("まずは|原因を|調べて、|わかった|ことを|報告してください");
    expect(show("仕様書作成をお願いできますか")).toBe("仕様書作成を|お願いできますか");
    expect(show("変更点を箇条書きでまとめてください")).toBe("変更点を|箇条書きで|まとめてください");
  });

  it("英数字の並び・URL・参照トークンは丸ごと 1 語", () => {
    expect(show("src/main.tsの初期化処理を別の関数に切り出したい")).toBe("src/main.tsの|初期化処理を|別の|関数に|切り出したい");
    expect(show("fix the flaky test in e2e/run.mjs")).toBe("fix |the |flaky |test |in |e2e/run.mjs");
    expect(show("見て https://example.com/a/b の件")).toBe("見て |https://example.com/a/b の|件");
    expect(show("refreshToken を修正して main ブランチに")).toBe("refreshToken を|修正して |main |ブランチに");
    expect(show("@[main](b://web/main)にマージして")).toBe("@[main](b://web/main)に|マージして");
  });

  it("先頭の語の種類", () => {
    const ps = phrases("@[a.ts](f://web/src/a.ts)の refreshToken を feature/login に");
    expect(ps.map((p) => p.atom)).toEqual(["file", "ident", "branch"]);
  });
});

describe("atomClass", () => {
  it("形で種類を決める", () => {
    expect(atomClass("feature/login-form")).toBe("branch");
    expect(atomClass("main")).toBe("branch");
    expect(atomClass("src/lib/auth.ts")).toBe("file");
    expect(atomClass("README.md")).toBe("file");
    expect(atomClass("3fa9c1e")).toBe("commit");
    expect(atomClass("#42")).toBe("num");
    expect(atomClass("refreshToken")).toBe("ident");
    expect(atomClass("user_id")).toBe("ident");
    expect(atomClass("github.com/a/b")).toBe("url");
    expect(atomClass("/review")).toBe("skill");
    expect(atomClass("PR")).toBeNull();
    expect(atomClass("fix")).toBeNull();
  });
});
