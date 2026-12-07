import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { HcError, ProtocolError } from "./errors.ts";
import { encodeFrame, type Frame, FrameDecoder, HcConnection, type Transport, type TransportReceiver } from "./index.ts";
import { readExecResult } from "./model.ts";
import { decodeBase64, encodeBase64 } from "./put.ts";

const text = (value: string) => new TextEncoder().encode(value);
const untext = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const SLOW = { bytesPerSecond: 125_000, roundTripMs: 100 };
const FAST = { bytesPerSecond: 12_500_000, roundTripMs: 50 };

/** 決まった速さで上りを送る回線と、その先の core。届いた順に読み、仕様どおりに答える。 */
class SlowCore implements Transport {
  readonly landed: { terminal: string; name: string; bytes: Buffer }[] = [];
  readonly methods: string[] = [];
  /** 端末に届いた文字と、届いた時刻。 */
  readonly keys: { text: string; at: number }[] = [];
  largestSend = 0;
  refuse: { method: string; kind: string } | null = null;

  readonly #line: typeof SLOW;
  readonly #features: readonly string[];
  readonly #decoder = new FrameDecoder();
  #receiver: TransportReceiver | null = null;
  #framed = false;
  #sentAt = 0;
  readonly #puts = new Map<string, { terminal: string; name: string; total: number; bytes: Buffer }>();

  constructor(line = SLOW, features: readonly string[] = ["put_chunks"]) {
    this.#line = line;
    this.#features = features;
  }

  listen(receiver: TransportReceiver): void {
    this.#receiver = receiver;
  }

  close(): void {}

  send(bytes: Uint8Array): void {
    this.largestSend = Math.max(this.largestSend, bytes.length);
    const { bytesPerSecond, roundTripMs } = this.#line;
    this.#sentAt = Math.max(this.#sentAt, Date.now()) + (bytes.length / bytesPerSecond) * 1000;
    const copy = bytes.slice();
    setTimeout(() => this.#read(copy), this.#sentAt - Date.now() + roundTripMs / 2);
  }

  #deliver(bytes: Uint8Array): void {
    setTimeout(() => this.#receiver?.receive(bytes), this.#line.roundTripMs / 2);
  }

  #read(bytes: Uint8Array): void {
    if (!this.#framed) {
      this.#framed = true;
      const { id } = JSON.parse(untext(bytes));
      const result = { version: "0.1.23", core: { id: "c1", name: "box" }, framed: true, features: this.#features };
      return this.#deliver(text(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`));
    }
    for (const frame of this.#decoder.push(bytes)) this.#receive(frame);
  }

  #receive(frame: Frame): void {
    if (frame.kind !== "data") return;
    if (frame.channel !== 0) return void this.keys.push({ text: untext(frame.data), at: Date.now() });
    const { id, method, params } = JSON.parse(untext(frame.data));
    this.methods.push(method);
    const refused = this.refuse?.method === method;
    const body = refused
      ? { error: { code: -32000, message: "no", data: { kind: this.refuse?.kind, hint: "" } } }
      : { result: this.#answer(method, params) };
    this.#deliver(encodeFrame({ channel: 0, kind: "data", data: text(JSON.stringify({ jsonrpc: "2.0", id, ...body })) }));
  }

  #answer(method: string, params: any): unknown {
    switch (method) {
      case "terminal.put":
        return this.#land(params.terminal, params.name, Buffer.from(params.data, "base64"));
      case "terminal.put_begin":
        expect(params.transfer).toMatch(/^[0-9a-f]{16,64}$/);
        this.#puts.set(params.transfer, { ...params, total: params.bytes, bytes: Buffer.alloc(0) });
        return { transfer: params.transfer };
      case "terminal.put_chunk": {
        const put = this.#puts.get(params.transfer);
        const piece = Buffer.from(params.data, "base64");
        if (!put) throw new Error("始めていない");
        expect(params.offset).toBe(put.bytes.length);
        expect(piece.length).toBeLessThanOrEqual(1024 * 1024);
        put.bytes = Buffer.concat([put.bytes, piece]);
        return { bytes: put.bytes.length };
      }
      case "terminal.put_finish": {
        const put = this.#puts.get(params.transfer);
        if (!put) throw new Error("始めていない");
        expect(put.bytes.length).toBe(put.total);
        this.#puts.delete(params.transfer);
        return this.#land(put.terminal, put.name, put.bytes);
      }
      case "terminal.put_abort":
        this.#puts.delete(params.transfer);
        return {};
      case "terminal.attach": {
        const terminal = { address: "t7", argv: ["sh"], cwd: "/", state: "live", labels: {}, cols: 80, rows: 24 };
        return { channel: 1, terminal, automatic_input: false };
      }
    }
    throw new Error(method);
  }

  #land(terminal: string, name: string, bytes: Buffer) {
    this.landed.push({ terminal, name, bytes });
    return { path: `/files/${terminal}/${name}`, bytes: bytes.length };
  }

  /** 途中までのファイルが残っていない。 */
  get unfinished(): number {
    return this.#puts.size;
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** 中身がどこかでずれたり入れ替わったりすると、わかる並び。 */
const pattern = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8) * 7) & 0xff);

async function open(core: SlowCore): Promise<HcConnection> {
  const opening = HcConnection.open(core);
  await vi.advanceTimersByTimeAsync(1_000);
  return opening;
}

/** 送り終わるまで時刻を進め、かかった時間を返す。 */
async function finish<T>(putting: Promise<T>): Promise<{ result: T; ms: number }> {
  const startedAt = Date.now();
  let done = false;
  void putting.finally(() => (done = true)).catch(() => {});
  while (!done) await vi.advanceTimersByTimeAsync(10);
  return { result: await putting, ms: Date.now() - startedAt };
}

const options = (bytes: Uint8Array, terminal = "t7") => {
  const aborting = new AbortController();
  const progress: number[] = [];
  const onProgress = (received: number) => void progress.push(received);
  return { aborting, progress, terminal, name: "a.bin", bytes, signal: aborting.signal, onProgress, onStep() {} };
};

describe("ファイルを端末のそばに置く", () => {
  test.each([1, 2, 3, 4096, 4097, 300_001])("%i バイトが、分けて送っても元のまま届き、置いた場所が返る", async (length) => {
    const core = new SlowCore();
    const connection = await open(core);
    const put = options(pattern(length));
    const { result } = await finish(connection.put(put));
    expect(result).toBe("/files/t7/a.bin");
    expect(core.landed).toEqual([{ terminal: "t7", name: "a.bin", bytes: Buffer.from(pattern(length)) }]);
    expect(put.progress.at(-1)).toBe(length);
    expect(put.progress).toEqual(put.progress.toSorted((a, b) => a - b));
  });

  test("速い回線では、分けて送っても往復に時間を取られない", async () => {
    const connection = await open(new SlowCore(FAST));
    const { ms } = await finish(connection.put(options(new Uint8Array(4 * 1024 * 1024))));
    // 送るだけで 0.45 秒かかる大きさ。
    expect(ms).toBeLessThan(2_000);
  });

  /** 送っている間、0.7 秒ごとに 1 文字打ち、届くまでにかかった時間を測る。 */
  async function typeWhilePutting(core: SlowCore, terminal: string): Promise<number[]> {
    const connection = await open(core);
    const attaching = connection.attach({ terminal: "t7", cols: 80, rows: 24 });
    const { result: stream } = await finish(attaching);
    const putting = connection.put(options(pattern(1024 * 1024), terminal));
    const typedAt: number[] = [];
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(700);
      typedAt.push(Date.now());
      stream.write(text(String(i)));
    }
    await finish(putting);
    expect(core.keys.map((key) => key.text).join("")).toBe("0123456789");
    return core.keys.map(({ at }, i) => at - (typedAt[i] ?? 0));
  }

  test("1 Mbps の回線で 1 MiB を送る間も、打った文字は 1 秒待たずに届く", async () => {
    const waits = await typeWhilePutting(new SlowCore(), "t7");
    expect(Math.max(...waits)).toBeLessThan(600);
  });

  test("core の先にあるマシンの端末には 1 度に送るので、打った文字は送り終わるまで待つ", async () => {
    const core = new SlowCore();
    const waits = await typeWhilePutting(core, "box2/t7");
    expect(core.methods).toEqual(["terminal.attach", "terminal.put"]);
    expect(core.landed).toMatchObject([{ terminal: "box2/t7", name: "a.bin", bytes: Buffer.from(pattern(1024 * 1024)) }]);
    expect(Math.max(...waits)).toBeGreaterThan(9_000);
  });

  test("分けて受け取れない core には、1 度に送る。その間だけ、返事が遅れることを伝える", async () => {
    const core = new SlowCore(SLOW, []);
    const connection = await open(core);
    const putting = connection.put(options(pattern(100_000)));
    expect(connection.isClogged).toBe(true);
    expect((await finish(putting)).result).toBe("/files/t7/a.bin");
    expect(core.methods).toEqual(["terminal.put"]);
    expect(connection.isClogged).toBe(false);
  });

  test("大きなフレームも、少しずつ通り道に渡す", async () => {
    const core = new SlowCore(SLOW, []);
    await finish((await open(core)).put(options(pattern(1024 * 1024))));
    expect(core.largestSend).toBeLessThanOrEqual(64 * 1024);
  });

  test("やめると、続きを送らず、core に残っている分を消す", async () => {
    const core = new SlowCore();
    const connection = await open(core);
    const put = options(pattern(1024 * 1024));
    const putting = connection.put(put);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(core.unfinished).toBe(1);
    put.aborting.abort();
    const { result, ms } = await finish(putting);
    expect(result).toBeNull();
    expect(ms).toBeLessThan(1_000);
    expect(core.landed).toEqual([]);
    expect(core.unfinished).toBe(0);
    const received = put.progress.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(put.progress).toHaveLength(received);
  });

  test.each(["terminal.put_begin", "terminal.put_chunk", "terminal.put_finish"])("%s を断られたら、そのわけが伝わる", async (method) => {
    const core = new SlowCore();
    core.refuse = { method, kind: "finished" };
    const connection = await open(core);
    const error = await finish(connection.put(options(pattern(10_000)))).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(HcError);
    expect(error).toMatchObject({ kind: "finished" });
    expect(core.landed).toEqual([]);
  });
});

test("base64 は、どの長さでも Node と同じになる", () => {
  for (let length = 0; length < 70; length++) {
    expect(encodeBase64(pattern(length))).toBe(Buffer.from(pattern(length)).toString("base64"));
  }
});

test("base64 を戻すと、どの長さでも Node と同じになる", () => {
  for (let length = 0; length < 70; length++) {
    expect(Buffer.from(decodeBase64(Buffer.from(pattern(length)).toString("base64")))).toEqual(Buffer.from(pattern(length)));
  }
});

test("base64 にない文字があれば、読めないとする", () => {
  expect(() => decodeBase64("YWJj\nZA==")).toThrow(ProtocolError);
});

test("長さや埋めの合わない base64 は、読めないとする", () => {
  // 4 で割って 1 余る長さと、埋めが 3 つあるものは、途中で切れているか壊れている。
  expect(() => decodeBase64("A")).toThrow(ProtocolError);
  expect(() => decodeBase64("YWJj===")).toThrow(ProtocolError);
  expect(() => decodeBase64("YWJ")).toThrow(ProtocolError);
});

test("machine.exec の答えは、出力を UTF-8 の文字に直し、時間切れと途中で切れたことを読む", () => {
  const encode = (value: string) => Buffer.from(value).toString("base64");
  const result = { code: null, signal: 15, stdout: encode("日本語\n"), stderr: encode(""), timed_out: true, truncated: false, ms: 2060 };
  expect(readExecResult(result, "machine.exec")).toEqual({ code: null, stdout: "日本語\n", stderr: "", timedOut: true, truncated: false });
  expect(readExecResult({ ...result, timed_out: false, truncated: true }, "machine.exec")).toMatchObject({ timedOut: false, truncated: true });
});

test("machine.exec の timed_out と truncated が true か false でなければ、読めないとする", () => {
  const base = { code: 0, stdout: "", stderr: "" };
  expect(() => readExecResult({ ...base, timed_out: "true" }, "machine.exec")).toThrow(ProtocolError);
  expect(() => readExecResult({ ...base, timed_out: 1 }, "machine.exec")).toThrow(ProtocolError);
  expect(() => readExecResult({ ...base, truncated: "false" }, "machine.exec")).toThrow(ProtocolError);
  // 送らない core でも読めるように、ない項目は false にする。
  expect(readExecResult(base, "machine.exec")).toMatchObject({ timedOut: false, truncated: false });
});
