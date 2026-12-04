import { describe, expect, test } from "vitest";
import { withoutRecords } from "./records.ts";

/** 文字は 1 バイトずつにする。 */
const bytes = (...parts: (string | number[] | Uint8Array)[]): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(parts.flatMap((part) => (typeof part === "string" ? Array.from(part, (char) => char.charCodeAt(0)) : [...part])));

async function strip(type: string, image: Uint8Array<ArrayBuffer>): Promise<string | null> {
  const stripped = withoutRecords(type, image);
  return stripped && text(new Uint8Array(await stripped.arrayBuffer()));
}

const text = (image: Uint8Array) => Array.from(image, (byte) => String.fromCharCode(byte)).join("");
const join = (...parts: Uint8Array[]) => parts.map(text).join("");

/** 除いたはずの部分が残っていれば、途中で切れたファイルでもわかる。 */
async function expectNoRecordsIn(type: string, image: Uint8Array<ArrayBuffer>): Promise<void> {
  for (let length = 0; length <= image.length; length++) {
    expect((await strip(type, image.slice(0, length))) ?? "").not.toContain("SECRET");
  }
}

describe("JPEG", () => {
  const segment = (type: number, ...content: (string | number[])[]) => {
    const body = bytes(...content);
    return bytes([0xff, type, (body.length + 2) >> 8, (body.length + 2) & 0xff], body);
  };
  const tiff = (orientation: number, order: "II" | "MM" = "II") => {
    const short = (value: number) => (order === "II" ? [value, 0] : [0, value]);
    const long = (value: number) => (order === "II" ? [value, 0, 0, 0] : [0, 0, 0, value]);
    const tag = order === "II" ? [0x12, 0x01] : [0x01, 0x12];
    return [...bytes(order), ...short(42), ...long(8), ...short(1), ...tag, ...short(3), ...long(1), ...short(orientation), 0, 0, ...long(0)];
  };

  const start = bytes([0xff, 0xd8]);
  const end = bytes([0xff, 0xd9]);
  const jfif = segment(0xe0, "JFIF\0", [1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const color = segment(0xe2, "ICC_PROFILE\0", [1, 1], "profile");
  const adobe = segment(0xee, "Adobe", [0, 100, 0, 0, 0, 0, 1]);
  const tables = [segment(0xdb, [0, 1, 2]), segment(0xc2, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]), segment(0xc4, [0, 1, 2])];
  // 絵の中には、0xff 0x00 と、区切りの 0xff 0xd0 がある。描き込みを重ねる形では、絵が何度も出てくる。
  const scans = [
    bytes(segment(0xda, [1, 1, 0, 0, 0, 0]), [1, 0xff, 0, 2, 0xff, 0xd0, 3]),
    segment(0xc4, [1, 1, 2]),
    bytes(segment(0xda, [1, 1, 0, 1, 63, 0]), [4, 0xff, 0, 5]),
  ];
  const records = [
    segment(0xe1, "http://ns.adobe.com/xap/1.0/\0", "SECRET"),
    segment(0xe0, "JFXX\0", "SECRET"),
    segment(0xe2, "MPF\0", "SECRET"),
    segment(0xeb, "JP", "SECRET"),
    segment(0xed, "Photoshop 3.0\0", "SECRET"),
    segment(0xfe, "SECRET"),
  ];
  const photo = (...exif: Uint8Array[]) =>
    bytes(start, ...exif, jfif, ...records, color, adobe, ...tables, ...scans, end, start, ...records, end);

  test("絵と色に要るものだけを、そのまま残す。後ろに付いた別の絵も残さない", async () => {
    const image = photo(segment(0xe1, "Exif\0\0", tiff(1), "SECRET"));
    expect(await strip("jpeg", image)).toBe(join(start, jfif, color, adobe, ...tables, ...scans, end));
    await expectNoRecordsIn("jpeg", image);
  });

  test.each(["II", "MM"] as const)("向きは残す（%s）", async (order) => {
    const image = photo(segment(0xe1, "Exif\0\0", tiff(6, order), "SECRET"));
    const turned = segment(0xe1, "Exif\0\0", tiff(6, "MM"));
    expect(await strip("jpeg", image)).toBe(join(start, turned, jfif, color, adobe, ...tables, ...scans, end));
    await expectNoRecordsIn("jpeg", image);
  });

  test("Exif がいくつもあれば、初めの向きを残す", async () => {
    const image = photo(segment(0xe1, "Exif\0\0", tiff(6)), segment(0xe1, "Exif\0\0", tiff(1), "SECRET"));
    const turned = segment(0xe1, "Exif\0\0", tiff(6, "MM"));
    expect(await strip("jpeg", image)).toBe(join(start, turned, jfif, color, adobe, ...tables, ...scans, end));
  });

  test.each([
    ["途中で終わる", tiff(6).slice(0, 12)],
    ["ありえない", tiff(9)],
  ])("%s向きは、ないものとみなす", async (_, broken) => {
    const image = photo(segment(0xe1, "Exif\0\0", broken));
    expect(await strip("jpeg", image)).toBe(join(start, jfif, color, adobe, ...tables, ...scans, end));
  });

  test("絵の途中で切れていれば、そこまで残す。絵の前で切れているか、形が違えば、除けたことにしない", async () => {
    const image = photo();
    const cut = image.length - bytes(end, start, ...records, end).length - 1;
    expect(await strip("jpeg", image.slice(0, cut))).toBe(join(start, jfif, color, adobe, ...tables, ...scans).slice(0, -1));
    expect(await strip("jpeg", bytes(start, jfif))).toBeNull();
    expect(await strip("jpeg", bytes(start, "SECRET"))).toBeNull();
  });
});

describe("GIF", () => {
  const blocks = (...contents: (string | number[])[]) => bytes(...contents.flatMap((content) => [[content.length], content]), [0]);
  const header = bytes("GIF89a", [1, 0, 1, 0, 0x80, 0, 0, 255, 0, 0, 0, 0, 0]);
  const loop = bytes([0x21, 0xff], blocks("NETSCAPE2.0", [1, 0, 0]));
  const comment = bytes([0x21, 0xfe], blocks("SECRET", "SECRET"));
  // XMP は長さを付けずに置き、終わりに 255 から 0 を並べて、長さとして読んでも終わりに着くようにしてある。
  const tail = [1, ...Array.from({ length: 256 }, (_, i) => 255 - i), 0];
  const xmp = bytes([0x21, 0xff, 11], "XMP DataXMP", "<x:xmpmeta>SECRET</x:xmpmeta>".repeat(20), tail);
  const frame = bytes([0x21, 0xf9], blocks([4, 10, 0, 0]), [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80, 9, 9, 9, 8, 8, 8, 2], blocks([0x44, 1]));
  const end = bytes([0x3b]);

  test("動きと繰り返しを残し、コメントと XMP を除く。終わりの後ろも残さない", async () => {
    const image = bytes(header, comment, loop, xmp, frame, comment, frame, end, "SECRET");
    expect(await strip("gif", image)).toBe(join(header, loop, frame, frame, end));
    await expectNoRecordsIn("gif", image);
  });

  test("形が違えば、除けたことにしない", async () => {
    expect(await strip("gif", bytes(header, "SECRET"))).toBeNull();
  });
});

test("Apple だけの形の PNG と、除き方を決めていない形式は、除けたことにしない", async () => {
  const chunk = (type: string) => bytes([0, 0, 0, 0], type, [0, 0, 0, 0]);
  expect(await strip("png", bytes("\x89PNG\r\n\x1a\n", chunk("CgBI"), chunk("IHDR"), chunk("IEND")))).toBeNull();
  expect(await strip("heic", bytes([0, 0, 0, 24], "ftypheic"))).toBeNull();
  expect(await strip("webp", bytes("RIFF", [0, 0, 0, 0], "WEBP"))).toBeNull();
});
