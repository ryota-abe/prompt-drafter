// `@c` の候補を `git log --graph` のようなツリーで描くためのレーン割り当てと SVG。
//
// 行は「子が親より前」の順に並んでいる前提（Rust 側が `git log --date-order` の順で返す）。
// 各行の上半分（上端→コミットの点）と下半分（点→下端）に線を引き、隣の行とつながって見えるようにする。

export interface GraphInput {
  sha: string;
  parents: string[];
}

/** 線の1本。`down=false` は上半分（上端の列 from → 点の高さの列 to）、`true` は下半分 */
export interface GraphEdge {
  from: number;
  to: number;
  down: boolean;
  color: number;
}

export interface GraphRow {
  /** コミットの点の列 */
  col: number;
  color: number;
  /** この行で使う列の数 */
  width: number;
  merge: boolean;
  edges: GraphEdge[];
}

type Lane = { sha: string; color: number } | null;

export function layoutGraph(rows: GraphInput[]): GraphRow[] {
  let lanes: Lane[] = [];
  let nextColor = 0;
  const out: GraphRow[] = [];
  const freeSlot = () => {
    const i = lanes.indexOf(null);
    if (i >= 0) return i;
    lanes.push(null);
    return lanes.length - 1;
  };

  for (const r of rows) {
    const edges: GraphEdge[] = [];
    const hits = lanes.flatMap((l, i) => (l?.sha === r.sha ? [i] : []));
    const col = hits.length ? hits[0] : freeSlot();
    const color = hits.length ? lanes[col]!.color : nextColor++;
    const widthBefore = lanes.length;

    // 上半分：このコミットを待っていたレーンは点に集まり、ほかはまっすぐ通り抜ける
    const through: number[] = [];
    lanes.forEach((l, i) => {
      if (!l) return;
      if (l.sha === r.sha) edges.push({ from: i, to: col, down: false, color: l.color });
      else through.push(i);
    });
    for (const i of through) edges.push({ from: i, to: i, down: false, color: lanes[i]!.color });
    for (const i of hits) lanes[i] = null;

    // 下半分：親へのレーン。すでに別のレーンが同じ親を待っていればそこへ合流する
    r.parents.forEach((p, n) => {
      const j = lanes.findIndex((l) => l?.sha === p);
      if (j >= 0) {
        edges.push({ from: col, to: j, down: true, color: lanes[j]!.color });
        return;
      }
      const slot = n === 0 && lanes[col] === null ? col : freeSlot();
      const c = n === 0 ? color : nextColor++;
      lanes[slot] = { sha: p, color: c };
      edges.push({ from: col, to: slot, down: true, color: c });
    });
    for (const i of through) edges.push({ from: i, to: i, down: true, color: lanes[i]!.color });

    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    out.push({ col, color, width: Math.max(widthBefore, lanes.length, col + 1), merge: r.parents.length > 1, edges });
  }
  return out;
}

export const LANE = 12;
export const ROW_H = 26;
/** これより多い列ははみ出した分を切る */
export const MAX_LANES = 12;
export const COLORS = 8;

const SVG = "http://www.w3.org/2000/svg";
const x = (col: number) => col * LANE + LANE / 2;

export function graphSvg(row: GraphRow): SVGSVGElement {
  const lanes = Math.min(row.width, MAX_LANES);
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "graph");
  svg.setAttribute("width", String(lanes * LANE));
  svg.setAttribute("height", String(ROW_H));
  svg.setAttribute("viewBox", `0 0 ${lanes * LANE} ${ROW_H}`);
  svg.setAttribute("aria-hidden", "true");
  const mid = ROW_H / 2;
  for (const e of row.edges) {
    const [y1, y2] = e.down ? [mid, ROW_H] : [0, mid];
    const x1 = x(e.from);
    const x2 = x(e.to);
    const path = document.createElementNS(SVG, "path");
    // 列が変わる線は S 字の曲線にする
    const d = x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${y2} ${x2} ${y1} ${x2} ${y2}`;
    path.setAttribute("d", d);
    path.setAttribute("class", `g-line g-c${e.color % COLORS}`);
    svg.append(path);
  }
  const dot = document.createElementNS(SVG, "circle");
  dot.setAttribute("cx", String(x(row.col)));
  dot.setAttribute("cy", String(mid));
  dot.setAttribute("r", row.merge ? "3" : "3.5");
  dot.setAttribute("class", `g-dot g-c${row.color % COLORS}` + (row.merge ? " g-merge" : ""));
  svg.append(dot);
  return svg;
}
