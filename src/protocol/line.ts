import { ProtocolError } from "./errors.ts";

const NEWLINE = 0x0a;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

/** 割れて届くバイト列から、改行までの 1 行を集める。hello の返事と、イベントの channel に使う。 */
export class LineBuffer {
  #parts: Uint8Array[] = [];
  #length = 0;

  /** 1 行そろったら、その行と、改行のあとの残りを返す。 */
  push(bytes: Uint8Array): { line: Uint8Array; rest: Uint8Array } | null {
    const end = bytes.indexOf(NEWLINE);
    const part = end < 0 ? bytes : bytes.subarray(0, end);
    this.#parts.push(part);
    this.#length += part.length;
    if (this.#length > MAX_LINE_BYTES) throw new ProtocolError("Over 16 MiB with no newline");
    if (end < 0) return null;

    const line = new Uint8Array(this.#length);
    let at = 0;
    for (const collected of this.#parts) {
      line.set(collected, at);
      at += collected.length;
    }
    this.#parts = [];
    this.#length = 0;
    return { line, rest: bytes.subarray(end + 1) };
  }
}
