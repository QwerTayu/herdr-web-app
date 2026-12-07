import { encodeBase64 } from "./base64.ts";
import { readRecord, readString } from "./json.ts";
import { PieceSize } from "./pieces.ts";

/** 置けるファイルの大きさ。core は、これより大きいものを断る。 */
export const MAX_PUT_BYTES = 8 * 1024 * 1024;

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

/** 届いたと答えが来てから次のかたまりを送るので、打鍵はかたまりの間に入る。やめたら null。 */
export async function putInPieces(call: Call, options: PutOptions): Promise<string | null> {
  const { terminal, name, bytes, signal, onProgress, onStep } = options;
  const transfer = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  await call("terminal.put_begin", { terminal, name, bytes: bytes.length, transfer });
  onStep("begun");

  const size = new PieceSize();
  let offset = 0;
  while (offset < bytes.length && !signal.aborted) {
    const piece = bytes.subarray(offset, offset + size.bytes);
    const sentAt = Date.now();
    await call("terminal.put_chunk", { transfer, offset, data: encodeBase64(piece) });
    size.took(Date.now() - sentAt);
    offset += piece.length;
    onProgress(offset);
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
