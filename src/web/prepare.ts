import { MAX_PUT_BYTES } from "../protocol/index.ts";
import { safeName, stampOf } from "./file-name.ts";

/** 人が選んだか、貼り付けたか、落としたもの。 */
export type Picked = { readonly file: File; readonly isFolder: boolean };

/** 送る前に断るわけ。 */
export type Refusal = "folder" | "empty" | "tooBig" | "unreadable";

export type Prepared =
  | { readonly kind: "ready"; readonly name: string; readonly bytes: Uint8Array }
  | { readonly kind: "refused"; readonly why: Refusal };

/** ここまでの PNG と GIF は、画質を落とさずに送る。1 Mbps の回線で 15 秒ほどかかる。 */
const SMALL_BYTES = 1024 * 1024;
/** 縮めた画像の長い辺。5K の画面の写しでも、13px の文字が読める。 */
const MAX_SIDE_PX = 2000;

/** 貼り付けたか、落としたもののうち、ファイル。イベントを受けたその場で呼ぶ。あとでは読めない。 */
export function filesIn(transfer: DataTransfer): Picked[] {
  return [...transfer.items].flatMap((item) => {
    const file = item.kind === "file" ? item.getAsFile() : null;
    return file ? [{ file, isFolder: item.webkitGetAsEntry()?.isDirectory === true }] : [];
  });
}

/** 画像は、向きを直し、撮った場所などの記録を落とし、大きければ縮める。ほかのファイルは中身を変えない。 */
export async function prepare({ file, isFolder }: Picked, now: Date): Promise<Prepared> {
  if (isFolder) return { kind: "refused", why: "folder" };
  if (file.size === 0) return { kind: "refused", why: "empty" };
  try {
    const type = imageTypeOf(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
    // HEIC などを開けないブラウザもある。開けなければ、ほかのファイルと同じに送る。
    const image = type && (await remake(file, type).catch(() => null));
    if ((image ?? file).size > MAX_PUT_BYTES) return { kind: "refused", why: "tooBig" };
    const bytes = new Uint8Array(await (image ?? file).arrayBuffer());
    const name = image ? `image-${stampOf(now)}${EXTENSION[image.type]}` : safeName(file.name, now);
    return { kind: "ready", name, bytes };
  } catch {
    // 選んだあとで消えたか、読む権限がない。
    return { kind: "refused", why: "unreadable" };
  }
}

const EXTENSION: Readonly<Record<string, string>> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif" };

type ImageType = "png" | "jpeg" | "gif" | "webp" | "heic";

/** 名前や、ブラウザの言う種類は、中身と違うことがある。 */
function imageTypeOf(head: Uint8Array): ImageType | null {
  const text = String.fromCharCode(...head);
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "png";
  if (text.startsWith("\xff\xd8\xff")) return "jpeg";
  if (/^GIF8[79]a/.test(text)) return "gif";
  if (/^RIFF.{4}WEBP/s.test(text)) return "webp";
  if (/^.{4}ftyp(hei[cxms]|hev[cxms]|mif1|msf1)/s.test(text)) return "heic";
  return null;
}

async function remake(file: File, type: ImageType): Promise<Blob> {
  const bitmap = await createImageBitmap(new Blob([file], { type: `image/${type}` }));
  try {
    if (file.size <= SMALL_BYTES && type === "png") return withoutPngRecords(new Uint8Array(await file.arrayBuffer()));
    if (file.size <= SMALL_BYTES && type === "gif") return new Blob([file], { type: "image/gif" });
    return await redraw(bitmap, type === "jpeg" || type === "heic");
  } finally {
    bitmap.close();
  }
}

/** 描き直すと、向きが直り、元のファイルにあった記録は残らない。元より大きくはしない。 */
async function redraw(bitmap: ImageBitmap, isPhoto: boolean): Promise<Blob> {
  const scale = Math.min(1, MAX_SIDE_PX / Math.max(bitmap.width, bitmap.height));
  const side = (length: number) => Math.max(1, Math.round(length * scale));
  const canvas = new OffscreenCanvas(side(bitmap.width), side(bitmap.height));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("描く場所を作れない");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  if (!isPhoto) {
    const png = await canvas.convertToBlob({ type: "image/png" });
    if (png.size <= SMALL_BYTES) return png;
  }
  // JPEG には透明がない。塗らないと、黒い背景になる。
  context.globalCompositeOperation = "destination-over";
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
}

/** 絵と色と動きに要るもの。ほかは、撮った場所・日時・使ったソフトなどの記録。 */
const PNG_CHUNKS = /^(IHDR|PLTE|IDAT|IEND|tRNS|cHRM|gAMA|iCCP|sBIT|sRGB|cICP|pHYs|acTL|fcTL|fdAT)$/;

/** PNG は [長さ u32 BE][種類 4 文字][中身][CRC] の並びなので、描き直さずに記録だけを除ける。 */
function withoutPngRecords(png: Uint8Array<ArrayBuffer>): Blob {
  const view = new DataView(png.buffer);
  const kept = [png.subarray(0, 8)];
  let type = "";
  for (let at = 8; type !== "IEND" && at + 12 <= png.length; ) {
    const end = at + 12 + view.getUint32(at);
    type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    if (PNG_CHUNKS.test(type)) kept.push(png.subarray(at, end));
    at = end;
  }
  return new Blob(kept, { type: "image/png" });
}
