// 断片に添付する画像（docs/image-attachments.md）。

/** 1 枚の大きさの上限（Rust の drafter-core::attachment と同じ） */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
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
