import { ProtocolError } from "./errors.ts";
import { encodeJson, orNull, parseJson, readInteger, readRecord, readString } from "./json.ts";

// [channel u32 LE][kind u8][len u32 LE][payload]
const HEADER_BYTES = 9;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** channel 0 の data は JSON-RPC のメッセージ 1 つ。ほかの channel の data は端末のバイト列など。 */
export type Frame = { readonly channel: number } & (
  | { readonly kind: "data"; readonly data: Uint8Array }
  | { readonly kind: "credit"; readonly bytes: number }
  | { readonly kind: "close"; readonly reason: CloseReason | null }
  | { readonly kind: "resize"; readonly cols: number; readonly rows: number }
  | { readonly kind: "focus"; readonly focused: boolean }
  | { readonly kind: "facts"; readonly display: Display }
  | { readonly kind: "automaticInput"; readonly data: Uint8Array }
);

const WIRE_KIND = {
  data: 0,
  credit: 1,
  close: 2,
  resize: 3,
  focus: 4,
  facts: 5,
  automaticInput: 6,
} as const satisfies Record<Frame["kind"], number>;

/** プログラムが終わった理由。`reason` は exited・killed・server_stop など（端末の記録の `reason` と同じ）。 */
export type CloseReason = {
  readonly reason: string;
  readonly exitCode: number | null;
  readonly signal: number | null;
};

/** 見ている側の色（`#rrggbb`）と、1 文字の大きさ（ピクセルの幅と高さ）。null は知らないもの。 */
export type Display = {
  readonly fg: string | null;
  readonly bg: string | null;
  readonly cursor: string | null;
  readonly cell: readonly [width: number, height: number] | null;
};

export function encodeFrame(frame: Frame): Uint8Array<ArrayBuffer> {
  const payload = encodePayload(frame);
  if (payload.length > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`A frame payload is at most 16 MiB (${payload.length} bytes)`);
  }
  const bytes = new Uint8Array(HEADER_BYTES + payload.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, frame.channel, true);
  view.setUint8(4, WIRE_KIND[frame.kind]);
  view.setUint32(5, payload.length, true);
  bytes.set(payload, HEADER_BYTES);
  return bytes;
}

function encodePayload(frame: Frame): Uint8Array {
  switch (frame.kind) {
    case "data":
    case "automaticInput":
      return frame.data;
    case "credit": {
      const payload = new Uint8Array(4);
      new DataView(payload.buffer).setUint32(0, frame.bytes, true);
      return payload;
    }
    case "close": {
      if (frame.reason === null) return new Uint8Array();
      const { reason, exitCode, signal } = frame.reason;
      return encodeJson({ reason, exit_code: exitCode, signal });
    }
    case "resize": {
      const payload = new Uint8Array(4);
      const view = new DataView(payload.buffer);
      view.setUint16(0, frame.cols, true);
      view.setUint16(2, frame.rows, true);
      return payload;
    }
    case "focus":
      return Uint8Array.of(frame.focused ? 1 : 0);
    case "facts":
      return encodeJson(frame.display);
  }
}

/**
 * 届いたバイト列を順に渡すと、そろったフレームを返す。どこで割れていてもよい。
 * 仕様に合わなければ ProtocolError を出し、そのあとは何を渡しても同じエラーになる。
 */
export class FrameDecoder {
  readonly #header = new Uint8Array(HEADER_BYTES);
  /** ヘッダーを読み終えたら、payload の大きさで 1 度だけ確保する。null はヘッダーを読んでいる間。 */
  #payload: Uint8Array | null = null;
  #filled = 0;

  push(bytes: Uint8Array): Frame[] {
    const frames: Frame[] = [];
    let rest = bytes;
    for (;;) {
      const target = this.#payload ?? this.#header;
      const part = rest.subarray(0, target.length - this.#filled);
      target.set(part, this.#filled);
      this.#filled += part.length;
      rest = rest.subarray(part.length);
      if (this.#filled < target.length) return frames;

      if (this.#payload === null) {
        this.#payload = new Uint8Array(payloadLength(this.#header));
      } else {
        const frame = decodeFrame(this.#header, this.#payload);
        if (frame) frames.push(frame);
        this.#payload = null;
      }
      this.#filled = 0;
    }
  }
}

function payloadLength(header: Uint8Array): number {
  const length = viewOf(header).getUint32(5, true);
  if (length > MAX_PAYLOAD_BYTES) throw new ProtocolError(`A frame payload is over 16 MiB (${length} bytes)`);
  return length;
}

/** 知らない kind は null。herdr-core の API は増えることがある。 */
function decodeFrame(header: Uint8Array, payload: Uint8Array): Frame | null {
  const channel = viewOf(header).getUint32(0, true);
  switch (viewOf(header).getUint8(4)) {
    case WIRE_KIND.data:
      return { channel, kind: "data", data: payload };
    case WIRE_KIND.credit:
      return { channel, kind: "credit", bytes: fixedView(payload, 4, "CREDIT").getUint32(0, true) };
    case WIRE_KIND.close:
      return { channel, kind: "close", reason: payload.length === 0 ? null : readCloseReason(parseJson(payload)) };
    case WIRE_KIND.resize: {
      const view = fixedView(payload, 4, "RESIZE");
      return { channel, kind: "resize", cols: view.getUint16(0, true), rows: view.getUint16(2, true) };
    }
    case WIRE_KIND.focus:
      return { channel, kind: "focus", focused: fixedView(payload, 1, "FOCUS").getUint8(0) === 1 };
    case WIRE_KIND.facts:
      return { channel, kind: "facts", display: readDisplay(parseJson(payload)) };
    case WIRE_KIND.automaticInput:
      return { channel, kind: "automaticInput", data: payload };
    default:
      return null;
  }
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function fixedView(payload: Uint8Array, length: number, name: string): DataView {
  if (payload.length !== length) throw new ProtocolError(`${name} payload is ${payload.length} bytes`);
  return viewOf(payload);
}

function readCloseReason(value: unknown): CloseReason {
  const close = readRecord(value, "CLOSE");
  return {
    reason: readString(close.reason, "CLOSE.reason"),
    exitCode: orNull(readInteger)(close.exit_code, "CLOSE.exit_code"),
    signal: orNull(readInteger)(close.signal, "CLOSE.signal"),
  };
}

function readDisplay(value: unknown): Display {
  const facts = readRecord(value, "FACTS");
  return {
    fg: orNull(readString)(facts.fg, "FACTS.fg"),
    bg: orNull(readString)(facts.bg, "FACTS.bg"),
    cursor: orNull(readString)(facts.cursor, "FACTS.cursor"),
    cell: orNull(readCell)(facts.cell, "FACTS.cell"),
  };
}

function readCell(value: unknown, path: string): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) throw new ProtocolError(`${path} isn't two integers`);
  return [readInteger(value[0], `${path}[0]`), readInteger(value[1], `${path}[1]`)];
}
