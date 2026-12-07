import { expect, test } from "vitest";
import { decodeBase64, encodeBase64 } from "./base64.ts";
import { ProtocolError } from "./errors.ts";

/** 中身がどこかでずれたり入れ替わったりすると、わかる並び。 */
const pattern = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8) * 7) & 0xff);

test("base64 は、どの長さでも Node と同じになる", () => {
  for (let length = 0; length < 70; length++) {
    expect(encodeBase64(pattern(length))).toBe(Buffer.from(pattern(length)).toString("base64"));
  }
});

test("base64 から、どの長さでも元のバイト列に戻る。末尾の = がなくても読める", () => {
  for (let length = 0; length < 70; length++) {
    const text = Buffer.from(pattern(length)).toString("base64");
    expect(decodeBase64(text)).toEqual(pattern(length));
    expect(decodeBase64(text.replace(/=+$/, ""))).toEqual(pattern(length));
  }
  const large = pattern(300_001);
  expect(decodeBase64(Buffer.from(large).toString("base64"))).toEqual(large);
});

test.each(["A", "AB!D", "AB D", "ABCDE", "QUJD\n", "あいうえ"])("base64 でない %j は、読めないと伝える", (text) => {
  expect(() => decodeBase64(text)).toThrow(ProtocolError);
});

test.each(["=", "==", "AA=", "AAA==", "AAAA=", "AAAA==", "AB==", "AAB="])("= の数が長さに合わないか、余りのビットが 0 でない %j は、読めないと伝える", (text) => {
  expect(() => decodeBase64(text)).toThrow(ProtocolError);
});
