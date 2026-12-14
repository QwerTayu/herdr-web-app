// 確かめに使うファイルを作る。人の写真は使わない。
import { createHash } from "node:crypto";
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

/** 色と図形だけの、ふつうの SVG。90x60。 */
export const PLAIN_SVG = Buffer.from(
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60" viewBox="0 0 90 60">',
    '  <rect width="90" height="60" fill="#0b7a5a"/>',
    '  <circle cx="45" cy="30" r="20" fill="#ffffff"/>',
    "</svg>",
    "",
  ].join("\n"),
  "utf8",
);

/**
 * 無害化しないと危ない SVG。120x80 で、青い丸も描く。`<img>` の中ではスクリプトは動かないが、
 * 画面と同じ origin の blob を人が新しいタブで開くと、文書として動く。
 * `IN_SVG_SCRIPT`・`IN_SVG_ONLOAD`・`IN_FOREIGN_OBJECT` のどれかが残っていないかで確かめる。
 */
export const EVIL_SVG = Buffer.from(
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="120" height="80"',
    '     viewBox="0 0 120 80" onload="window.__pwned = \'IN_SVG_ONLOAD\'">',
    '  <script type="text/javascript">window.__pwned = "IN_SVG_SCRIPT";</script>',
    '  <style>@import url("https://evil.example.com/outside.css"); .dot { fill: #2d7ff9 }</style>',
    '  <rect width="120" height="80" fill="#ffffff"/>',
    '  <circle class="dot" cx="60" cy="40" r="30" fill="#2d7ff9"/>',
    '  <a href="https://evil.example.com/outside"><text x="4" y="12" fill="#000000">out</text></a>',
    '  <image xlink:href="https://evil.example.com/outside.png" x="0" y="0" width="10" height="10"/>',
    '  <rect width="10" height="10" fill="url(https://evil.example.com/paint.svg#p)"/>',
    '  <foreignObject width="120" height="80"><div xmlns="http://www.w3.org/1999/xhtml">IN_FOREIGN_OBJECT</div></foreignObject>',
    "</svg>",
    "",
  ].join("\n"),
  "utf8",
);

/** 画像でない中身。画像の名前を付けて置く。 */
export const HTML_NOT_IMAGE = Buffer.from(
  '<!DOCTYPE html>\n<html><body><script>window.__pwned = "IN_HTML_FILE";</script>hi</body></html>\n',
  "utf8",
);

/** PDF の 1 ページ。 */
export type PdfPage = {
  /** 大きさ（pt）。既定は A4 の縦。 */
  readonly width?: number;
  readonly height?: number;
  /** 上から並べる行。ASCII だけの行は Helvetica、ほかは日本語の字形の集まり（Adobe-Japan1）で書く。 */
  readonly lines: readonly string[];
  /** 上に塗る帯の色（0 から 1 の RGB）。ページの見分けに使う。 */
  readonly band?: readonly [number, number, number];
  /** 行の下に、200pt 四方で置く JPEG 2000 の絵。 */
  readonly jpx?: Buffer;
  /** 見せるときに時計回りに回す角度（ページの /Rotate）。 */
  readonly rotate?: 90 | 180 | 270;
};

/**
 * フォントを入れない PDF を作る。日本語の行は、ブラウザが持つフォントで描かれ、文字コードから字形を引くのに
 * pdf.js の CMap（UniJIS-UCS2-H）が要る。`password` を渡すと、その利用者パスワードを付けて暗号化する（40 bit の RC4）。
 */
export function makePdf(pages: readonly PdfPage[], password?: string): Buffer {
  const objects: (string | Buffer)[] = [];
  /** 足したものの番号。 */
  const add = (body: string | Buffer) => objects.push(body);
  add("<< /Type /Catalog /Pages 2 0 R >>");
  const list = add(""); // ページの一覧は、ページを作ってから書く。
  const latin = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const descriptor = add(
    "<< /Type /FontDescriptor /FontName /KozMinPr6N-Regular /Flags 6 /FontBBox [-437 -340 1147 1317] /ItalicAngle 0 /Ascent 1317 /Descent -349 /CapHeight 742 /StemV 80 >>",
  );
  const cid = add(
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPr6N-Regular /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor ${descriptor} 0 R /DW 1000 >>`,
  );
  const japanese = add(`<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPr6N-Regular /Encoding /UniJIS-UCS2-H /DescendantFonts [${cid} 0 R] >>`);
  const id = createHash("md5").update(JSON.stringify(pages)).digest();
  const lock = password === undefined ? null : standardSecurity(password, id);

  /** 中身を、暗号化するなら暗号化して、stream にする。 */
  const stream = (dictionary: string, plain: Buffer) => {
    const data = lock ? lock.encrypt(objects.length + 1, plain) : plain;
    return add(Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]));
  };

  const kids = pages.map(({ width = 595, height = 842, lines, band, jpx, rotate }) => {
    const text = lines.map((line, index) => {
      const ascii = /^[\x20-\x7e]*$/.test(line);
      const codes = [...line].map((char) => (char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")).join("");
      const shown = ascii ? `(${line.replace(/[\\()]/g, "\\$&")})` : `<${codes}>`;
      return `BT /${ascii ? "F1" : "F2"} 24 Tf 50 ${height - 120 - index * 36} Td ${shown} Tj ET`;
    });
    const paint = band ? [`${band.join(" ")} rg 50 ${height - 80} ${width - 100} 30 re f`, "0 g"] : [];
    // 絵の大きさは、JP2 の ihdr の箱に、高さ・幅の順で書いてある。
    const header = jpx ? jpx.indexOf("ihdr") + 4 : 0;
    const size = jpx ? `/Width ${jpx.readUInt32BE(header + 4)} /Height ${jpx.readUInt32BE(header)}` : "";
    const picture = jpx && stream(`/Type /XObject /Subtype /Image ${size} /Filter /JPXDecode`, jpx);
    const place = picture ? [`q 200 0 0 200 50 ${height - 120 - lines.length * 36 - 220} cm /Im1 Do Q`] : [];
    const contents = stream("", Buffer.from([...paint, ...text, ...place].join("\n"), "latin1"));
    const fonts = `/Font << /F1 ${latin} 0 R /F2 ${japanese} 0 R >>`;
    const images = picture ? ` /XObject << /Im1 ${picture} 0 R >>` : "";
    const turned = rotate ? ` /Rotate ${rotate}` : "";
    return add(`<< /Type /Page /Parent ${list} 0 R /MediaBox [0 0 ${width} ${height}]${turned} /Resources << ${fonts}${images} >> /Contents ${contents} 0 R >>`);
  });
  objects[list - 1] = `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  const encrypt = lock && add(lock.dictionary);

  const head = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1");
  const parts = [head];
  let length = head.length;
  const offsets = objects.map((body, index) => {
    const at = length;
    const bytes = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`, "latin1"), Buffer.from(body), Buffer.from("\nendobj\n", "latin1")]);
    parts.push(bytes);
    length += bytes.length;
    return at;
  });
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}`;
  const hexId = id.toString("hex");
  const locked = encrypt ? ` /Encrypt ${encrypt} 0 R` : "";
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /ID [<${hexId}> <${hexId}>]${locked} >>\nstartxref\n${length}\n%%EOF\n`;
  return Buffer.concat([...parts, Buffer.from(xref + trailer, "latin1")]);
}

/** PDF の Standard security handler の R2（40 bit の RC4）。持ち主のパスワードは、利用者のものと同じにする。 */
function standardSecurity(password: string, id: Buffer) {
  const PADDING = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");
  const padded = Buffer.concat([Buffer.from(password, "latin1"), PADDING]).subarray(0, 32);
  const md5 = (...parts: Buffer[]) => createHash("md5").update(Buffer.concat(parts)).digest();
  const owner = rc4(md5(padded).subarray(0, 5), padded);
  const permissions = Buffer.alloc(4);
  permissions.writeInt32LE(-4);
  const key = md5(padded, owner, permissions, id).subarray(0, 5);
  const user = rc4(key, PADDING);
  return {
    dictionary: `<< /Filter /Standard /V 1 /R 2 /O <${owner.toString("hex")}> /U <${user.toString("hex")}> /P -4 >>`,
    /** オブジェクト `objectId`（世代 0）の中身を暗号化する。 */
    encrypt(objectId: number, data: Buffer): Buffer {
      const number = Buffer.from([objectId & 0xff, (objectId >> 8) & 0xff, (objectId >> 16) & 0xff, 0, 0]);
      return rc4(md5(key, number).subarray(0, 10), data);
    },
  };
}

function rc4(key: Buffer, data: Buffer): Buffer {
  const state = Array.from({ length: 256 }, (_, index) => index);
  const at = (index: number) => state[index & 0xff] ?? 0;
  const swap = (i: number, j: number) => ([state[i], state[j]] = [at(j), at(i)]);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + at(i) + (key[i % key.length] ?? 0)) & 0xff;
    swap(i, j);
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 0xff;
    j = (j + at(i)) & 0xff;
    swap(i, j);
    out[n] = (data[n] ?? 0) ^ at(at(i) + at(j));
  }
  return out;
}
