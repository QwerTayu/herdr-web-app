// 確かめに使うファイルを作る。人の写真は使わない。
import { crc32, deflateSync } from "node:zlib";

type Pixel = readonly [red: number, green: number, blue: number, alpha?: number];

const chunk = (type: string, data: Uint8Array): Buffer => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const bytes = Buffer.alloc(body.length + 8);
  bytes.writeUInt32BE(data.length, 0);
  body.copy(bytes, 4);
  bytes.writeUInt32BE(crc32(body), body.length + 4);
  return bytes;
};

type PngOptions = {
  /** 圧縮しないと、大きさのわりに重いファイルになる。 */
  readonly compressed?: boolean;
  /** 絵のほかに入れる、撮った場所などの記録。 */
  readonly records?: Readonly<Record<string, string>>;
};

export function makePng(width: number, height: number, pixel: (x: number, y: number) => Pixel, options: PngOptions = {}): Buffer {
  const { compressed = true, records = {} } = options;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0, at = 0; y < height; y++) {
    at++;
    for (let x = 0; x < width; x++, at += 4) {
      const [red, green, blue, alpha = 255] = pixel(x, y);
      rows.set([red, green, blue, alpha], at);
    }
  }
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    ...Object.entries(records).map(([type, text]) => chunk(type, Buffer.from(text, "latin1"))),
    chunk("IDAT", deflateSync(rows, { level: compressed ? 9 : 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 圧縮の効かない絵。 */
export function noise(x: number, y: number): Pixel {
  const value = Math.imul(x * 73_856_093 + y * 19_349_663 + 1, 2_654_435_761) >>> 0;
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
}

/** カメラの写真のように、向き（1 から 8）と、撮った場所の代わりの文字 `place` を、JPEG に入れる。 */
export function withExif(jpeg: Buffer, orientation: number, place: string): Buffer {
  const text = Buffer.from(`${place}\0`, "latin1");
  const tiff = Buffer.alloc(8 + 2 + 12 * 2 + 4);
  tiff.write("II*\0", 0, "latin1");
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, 8);
  // ImageDescription。文字は、並びの後ろに置く。
  tiff.writeUInt16LE(0x010e, 10);
  tiff.writeUInt16LE(2, 12);
  tiff.writeUInt32LE(text.length, 14);
  tiff.writeUInt32LE(tiff.length, 18);
  // Orientation
  tiff.writeUInt16LE(0x0112, 22);
  tiff.writeUInt16LE(3, 24);
  tiff.writeUInt32LE(1, 26);
  tiff.writeUInt16LE(orientation, 30);
  const exif = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff, text]);
  const marker = Buffer.from([0xff, 0xe1, 0, 0]);
  marker.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), marker, exif, jpeg.subarray(2)]);
}

export const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n\x00\xff\xfe", "latin1");

/** HEIC を名乗るだけの、開けないファイル。 */
export const UNREADABLE_HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic\0\0\0\0mif1heic", "latin1"), Buffer.alloc(5000, 7)]);
