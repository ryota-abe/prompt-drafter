import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES, bytesToBase64, dataUrlToBlob, imageProblem, pastedImages } from "./image";

function transfer(text: string, files: { name: string; type: string }[]) {
  return {
    getData: (t: string) => (t === "text/plain" ? text : ""),
    files: files.map((f) => new File(["x"], f.name, { type: f.type })) as unknown as FileList,
  };
}

describe("bytesToBase64", () => {
  it("小さなバイト列", () => {
    expect(bytesToBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("iVBORw==");
    expect(bytesToBase64(new Uint8Array())).toBe("");
  });
  it("分けて変換しても同じ", () => {
    const big = new Uint8Array(0x8000 * 2 + 5).map((_, i) => i % 251);
    expect(atob(bytesToBase64(big)).length).toBe(big.length);
    expect(atob(bytesToBase64(big)).charCodeAt(0x8000 + 1)).toBe((0x8000 + 1) % 251);
  });
});

describe("pastedImages", () => {
  it("画像だけを貼ったら添付する", () => {
    expect(pastedImages(transfer("", [{ name: "image.png", type: "image/png" }]))).toHaveLength(1);
  });
  it("文字列もあるときは文字列を貼る", () => {
    expect(pastedImages(transfer("A1", [{ name: "image.png", type: "image/png" }]))).toHaveLength(0);
  });
  it("ドロップは文字列があっても添付する", () => {
    expect(pastedImages(transfer("C:\\shot.png", [{ name: "shot.png", type: "image/png" }]), true)).toHaveLength(1);
  });
  it("ファイルがなければ何もしない", () => {
    expect(pastedImages(transfer("text", []))).toHaveLength(0);
    expect(pastedImages(null)).toHaveLength(0);
  });
});

describe("imageProblem", () => {
  it("形式と大きさ", () => {
    expect(imageProblem({ type: "image/png", size: 10 })).toBeNull();
    expect(imageProblem({ type: "image/svg+xml", size: 10 })).toContain("PNG・JPEG");
    expect(imageProblem({ type: "application/pdf", size: 10 })).toContain("PNG・JPEG");
    expect(imageProblem({ type: "image/jpeg", size: MAX_IMAGE_BYTES + 1 })).toContain("大きすぎます");
  });
});

describe("dataUrlToBlob", () => {
  it("base64 の data URL を Blob にする", async () => {
    const b = dataUrlToBlob("data:image/png;base64,iVBORw==");
    expect(b.type).toBe("image/png");
    expect([...new Uint8Array(await b.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
  it("base64 でなければ断る", () => {
    expect(() => dataUrlToBlob("data:text/plain,abc")).toThrow("読めませんでした");
    expect(() => dataUrlToBlob("https://example.com/a.png")).toThrow();
  });
});
