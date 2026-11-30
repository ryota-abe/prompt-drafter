import { describe, expect, it } from "vitest";
import { type GraphEdge, layoutGraph } from "./graph";

const ups = (edges: GraphEdge[]) => edges.filter((e) => !e.down).map((e) => [e.from, e.to]);
const downs = (edges: GraphEdge[]) => edges.filter((e) => e.down).map((e) => [e.from, e.to]);

describe("layoutGraph", () => {
  it("一直線の履歴は 1 列", () => {
    const g = layoutGraph([
      { sha: "c", parents: ["b"] },
      { sha: "b", parents: ["a"] },
      { sha: "a", parents: [] },
    ]);
    expect(g.map((r) => r.col)).toEqual([0, 0, 0]);
    expect(g.map((r) => r.width)).toEqual([1, 1, 1]);
    expect(ups(g[0].edges)).toEqual([]);
    expect(downs(g[0].edges)).toEqual([[0, 0]]);
    expect(ups(g[2].edges)).toEqual([[0, 0]]);
    expect(downs(g[2].edges)).toEqual([]);
    expect(new Set(g.map((r) => r.color)).size).toBe(1);
  });

  it("マージは 2 列に分かれ、分岐元で合流する", () => {
    //   m
    //   |\
    //   | b
    //   a |
    //   |/
    //   x
    const g = layoutGraph([
      { sha: "m", parents: ["a", "b"] },
      { sha: "b", parents: ["x"] },
      { sha: "a", parents: ["x"] },
      { sha: "x", parents: [] },
    ]);
    expect(g[0]).toMatchObject({ col: 0, merge: true, width: 2 });
    expect(downs(g[0].edges)).toEqual([
      [0, 0],
      [0, 1],
    ]);
    expect(g[1].col).toBe(1);
    // b の行で a のレーン（列 0）は通り抜ける
    expect(ups(g[1].edges)).toEqual([
      [1, 1],
      [0, 0],
    ]);
    // a の親 x はすでに列 1 が待っているので、そこへ合流する
    expect(g[2].col).toBe(0);
    expect(downs(g[2].edges)).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(g[3].col).toBe(1);
    expect(g[3].width).toBe(2);
    expect(g[1].color).not.toBe(g[0].color);
  });

  it("別々の先端は別の列、親が表示外なら線は下に抜ける", () => {
    const g = layoutGraph([
      { sha: "p", parents: ["z"] },
      { sha: "q", parents: ["y"] },
    ]);
    expect(g.map((r) => r.col)).toEqual([0, 1]);
    expect(downs(g[1].edges)).toEqual([
      [1, 1],
      [0, 0],
    ]);
  });

  it("空いた列を再利用する", () => {
    const g = layoutGraph([
      { sha: "m", parents: ["a", "b"] },
      { sha: "b", parents: ["a"] },
      { sha: "t", parents: ["s"] },
    ]);
    // b の線は a に合流して列 1 が空く。次の先端 t は列 1 に入る
    expect(downs(g[1].edges)).toEqual([
      [1, 0],
      [0, 0],
    ]);
    expect(g[2].col).toBe(1);
  });
});
