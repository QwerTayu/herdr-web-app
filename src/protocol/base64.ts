import { ProtocolError } from "./errors.ts";

// core は、ファイルの中身とプログラムの出力を base64 でやり取りする。`atob` は ES の標準にないので、自分で直す。

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DIGITS = new TextEncoder().encode(ALPHABET);
const PADDING = 0x3d;
/** 文字の番号から、その文字が表す 6 ビット。base64 の文字でなければ -1。 */
const VALUES = Int8Array.from({ length: 128 }, (_, code) => ALPHABET.indexOf(String.fromCharCode(code)));

export function encodeBase64(bytes: Uint8Array): string {
  const digits = new Uint8Array(Math.ceil(bytes.length / 3) * 4).fill(PADDING);
  for (let from = 0, to = 0; from < bytes.length; from += 3, to += 4) {
    const rest = bytes.length - from;
    const group = ((bytes[from] ?? 0) << 16) | ((bytes[from + 1] ?? 0) << 8) | (bytes[from + 2] ?? 0);
    for (let i = 0; i <= Math.min(rest, 3); i++) digits[to + i] = DIGITS[(group >> (18 - 6 * i)) & 63] ?? 0;
  }
  return new TextDecoder().decode(digits);
}

/**
 * 末尾の `=` はあってもなくてもよい。あれば、全体の長さは 4 の倍数。
 * ほかの文字が混ざっているか、最後の文字の使わないビットが 0 でなければ ProtocolError。
 */
export function decodeBase64(text: string): Uint8Array {
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const end = text.length - padding;
  if (end % 4 === 1 || (padding > 0 && text.length % 4 !== 0)) throw new ProtocolError("Can't read it as base64");
  const bytes = new Uint8Array(Math.floor((end * 3) / 4));
  let bits = 0;
  let held = 0;
  for (let i = 0, at = 0; i < end; i++) {
    const value = VALUES[text.charCodeAt(i)] ?? -1;
    if (value < 0) throw new ProtocolError("Can't read it as base64");
    held = ((held << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = held >> bits;
    }
  }
  if ((held & ((1 << bits) - 1)) !== 0) throw new ProtocolError("Can't read it as base64");
  return bytes;
}
