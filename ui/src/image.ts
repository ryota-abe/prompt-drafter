// 断片に添付する画像（docs/image-attachments.md）。

import { MAX_IMAGE_BYTES } from "./memo";

export { MAX_IMAGE_BYTES };
/** 添付できる形式 */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** バイト列を base64 にする（大きな画像でも引数の数の上限にかからないよう分けて変換する） */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** 貼り付け・ドロップされたもののうち、画像として添付するファイル。
 *  文字列もあるとき（Excel や Word からのコピー）は文字列を貼るので、画像は添付しない。 */
export function pastedImages(data: Pick<DataTransfer, "getData" | "files"> | null, dropped = false): File[] {
  if (!data) return [];
  const files = [...data.files];
  if (!files.length) return [];
  if (!dropped && data.getData("text/plain").trim()) return [];
  return files;
}

/** 添付できないファイルの理由。添付できれば null */
export function imageProblem(file: Pick<File, "type" | "size">): string | null {
  if (!IMAGE_TYPES.includes(file.type)) return "PNG・JPEG・GIF・WebP の画像だけ添付できます";
  if (file.size > MAX_IMAGE_BYTES) return "画像が大きすぎます（10MB まで）";
  return null;
}

/** 画像（data URL）をクリップボードに入れる。PNG 以外は PNG にしてから入れる（クリップボードは PNG しか受け付けないため） */
export async function copyImageToClipboard(dataUrl: string): Promise<void> {
  try {
    // fetch(dataUrl) は使わない。VS Code の画面の CSP（connect-src なし）で止められる（Failed to fetch）
    let blob = dataUrlToBlob(dataUrl);
    if (blob.type !== "image/png") {
      // GIF は最初のコマだけになる
      const bmp = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bmp.width, bmp.height);
      canvas.getContext("2d")!.drawImage(bmp, 0, 0);
      blob = await canvas.convertToBlob({ type: "image/png" });
    }
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
  } catch (e) {
    throw new Error(`画像をクリップボードに入れられませんでした（${e instanceof Error ? e.message : String(e)}）`);
  }
}

/** data URL（base64）を Blob にする */
export function dataUrlToBlob(dataUrl: string): Blob {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl);
  if (!m || !m[2]) throw new Error("画像のデータを読めませんでした");
  const bin = atob(m[3]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: m[1] ?? "application/octet-stream" });
}
