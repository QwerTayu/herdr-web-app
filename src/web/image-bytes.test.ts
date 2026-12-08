import { describe, expect, test } from "vitest";
import { FileError } from "../protocol/index.ts";
import { imageBlobOf, imageTypeOf } from "./image-bytes.ts";

const encode = (text: string) => {
  const raw = new TextEncoder().encode(text);
  const out = new Uint8Array(raw.length);
  out.set(raw);
  return out;
};
/** 先頭に `head` を置き、残りを埋めた 64 バイト。 */
const starting = (head: readonly number[] | string) => {
  const out = new Uint8Array(64).fill(7);
  out.set(typeof head === "string" ? [...head].map((letter) => letter.charCodeAt(0)) : head);
  return out;
};

describe("中身から画像の種類を決める", () => {
  test.each([
    ["PNG", starting([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png"],
    ["JPEG", starting([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
    ["GIF", starting("GIF89a"), "image/gif"],
    ["WebP", starting("RIFF\0\0\0\0WEBPVP8 "), "image/webp"],
    ["AVIF", starting("\0\0\0\x18ftypavif"), "image/avif"],
    ["HEIC", starting("\0\0\0\x18ftypheic"), "image/heic"],
    ["BMP", starting("BM"), "image/bmp"],
    ["ICO", starting([0, 0, 1, 0, 1, 0]), "image/x-icon"],
    ["TIFF（リトルエンディアン）", starting([0x49, 0x49, 0x2a, 0x00]), "image/tiff"],
    ["TIFF（ビッグエンディアン）", starting([0x4d, 0x4d, 0x00, 0x2a]), "image/tiff"],
    ["SVG", encode('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'), "image/svg+xml"],
    ["XML 宣言と DOCTYPE とコメントのある SVG", encode('<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "svg11.dtd">\n<!-- 図 -->\n<svg></svg>'), "image/svg+xml"],
  ])("%s は %s", (_, bytes, type) => {
    expect(imageTypeOf(bytes)).toBe(type);
  });

  test.each([
    ["HTML", encode("<!DOCTYPE html>\n<html><body>hi</body></html>\n")],
    ["<svg で始まらない XML", encode('<?xml version="1.0"?><note><to>me</to></note>')],
    ["ただの文字", encode("ただのメモ\n")],
    ["空のファイル", new Uint8Array(0)],
    ["途中で切れた GIF の印", starting("GIF8")],
    ["ftyp のない ISO BMFF もどき", starting([0, 0, 0, 0x18])],
    ["中身が svg という字だけの文字", encode("svg is a format")],
  ])("%s は、どの画像でもない", (_, bytes) => {
    expect(imageTypeOf(bytes)).toBeNull();
  });
});

describe("画像の blob", () => {
  test("画像なら、中身で決めた種類の blob にする", async () => {
    const blob = await imageBlobOf(starting([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect([blob.type, blob.size]).toEqual(["image/png", 64]);
  });

  test("画像でなければ、blob を作らず notImage で断る", async () => {
    await expect(imageBlobOf(encode("<html><script>window.pwned = 1</script></html>"))).rejects.toThrow(new FileError("notImage"));
  });

  test("DOM のないところでは、SVG を無害にできないので unsafeSvg で断る", async () => {
    // DOMPurify はブラウザでしか動かない。無害にできないものを、そのまま blob にはしない。
    // 無害にした中身は、本物の Chrome で確かめる（tools/dev-bridge の viewers.test.ts と markdown.test.ts）。
    await expect(imageBlobOf(encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).rejects.toThrow(new FileError("unsafeSvg"));
  });
});
