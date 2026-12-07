import { ProtocolError } from "./errors.ts";
import { readRecord, readString } from "./json.ts";

/** 置けるファイルの大きさ。core は、これより大きいものを断る。 */
export const MAX_PUT_BYTES = 8 * 1024 * 1024;

const PIECE_MIN_BYTES = 4 * 1024;
const PIECE_MAX_BYTES = 1024 * 1024;
/** かたまり 1 つを、だいたいこの時間で送り終える。打鍵が後ろで待つのも、これくらいになる。 */
const PIECE_MS = 350;

export type PutOptions = {
  /** `t7`。ほかのマシンの端末は `machine/t7`。 */
  readonly terminal: string;
  /** core は、英数字と `.`・`-`・`_` のほかの文字を `_` に変え、同じ名前があれば `-2` などを足す。 */
  readonly name: string;
  readonly bytes: Uint8Array;
  /** `aborted` になったら、続きを送らない。 */
  readonly signal: { readonly aborted: boolean };
  /** core に届いたバイト数。 */
  readonly onProgress: (received: number) => void;
  /**
   * 途中で切れたときに、送り直してよいかがわかるように、進むたびに呼ぶ。
   * `begun` より前なら、core は何も受け取っていない。`landing` のあとは、答えがなくても、置かれているかもしれない。
   */
  readonly onStep: (step: "begun" | "landing") => void;
};

type Call = (method: string, params: object) => Promise<unknown>;

/** 1 度に送る。送り終わるまで、後ろに並んだ打鍵は届かず、途中でやめることもできない。 */
export async function putWhole(call: Call, { terminal, name, bytes, onStep }: PutOptions): Promise<string> {
  onStep("landing");
  return readPath(await call("terminal.put", { terminal, name, data: encodeBase64(bytes) }));
}

/**
 * 届いたと答えが来てから次のかたまりを送るので、打鍵はかたまりの間に入る。やめたら null。
 * 大きさの決め方は、herdr-core が core どうしで送るときと同じ。
 */
export async function putInPieces(call: Call, options: PutOptions): Promise<string | null> {
  const { terminal, name, bytes, signal, onProgress, onStep } = options;
  const transfer = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  await call("terminal.put_begin", { terminal, name, bytes: bytes.length, transfer });
  onStep("begun");

  let size = PIECE_MIN_BYTES;
  /** いちばん早く来た答え。往復にかかる時間とみなす。 */
  let roundTrip = Number.POSITIVE_INFINITY;
  let offset = 0;
  while (offset < bytes.length && !signal.aborted) {
    const piece = bytes.subarray(offset, offset + size);
    const sentAt = Date.now();
    await call("terminal.put_chunk", { transfer, offset, data: encodeBase64(piece) });
    const took = Date.now() - sentAt;
    roundTrip = Math.min(roundTrip, took);
    offset += piece.length;
    onProgress(offset);
    const fits = (size * PIECE_MS) / Math.max(1, took - roundTrip);
    size = Math.floor(Math.max(PIECE_MIN_BYTES, Math.min(fits, size * 2, PIECE_MAX_BYTES)));
  }
  if (signal.aborted) {
    await call("terminal.put_abort", { transfer });
    return null;
  }
  onStep("landing");
  return readPath(await call("terminal.put_finish", { transfer }));
}

function readPath(result: unknown): string {
  return readString(readRecord(result, "terminal.put").path, "terminal.put.path");
}

const DIGITS = new TextEncoder().encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const PADDING = 0x3d;

/** `machine.exec` の出力など。base64 の文字のほかや、長さと埋めが合わないものは、ProtocolError。 */
export function decodeBase64(text: string): Uint8Array {
  // base64 は 4 文字ずつで、末尾の埋めは 2 つまで。合わないものは、途中で切れているか壊れている。
  const padding = (/=*$/.exec(text)?.[0] ?? "").length;
  if (text.length % 4 !== 0 || padding > 2) throw new ProtocolError("base64 の長さが合わない");
  const digits = new TextEncoder().encode(text.slice(0, text.length - padding));
  const bytes = new Uint8Array(Math.floor((digits.length * 3) / 4));
  let value = 0;
  let bits = 0;
  let at = 0;
  for (const digit of digits) {
    const index = DIGITS.indexOf(digit);
    if (index < 0) throw new ProtocolError("base64 として読めない");
    value = ((value << 6) | index) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = (value >> bits) & 0xff;
    }
  }
  return bytes.subarray(0, at);
}

export function encodeBase64(bytes: Uint8Array): string {
  const digits = new Uint8Array(Math.ceil(bytes.length / 3) * 4).fill(PADDING);
  for (let from = 0, to = 0; from < bytes.length; from += 3, to += 4) {
    const rest = bytes.length - from;
    const group = ((bytes[from] ?? 0) << 16) | ((bytes[from + 1] ?? 0) << 8) | (bytes[from + 2] ?? 0);
    for (let i = 0; i <= Math.min(rest, 3); i++) digits[to + i] = DIGITS[(group >> (18 - 6 * i)) & 63] ?? 0;
  }
  return new TextDecoder().decode(digits);
}
