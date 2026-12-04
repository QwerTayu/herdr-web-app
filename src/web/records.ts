// 画像から、絵に要らない記録（撮った場所・日時・使った機械やソフト・縮めた絵など）を、描き直さずに除く。
// 記録は、どの形式でも、絵のほかに足す部分に入る。そのうち残すものを決めて、ほかはすべて除く。
// 絵の終わりより後ろに付いているものも残さない。

type Bytes = Uint8Array<ArrayBuffer>;

/** 形を読めないものと、除き方を決めていない形式は null。 */
export function withoutRecords(type: string, image: Bytes): Blob | null {
  const kept = STRIP[type]?.(image);
  return kept ? new Blob(kept, { type: `image/${type}` }) : null;
}

/** 残す部分を、並び順に返す。 */
const STRIP: Readonly<Record<string, (image: Bytes) => Bytes[] | null>> = { png, jpeg, gif };

const text = (bytes: Bytes, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
const uint16 = (bytes: Bytes, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);

/** 絵と色と動きに要るもの。 */
const PNG_CHUNKS = /^(IHDR|PLTE|IDAT|IEND|tRNS|cHRM|gAMA|iCCP|sBIT|sRGB|cICP|pHYs|acTL|fcTL|fdAT)$/;

function png(image: Bytes): Bytes[] | null {
  const chunks = chunksOf(image);
  // Apple だけの形（CgBI）は、印を除くと開けなくなる。
  if (chunks[0]?.type !== "IHDR") return null;
  return [image.subarray(0, 8), ...chunks.filter(({ type }) => PNG_CHUNKS.test(type)).map(({ bytes }) => bytes)];
}

/** 回すか裏返して見る印のある PNG。印は記録の中にあるので、記録を除くと、見え方が変わる。 */
export function isTurnedPng(image: Bytes): boolean {
  const exif = chunksOf(image).find(({ type }) => type === "eXIf");
  return exif !== undefined && orientationIn(exif.bytes.subarray(8)) !== 1;
}

/** [長さ u32 BE][種類 4 文字][中身][CRC] の並び。 */
function chunksOf(png: Bytes): { readonly type: string; readonly bytes: Bytes }[] {
  const view = new DataView(png.buffer, png.byteOffset);
  const chunks = [];
  let type = "";
  for (let at = 8; type !== "IEND" && at + 12 <= png.length; ) {
    const end = at + 12 + view.getUint32(at);
    type = text(png, at + 4, at + 8);
    chunks.push({ type, bytes: png.subarray(at, end) });
    at = end;
  }
  return chunks;
}

const JPEG = { app0: 0xe0, app15: 0xef, comment: 0xfe, scan: 0xda, end: 0xd9 } as const;
/** APP0 から APP15 のうち、色を正しく出すのに要るもの。 */
const JPEG_APPS = /^(JFIF\0|ICC_PROFILE\0|Adobe)/;
const EXIF = "Exif\0\0";

/** [0xff][種類][長さ u16 BE][中身] の並び。圧縮した絵だけは長さがなく、次の印まで続く。 */
function jpeg(image: Bytes): Bytes[] | null {
  const kept = [image.subarray(0, 2)];
  /** 画像を見るソフトは、初めの Exif だけを読む。 */
  let orientation: number | null = null;
  let at = 2;
  for (;;) {
    if (image[at] !== 0xff) return null;
    const type = image[at + 1] ?? 0;
    if (type === 0xff) {
      at++;
      continue;
    }
    if (type === JPEG.end) {
      kept.push(image.subarray(at, at + 2));
      break;
    }
    const start = at + 4;
    let end = at + 2 + uint16(image, at + 2);
    if (type < 0xc0 || end < start || end > image.length) return null;
    const isApp = type >= JPEG.app0 && type <= JPEG.app15;
    if (type === JPEG.scan) end = endOfScan(image, end);
    if (isApp && text(image, start, start + EXIF.length) === EXIF) {
      orientation ??= orientationIn(image.subarray(start + EXIF.length, end));
    }
    if (isApp ? JPEG_APPS.test(text(image, start, start + 12)) : type !== JPEG.comment) kept.push(image.subarray(at, end));
    at = end;
    // 途中で切れているが、そこまでの絵は見える。
    if (type === JPEG.scan && at === image.length) break;
  }
  // 向きは、記録の中にだけある。なければ、横になって見える。
  if (orientation !== null && orientation !== 1) kept.splice(1, 0, exifWith(orientation));
  return kept;
}

function endOfScan(image: Bytes, from: number): number {
  for (let at = from; at + 1 < image.length; at++) {
    if (image[at] !== 0xff) continue;
    const next = image[at + 1] ?? 0;
    // 0xff 0x00 は絵の中の 0xff。0xd0 から 0xd7 は、絵の中の区切り。
    if (next !== 0 && next !== 0xff && (next < 0xd0 || next > 0xd7)) return at;
  }
  return image.length;
}

/** 向き（1 から 8）だけを書いた、JPEG の Exif。 */
function exifWith(orientation: number): Bytes {
  const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];
  const content = [...new TextEncoder().encode(EXIF), ...tiff];
  return Uint8Array.of(0xff, 0xe1, 0, content.length + 2, ...content);
}

/** Exif の中身（TIFF の形）に書いてある、写真の向き。1 は、そのまま見るもの。 */
function orientationIn(tiff: Bytes): number {
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  try {
    const little = view.getUint16(0) === 0x4949;
    const directory = view.getUint32(4, little);
    const count = view.getUint16(directory, little);
    for (let i = 0; i < count; i++) {
      const entry = directory + 2 + i * 12;
      const value = view.getUint16(entry + 8, little);
      if (view.getUint16(entry, little) === 0x0112) return value >= 1 && value <= 8 ? value : 1;
    }
  } catch {
    // 途中で終わっている。
  }
  return 1;
}

const GIF = { extension: 0x21, image: 0x2c, end: 0x3b, text: 0x01, control: 0xf9, application: 0xff } as const;
/** 動きを繰り返す回数。 */
const GIF_APPS = /^(NETSCAPE2\.0|ANIMEXTS1\.0)$/;

/** 見出しのあとに、絵と、絵に付けるものが並ぶ。どちらも、[長さ u8][中身] を長さ 0 まで続ける。 */
function gif(image: Bytes): Bytes[] | null {
  const colors = (flags = 0) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const endOfBlocks = (from: number) => {
    let at = from;
    while (image[at]) at += (image[at] ?? 0) + 1;
    return at + 1;
  };
  let at = 13 + colors(image[10]);
  const kept = [image.subarray(0, at)];
  // 途中で切れていても、そこまでの絵は見える。
  while (at < image.length) {
    const [type, label] = image.subarray(at, at + 2);
    if (type === GIF.end) return [...kept, image.subarray(at, at + 1)];
    if (type !== GIF.extension && type !== GIF.image) return null;
    const isPicture = type === GIF.image || label === GIF.text || label === GIF.control;
    const isLoop = label === GIF.application && GIF_APPS.test(text(image, at + 3, at + 14));
    const end = endOfBlocks(type === GIF.image ? at + 11 + colors(image[at + 9]) : at + 2);
    if (isPicture || isLoop) kept.push(image.subarray(at, end));
    at = end;
  }
  return kept;
}
