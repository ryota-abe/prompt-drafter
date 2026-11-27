import { describe, expect, it } from "vitest";
import { decodeTokenText, encodeToken, parseTokens, renderLabels } from "./tokens";

describe("tokens", () => {
  it("Rust と同じ形式でエンコードする", () => {
    // crates/drafter-core/src/token.rs の roundtrip テストと同じ入力
    const t = { kind: "f" as const, repo: "my/repo", value: "src/a (1)].ts", label: "a (1)].ts" };
    const enc = encodeToken(t);
    expect(enc).toBe("@[a (1%29%5D.ts](f://my%2Frepo/src/a %281%29%5D.ts)");
    expect(parseTokens(`見て ${enc} を`)[0].token).toEqual(t);
    expect(decodeTokenText(enc)).toEqual(t);
  });

  it("ラベルに展開する", () => {
    const f = encodeToken({ kind: "f", repo: "web", value: "src/lib/auth.ts", label: "auth.ts" });
    const c = encodeToken({ kind: "c", repo: "api", value: "a1b2c3d4e5", label: "a1b2c3d" });
    expect(renderLabels(`${f} と ${c}`)).toBe("auth.ts と a1b2c3d");
    expect(renderLabels("a@b.com")).toBe("a@b.com");
  });

  it("マルチバイトのラベル", () => {
    const t = { kind: "s" as const, repo: "", value: "レビュー", label: "レビュー" };
    expect(parseTokens(encodeToken(t))[0].token).toEqual(t);
  });
});
