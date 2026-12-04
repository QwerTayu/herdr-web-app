import { describe, expect, test } from "vitest";
import { ProtocolError } from "./errors.ts";
import { encodeFrame, type Frame, FrameDecoder } from "./frame.ts";

const text = (value: string) => new TextEncoder().encode(value);

/** 仕様（herdr-core の schema/README.md）から手で書いたバイト列。 */
const WIRE: { frame: Frame; bytes: number[] }[] = [
  { frame: { channel: 0, kind: "data", data: text("{}") }, bytes: [0, 0, 0, 0, 0, 2, 0, 0, 0, 0x7b, 0x7d] },
  { frame: { channel: 1, kind: "data", data: text("") }, bytes: [1, 0, 0, 0, 0, 0, 0, 0, 0] },
  { frame: { channel: 0x01020304, kind: "credit", bytes: 0x40000 }, bytes: [4, 3, 2, 1, 1, 4, 0, 0, 0, 0, 0, 4, 0] },
  { frame: { channel: 2, kind: "close", reason: null }, bytes: [2, 0, 0, 0, 2, 0, 0, 0, 0] },
  { frame: { channel: 2, kind: "resize", cols: 300, rows: 40 }, bytes: [2, 0, 0, 0, 3, 4, 0, 0, 0, 0x2c, 1, 40, 0] },
  { frame: { channel: 2, kind: "focus", focused: true }, bytes: [2, 0, 0, 0, 4, 1, 0, 0, 0, 1] },
  { frame: { channel: 2, kind: "focus", focused: false }, bytes: [2, 0, 0, 0, 4, 1, 0, 0, 0, 0] },
  {
    frame: { channel: 2, kind: "automaticInput", data: Uint8Array.of(0x1b, 0xff) },
    bytes: [2, 0, 0, 0, 6, 2, 0, 0, 0, 0x1b, 0xff],
  },
];

/** payload が JSON のもの。 */
const JSON_FRAMES: Frame[] = [
  { channel: 3, kind: "close", reason: { reason: "exited", exitCode: 0, signal: null } },
  { channel: 3, kind: "facts", display: { fg: "#ffffff", bg: "#000000", cursor: null, cell: [8, 16] } },
];

const ALL_FRAMES = [...WIRE.map(({ frame }) => frame), ...JSON_FRAMES];

function concat(parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(parts.flatMap((part) => [...part]));
}

function rawFrame(kind: number, payload: Uint8Array, length = payload.length): Uint8Array {
  const header = new Uint8Array(9);
  const view = new DataView(header.buffer);
  view.setUint32(0, 1, true);
  view.setUint8(4, kind);
  view.setUint32(5, length, true);
  return concat([header, payload]);
}

describe("encodeFrame", () => {
  test.each(WIRE)("$frame.kind を仕様どおりのバイト列にする", ({ frame, bytes }) => {
    expect([...encodeFrame(frame)]).toEqual(bytes);
  });

  test("FACTS と理由つきの CLOSE は、仕様の名前の JSON にする", () => {
    const [close, facts] = JSON_FRAMES.map((frame) => {
      const bytes = encodeFrame(frame);
      return { kind: bytes[4], json: JSON.parse(new TextDecoder().decode(bytes.subarray(9))) };
    });
    expect(close).toEqual({ kind: 2, json: { reason: "exited", exit_code: 0, signal: null } });
    expect(facts).toEqual({ kind: 5, json: { fg: "#ffffff", bg: "#000000", cursor: null, cell: [8, 16] } });
  });

  test("16 MiB を超える payload は送らない", () => {
    expect(() => encodeFrame({ channel: 1, kind: "data", data: new Uint8Array(16 * 1024 * 1024 + 1) })).toThrow(
      RangeError,
    );
  });
});

describe("FrameDecoder", () => {
  const stream = concat(ALL_FRAMES.map(encodeFrame));

  test("1 つのかたまりに入った複数のフレームを、順に返す", () => {
    expect(new FrameDecoder().push(stream)).toEqual(ALL_FRAMES);
  });

  test("どの 2 か所で割れても、同じフレームになる", () => {
    for (let first = 0; first <= stream.length; first++) {
      for (let second = first; second <= stream.length; second++) {
        const decoder = new FrameDecoder();
        const frames = [
          ...decoder.push(stream.subarray(0, first)),
          ...decoder.push(stream.subarray(first, second)),
          ...decoder.push(stream.subarray(second)),
        ];
        expect(frames, `${first} と ${second} で割ったとき`).toEqual(ALL_FRAMES);
      }
    }
  });

  test("1 バイトずつ届いても、同じフレームになる", () => {
    const decoder = new FrameDecoder();
    expect([...stream].flatMap((byte) => decoder.push(Uint8Array.of(byte)))).toEqual(ALL_FRAMES);
  });

  test("返したフレームは、渡したバイト列があとで書き換わっても変わらない", () => {
    const chunk = encodeFrame({ channel: 1, kind: "data", data: text("abc") });
    const frames = new FrameDecoder().push(chunk);
    chunk.fill(0);
    expect(frames).toEqual([{ channel: 1, kind: "data", data: text("abc") }]);
  });

  test("上限ちょうどの 16 MiB のフレームが、小さなかたまりで届いても読める", () => {
    const data = new Uint8Array(16 * 1024 * 1024).map((_, i) => i % 251);
    const bytes = encodeFrame({ channel: 1, kind: "data", data });
    const decoder = new FrameDecoder();
    const frames: Frame[] = [];
    for (let at = 0; at < bytes.length; at += 1000) frames.push(...decoder.push(bytes.subarray(at, at + 1000)));
    expect(frames).toHaveLength(1);
    const [frame] = frames;
    expect(frame?.kind === "data" && Buffer.compare(frame.data, data)).toBe(0);
  });

  test.each([0, 99])("16 MiB を超える長さは、payload を待たずに断る（kind %i）", (kind) => {
    const decoder = new FrameDecoder();
    const header = rawFrame(kind, new Uint8Array(), 16 * 1024 * 1024 + 1);
    expect(() => decoder.push(header)).toThrow(ProtocolError);
    expect(() => decoder.push(encodeFrame({ channel: 1, kind: "close", reason: null }))).toThrow(ProtocolError);
  });

  test("知らない kind は飛ばして、次のフレームを読む", () => {
    const next: Frame = { channel: 1, kind: "credit", bytes: 5 };
    const bytes = concat([rawFrame(99, text("new")), encodeFrame(next)]);
    expect(new FrameDecoder().push(bytes)).toEqual([next]);
  });

  test("CLOSE の理由に知らない項目があっても読む", () => {
    const payload = text('{"reason":"killed","exit_code":null,"signal":9,"finished_ms":1,"later":[]}');
    expect(new FrameDecoder().push(rawFrame(2, payload))).toEqual([
      { channel: 1, kind: "close", reason: { reason: "killed", exitCode: null, signal: 9 } },
    ]);
  });

  test.each([
    ["CREDIT の長さが違う", 1, text("abc")],
    ["RESIZE の長さが違う", 3, text("abcde")],
    ["FOCUS の長さが違う", 4, text("")],
    ["CLOSE の理由が JSON ではない", 2, text("bye")],
    ["CLOSE の理由に reason がない", 2, text("{}")],
    ["FACTS の cell が 2 つではない", 5, text('{"cell":[8]}')],
  ])("%s ときは断る", (_, kind, payload) => {
    expect(() => new FrameDecoder().push(rawFrame(kind, payload))).toThrow(ProtocolError);
  });
});
