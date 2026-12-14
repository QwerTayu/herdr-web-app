import { MAX_PUT_BYTES } from "../protocol/index.ts";
import { safeName, stampOf } from "./file-name.ts";
import { isTurnedPng, withoutRecords } from "./records.ts";

/** 人が選んだか、貼り付けたか、落としたもの。 */
export type Picked = { readonly file: File; readonly isFolder: boolean };

/** 送る前に断るわけ。 */
export type Refusal = "folder" | "empty" | "tooBig" | "unreadable";

export type Prepared =
  | {
      readonly kind: "ready";
      readonly name: string;
      readonly bytes: Uint8Array;
      /** 記録を落として作り直した画像の種類（image/png など）。作り直していなければ null で、`bytes` は元のファイルのまま。 */
      readonly remadeAs: string | null;
      /** 撮った場所などの記録がありそうなのに、このブラウザでは除けないもの。 */
      readonly keepsRecords: boolean;
    }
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
    const image = type && (await remake(file, type));
    if ((image ?? file).size > MAX_PUT_BYTES) return { kind: "refused", why: "tooBig" };
    const bytes = new Uint8Array(await (image ?? file).arrayBuffer());
    const name = image ? `image-${stampOf(now)}${EXTENSION[image.type]}` : safeName(file.name, now);
    return { kind: "ready", name, bytes, remadeAs: image?.type ?? null, keepsRecords: type !== null && image === null };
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

/** 記録のない画像を作る。HEIC などを開けないブラウザでは、できずに null になることがある。 */
async function remake(file: File, type: ImageType): Promise<Blob | null> {
  const read = async () => new Uint8Array(await file.arrayBuffer());
  const strip = async () => withoutRecords(type, await read());
  const isSmall = file.size <= SMALL_BYTES;
  const keepsQuality = isSmall && (type === "gif" || (type === "png" && !isTurnedPng(await read())));
  return (keepsQuality ? await strip() : null) ?? (await redraw(file, type).catch(strip));
}

async function redraw(file: File, type: ImageType): Promise<Blob> {
  const bitmap = await createImageBitmap(new Blob([file], { type: `image/${type}` }));
  try {
    return await draw(bitmap, type === "jpeg" || type === "heic");
  } finally {
    bitmap.close();
  }
}

/** 描き直すと、向きが直り、元のファイルにあった記録は残らない。元より大きくはしない。 */
async function draw(bitmap: ImageBitmap, isPhoto: boolean): Promise<Blob> {
  const scale = Math.min(1, MAX_SIDE_PX / Math.max(bitmap.width, bitmap.height));
  const side = (length: number) => Math.max(1, Math.round(length * scale));
  const canvas = new OffscreenCanvas(side(bitmap.width), side(bitmap.height));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Can't create a drawing surface");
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
