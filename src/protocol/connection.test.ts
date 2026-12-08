import { describe, expect, test } from "vitest";
import { DisconnectedError, HcError, ProtocolError } from "./errors.ts";
import {
  type AttachStream,
  type ChannelEnd,
  type CoreEvent,
  encodeFrame,
  type Frame,
  FrameDecoder,
  HcConnection,
  type TransportReceiver,
} from "./index.ts";

const text = (value: string) => new TextEncoder().encode(value);
const untext = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const concat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));

const HELLO = { generation: 1, version: "0.1.23", core: { id: "c1", name: "box" }, framed: true, methods: [], features: [] };

const T7 = {
  address: "t7",
  name: "web",
  title: "vim",
  cwd: "/home/user",
  argv: ["bash"],
  foreground: { pid: 10, name: "vim", argv: ["vim", "notes.md"], cwd: "/home/user/src" },
  state: "live",
  status: { state: "working", msg: "testing", app: "codex" },
  status_ms: 1700000000000,
  turn: 3,
  parent: "t3",
  labels: { space: "web" },
  cols: 80,
  rows: 24,
  created_ms: 1,
  screen: "exact",
};
const T7_READ = {
  address: "t7",
  name: "web",
  title: "vim",
  cwd: "/home/user",
  argv: ["bash"],
  foreground: { name: "vim", argv: ["vim", "notes.md"], cwd: "/home/user/src" },
  state: "live",
  status: { state: "working", msg: "testing", app: "codex" },
  statusMs: 1700000000000,
  turn: 3,
  parent: "t3",
  labels: { space: "web" },
  cols: 80,
  rows: 24,
};

type Request = { id: number; method: string; params: unknown };

/** `hc connect` の代わり。送られたものを読み、決めたバイト列を返す。 */
class FakeCore {
  closed = false;
  #receiver: TransportReceiver | null = null;
  #plain: string | null = "";
  readonly #decoder = new FrameDecoder();
  /** 受け取って、まだ `takeFrames` で見ていないフレーム。 */
  #frames: Frame[] = [];

  readonly transport = {
    send: (bytes: Uint8Array) => {
      if (this.#plain === null) this.#frames.push(...this.#decoder.push(bytes));
      else this.#plain += untext(bytes);
    },
    close: () => {
      this.closed = true;
    },
    listen: (receiver: TransportReceiver) => {
      this.#receiver = receiver;
    },
  };

  /** hello の行を読み、そのあとをフレームとして読むようにする。 */
  takeHello(): Request {
    const line = this.#plain ?? "";
    expect(line.endsWith("\n")).toBe(true);
    this.#plain = null;
    return JSON.parse(line);
  }

  takeFrames(): Frame[] {
    const frames = this.#frames;
    this.#frames = [];
    return frames;
  }

  takeRequest(): Request {
    const [frame, ...rest] = this.takeFrames();
    expect(rest).toEqual([]);
    if (frame?.kind !== "data" || frame.channel !== 0) throw new Error("JSON-RPC の呼び出しが届いていない");
    return JSON.parse(untext(frame.data));
  }

  deliver(...parts: Uint8Array[]): void {
    this.#receiver?.receive(concat(...parts));
  }

  hangUp(reason = "1006"): void {
    this.#receiver?.closed(reason);
  }
}

const line = (message: object) => text(`${JSON.stringify(message)}\n`);
const rpc = (message: object) => encodeFrame({ channel: 0, kind: "data", data: text(JSON.stringify(message)) });
const reply = (request: Request, result: unknown) => rpc({ jsonrpc: "2.0", id: request.id, result });
const data = (channel: number, value: string) => encodeFrame({ channel, kind: "data", data: text(value) });
const EXITED = { reason: "exited", exitCode: 0, signal: null };

async function openConnection(hello: object = HELLO) {
  const core = new FakeCore();
  const opening = HcConnection.open(core.transport);
  const request = core.takeHello();
  core.deliver(line({ jsonrpc: "2.0", id: request.id, result: hello }));
  return { core, connection: await opening };
}

async function attachT7() {
  const { core, connection } = await openConnection();
  const attaching = connection.attach({ terminal: "t7", cols: 80, rows: 24 });
  core.deliver(reply(core.takeRequest(), { channel: 1, terminal: T7 }));
  return { core, connection, stream: await attaching };
}

/** 届いたデータと終わりを、届いた順に書き留める。 */
function record(stream: AttachStream): (string | ChannelEnd)[] {
  const log: (string | ChannelEnd)[] = [];
  stream.onClose((end) => log.push(end));
  stream.onData((bytes) => log.push(untext(bytes)));
  return log;
}

/** `run` が残した、誰も受け取らない reject を集める。vitest は見つけるとテストを落とすので、その間は外す。 */
async function unhandledRejections(run: () => void): Promise<unknown[]> {
  const reasons: unknown[] = [];
  const listeners = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (reason) => reasons.push(reason));
  try {
    run();
    await new Promise((resolve) => setTimeout(resolve));
  } finally {
    process.removeAllListeners("unhandledRejection");
    for (const listener of listeners) process.on("unhandledRejection", listener);
  }
  return reasons;
}

describe("HcConnection.open", () => {
  test("世代 1 の framed mode を 1 行の JSON で頼み、core の版と名前を返す", async () => {
    const core = new FakeCore();
    const opening = HcConnection.open(core.transport);
    const request = core.takeHello();
    expect(request).toMatchObject({ jsonrpc: "2.0", method: "hello", params: { generation: 1, framed: true } });
    core.deliver(line({ jsonrpc: "2.0", id: request.id, result: HELLO }));
    expect((await opening).hello).toEqual({ version: "0.1.23", core: { id: "c1", name: "box" }, features: [] });
  });

  test("hello の返事とフレームが 1 つのかたまりで届いても、どこで割れて届いても、フレームを失わない", async () => {
    const bytes = concat(line({ jsonrpc: "2.0", id: 0, result: HELLO }), data(1, "behind hello"));
    for (let at = 0; at <= bytes.length; at++) {
      const core = new FakeCore();
      const opening = HcConnection.open(core.transport);
      core.takeHello();
      core.deliver(bytes.subarray(0, at));
      core.deliver(bytes.subarray(at));
      const connection = await opening;
      const attaching = connection.attach({ terminal: "t7", cols: 80, rows: 24 });
      core.deliver(reply(core.takeRequest(), { channel: 1, terminal: T7 }));
      expect(record(await attaching), `${at} で割ったとき`).toEqual(["behind hello"]);
    }
  });

  test("core が断ったら、kind と hint を持った HcError になり、接続を閉じる", async () => {
    const core = new FakeCore();
    const opening = HcConnection.open(core.transport);
    const error = { code: -32000, message: "no", data: { kind: "unsupported_generation", hint: "speaks 2" } };
    core.deliver(line({ jsonrpc: "2.0", id: 0, error }));
    const thrown = await opening.catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(HcError);
    expect(thrown).toMatchObject({ kind: "unsupported_generation", message: "no", hint: "speaks 2" });
    expect(core.closed).toBe(true);
  });

  test.each([
    ["JSON ではない行", text("Welcome to box\n")],
    ["framed ではない返事", line({ jsonrpc: "2.0", id: 0, result: { ...HELLO, framed: false } })],
    ["版のない返事", line({ jsonrpc: "2.0", id: 0, result: { ...HELLO, version: undefined } })],
  ])("%s が届いたら ProtocolError になり、接続を閉じる", async (_, bytes) => {
    const core = new FakeCore();
    const opening = HcConnection.open(core.transport);
    core.deliver(bytes);
    await expect(opening).rejects.toBeInstanceOf(ProtocolError);
    expect(core.closed).toBe(true);
  });

  test("返事の前に切れたら DisconnectedError になる", async () => {
    const core = new FakeCore();
    const opening = HcConnection.open(core.transport);
    core.hangUp();
    await expect(opening).rejects.toBeInstanceOf(DisconnectedError);
  });
});

describe("call", () => {
  test("返事の順が入れ替わっても、それぞれの呼び出しに返す", async () => {
    const { core, connection } = await openConnection();
    const first = connection.call("doc.get", { name: "a" });
    const firstRequest = core.takeRequest();
    const second = connection.call("doc.get", { name: "b" });
    const secondRequest = core.takeRequest();
    expect(firstRequest).toMatchObject({ method: "doc.get", params: { name: "a" } });
    core.deliver(reply(secondRequest, "B"), reply(firstRequest, "A"));
    expect(await Promise.all([first, second])).toEqual(["A", "B"]);
  });

  test("core のエラーの kind と hint を残し、接続はそのまま使える", async () => {
    const { core, connection } = await openConnection();
    const failing = connection.attach({ terminal: "t9", cols: 80, rows: 24 });
    const error = { code: -32000, message: "no terminal t9", data: { kind: "not_found", hint: "see `hc ls`" } };
    core.deliver(rpc({ jsonrpc: "2.0", id: core.takeRequest().id, error }));
    const thrown = await failing.catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(HcError);
    expect(thrown).toMatchObject({ kind: "not_found", message: "no terminal t9", hint: "see `hc ls`" });

    const listing = connection.listTerminals();
    core.deliver(reply(core.takeRequest(), { terminals: [] }));
    expect(await listing).toEqual([]);
  });

  test("切れたら、待っている呼び出しも、そのあとの呼び出しも断り、closed が解決する", async () => {
    const { core, connection } = await openConnection();
    const waiting = [connection.call("terminal.wait"), connection.listTerminals()];
    core.hangUp("1006");
    for (const call of waiting) await expect(call).rejects.toBeInstanceOf(DisconnectedError);
    await expect(connection.call("terminal.list")).rejects.toBeInstanceOf(DisconnectedError);
    expect(await connection.closed).toMatchObject({ name: "DisconnectedError", message: "1006" });
  });

  test("こちらから閉じたら、通り道も閉じ、待っている呼び出しを断る", async () => {
    const { core, connection } = await openConnection();
    const waiting = connection.listTerminals();
    connection.close();
    await expect(waiting).rejects.toBeInstanceOf(DisconnectedError);
    expect(core.closed).toBe(true);
  });

  test("仕様に合わないフレームが届いたら、接続を閉じて ProtocolError を伝える", async () => {
    const { core, connection } = await openConnection();
    const waiting = connection.listTerminals();
    core.deliver(Uint8Array.of(0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff));
    await expect(waiting).rejects.toBeInstanceOf(ProtocolError);
    expect(await connection.closed).toBeInstanceOf(ProtocolError);
    expect(core.closed).toBe(true);
  });

  test("16 MiB を超える呼び出しは送らずに断り、接続はそのまま使える", async () => {
    const { core, connection } = await openConnection();
    await expect(connection.call("doc.set", { value: "x".repeat(16 * 1024 * 1024) })).rejects.toBeInstanceOf(RangeError);
    expect(core.takeFrames()).toEqual([]);
    expect(core.closed).toBe(false);
  });
});

describe("getDocument", () => {
  async function get(result: unknown) {
    const { core, connection } = await openConnection();
    const getting = connection.getDocument("herdr-app");
    const request = core.takeRequest();
    core.deliver(reply(request, result));
    return { core, connection, getting, request };
  }

  test("名前で呼び、中身には手を付けずに返す", async () => {
    const value = { spaces: [1, "x"] };
    const { request, getting } = await get({ value, version: 4 });
    expect(request).toMatchObject({ method: "doc.get", params: { name: "herdr-app" } });
    expect(await getting).toEqual({ value, version: 4 });
  });

  test("書かれたことのない文書は、null になる", async () => {
    expect(await (await get({ value: null, version: 0 })).getting).toEqual({ value: null, version: 0 });
  });

  test("読めない返事なら断るが、端末の接続はそのまま使える", async () => {
    const { core, connection, getting } = await get({ value: 1 });
    await expect(getting).rejects.toBeInstanceOf(ProtocolError);
    expect(core.closed).toBe(false);
    const listing = connection.listTerminals();
    core.deliver(reply(core.takeRequest(), { terminals: [] }));
    expect(await listing).toEqual([]);
  });
});

describe("exec と run", () => {
  const base64 = (value: string) => Buffer.from(value).toString("base64");

  test("machine.exec は、終了コードと出力を読む", async () => {
    const { core, connection } = await openConnection();
    const running = connection.exec(["git", "status"], { cwd: "/w", timeout: 5 });
    const request = core.takeRequest();
    expect(request).toMatchObject({ method: "machine.exec", params: { argv: ["git", "status"], cwd: "/w", timeout: 5 } });
    core.deliver(reply(request, { code: 0, stdout: base64("ok\n"), stderr: base64(""), timed_out: false, truncated: false }));
    expect(await running).toMatchObject({ code: 0, stdout: "ok\n", stderr: "", timedOut: false });
  });

  test("machine.exec の読めない返事は断るだけで、そのマシンの接続は閉じない", async () => {
    const { core, connection } = await openConnection();
    const running = connection.exec(["git", "status"]);
    core.deliver(reply(core.takeRequest(), { code: "0", stdout: "", stderr: "" }));
    await expect(running).rejects.toBeInstanceOf(ProtocolError);
    expect(core.closed).toBe(false);
    const listing = connection.listTerminals();
    core.deliver(reply(core.takeRequest(), { terminals: [] }));
    expect(await listing).toEqual([]);
  });

  test("terminal.run は、始めた端末を読む", async () => {
    const { core, connection } = await openConnection();
    const starting = connection.run({ argv: ["bash"], labels: { space: "web" }, keep: true });
    const request = core.takeRequest();
    expect(request).toMatchObject({ method: "terminal.run", params: { argv: ["bash"], labels: { space: "web" }, keep: true } });
    core.deliver(reply(request, T7));
    expect(await starting).toEqual(T7_READ);
  });

  test("terminal.run の読めない返事は断るだけで、そのマシンの接続は閉じない", async () => {
    const { core, connection } = await openConnection();
    const starting = connection.run({ argv: [], labels: {}, keep: false });
    core.deliver(reply(core.takeRequest(), { ...T7, cols: "80" }));
    await expect(starting).rejects.toBeInstanceOf(ProtocolError);
    expect(core.closed).toBe(false);
    const listing = connection.listTerminals();
    core.deliver(reply(core.takeRequest(), { terminals: [] }));
    expect(await listing).toEqual([]);
  });
});

test("core が足したマシンの、呼び名と、その先の core を読む", async () => {
  const { core, connection } = await openConnection();
  const listing = connection.listMachines();
  const request = core.takeRequest();
  expect(request.method).toBe("machine.list");
  const machine = { name: "rohan", target: "me@192.0.2.1", id: "c2", host: "edoras", version: "0.1.23", state: "unreachable" };
  core.deliver(reply(request, { machines: [machine] }));
  expect(await listing).toEqual([{ name: "rohan", core: { id: "c2", name: "edoras" } }]);
});

describe("listTerminals", () => {
  test("画面が使う項目だけにし、ない項目を補う", async () => {
    const { core, connection } = await openConnection();
    const listing = connection.listTerminals();
    const request = core.takeRequest();
    expect(request.method).toBe("terminal.list");
    const bare = { address: "box2/t1", argv: ["sh"], cwd: "/", state: "live", labels: {}, cols: 80, rows: 24 };
    const unnamed = { ...bare, address: "t2", foreground: { pid: 1, name: "sh", cwd: "/" }, status: { state: "idle", app: "" } };
    core.deliver(reply(request, { terminals: [T7, bare, unnamed] }));
    const filled = { name: null, title: "", foreground: null, status: null, statusMs: null, turn: 0, parent: null };
    expect(await listing).toEqual([
      T7_READ,
      { ...bare, ...filled },
      { ...bare, ...filled, address: "t2", foreground: { name: "sh", argv: [], cwd: "/" }, status: { state: "idle", msg: "", app: null } },
    ]);
  });

  test("型の合わない返事は ProtocolError にして、どの項目かを伝え、接続はそのまま使える", async () => {
    const { core, connection } = await openConnection();
    const listing = connection.listTerminals();
    core.deliver(reply(core.takeRequest(), { terminals: [T7, { ...T7, cols: "80" }] }));
    const thrown = await listing.catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ProtocolError);
    expect(String(thrown)).toContain("terminals[1].cols");
    expect(core.closed).toBe(false);
  });
});

describe("attach", () => {
  test("頼んだ値をそのまま送り、つないだ端末を返す", async () => {
    const { core, connection } = await openConnection();
    const options = { terminal: "t7", cols: 100, rows: 30, history: 200, resumed: true };
    const attaching = connection.attach(options);
    const request = core.takeRequest();
    expect(request).toMatchObject({ method: "terminal.attach", params: options });
    core.deliver(reply(request, { channel: 1, terminal: T7 }));
    expect((await attaching).terminal).toEqual(T7_READ);
  });

  test("返事を読めなければ、core に見る人を残さないように接続を閉じる", async () => {
    const { core, connection } = await openConnection();
    const attaching = connection.attach({ terminal: "t7", cols: 80, rows: 24 });
    core.deliver(reply(core.takeRequest(), { channel: 1, terminal: { ...T7, cwd: null } }));
    const thrown = await attaching.catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ProtocolError);
    expect(core.closed).toBe(true);
    expect(await connection.closed).toBe(thrown);
  });

  test("返事と同じかたまりで届いたデータと終わりを、あとから受け手を渡しても順に受け取る", async () => {
    const { core, connection } = await openConnection();
    const attaching = connection.attach({ terminal: "t7", cols: 80, rows: 24 });
    core.deliver(
      reply(core.takeRequest(), { channel: 1, terminal: T7 }),
      data(1, "paint"),
      data(1, "live"),
      encodeFrame({ channel: 1, kind: "close", reason: EXITED }),
    );
    const stream = await attaching;
    await new Promise((resolve) => setTimeout(resolve));
    expect(record(stream)).toEqual(["paint", "live", { kind: "ended", ...EXITED }]);
  });

  test("返事より先に届いたデータと終わりも、順に受け取る", async () => {
    const { core, connection } = await openConnection();
    const attaching = connection.attach({ terminal: "box/t7", cols: 80, rows: 24 });
    core.deliver(
      data(1, "paint"),
      encodeFrame({ channel: 1, kind: "close", reason: EXITED }),
      reply(core.takeRequest(), { channel: 1, terminal: T7 }),
    );
    expect(record(await attaching)).toEqual(["paint", { kind: "ended", ...EXITED }]);
  });

  test("ほかの channel のデータは混ざらない", async () => {
    const { core, connection, stream } = await attachT7();
    const log = record(stream);
    const attaching = connection.attach({ terminal: "t8", cols: 80, rows: 24 });
    core.deliver(reply(core.takeRequest(), { channel: 2, terminal: { ...T7, address: "t8" } }), data(2, "b"), data(1, "a"));
    expect(log).toEqual(["a"]);
    expect(record(await attaching)).toEqual(["b"]);
  });

  test("打鍵・大きさ・フォーカス・書き終えたバイト数を、その channel で送る", async () => {
    const { core, stream } = await attachT7();
    stream.write(text("ls\r"));
    stream.resize(120, 40);
    stream.focus(true);
    stream.consumed(4096);
    expect(core.takeFrames()).toEqual([
      { channel: 1, kind: "data", data: text("ls\r") },
      { channel: 1, kind: "resize", cols: 120, rows: 40 },
      { channel: 1, kind: "focus", focused: true },
      { channel: 1, kind: "credit", bytes: 4096 },
    ]);
  });

  test.each([
    ["core と途中の両方が対応していれば、人の操作と分けて送る", ["automatic_input"], true, "automaticInput"],
    ["hello が対応を伝えていなければ、DATA で送る", [], true, "data"],
    ["attach の返事が対応を認めなければ、DATA で送る", ["automatic_input"], false, "data"],
    ["attach の返事に項目がなければ、DATA で送る", ["automatic_input"], undefined, "data"],
  ])("端末エミュレーターの応答は、%s", async (_, features, confirmed, kind) => {
    const { core, connection } = await openConnection({ ...HELLO, features });
    const attaching = connection.attach({ terminal: "t7", cols: 80, rows: 24 });
    core.deliver(reply(core.takeRequest(), { channel: 1, terminal: T7, automatic_input: confirmed }));
    (await attaching).reply(text("\x1b[?1;2c"));
    expect(core.takeFrames()).toEqual([{ channel: 1, kind, data: text("\x1b[?1;2c") }]);
  });

  test("CREDIT は、書き終えたと伝えられるまで送らない", async () => {
    const { core, stream } = await attachT7();
    record(stream);
    core.deliver(data(1, "output"));
    expect(core.takeFrames()).toEqual([]);
  });

  test("こちらから閉じると CLOSE を 1 度だけ送り、残りのデータを捨て、core の返事で終わる", async () => {
    const { core, stream } = await attachT7();
    const log = record(stream);
    stream.close();
    stream.close();
    stream.write(text("x"));
    expect(core.takeFrames()).toEqual([{ channel: 1, kind: "close", reason: null }]);
    core.deliver(data(1, "late"));
    expect(log).toEqual([]);
    core.deliver(encodeFrame({ channel: 1, kind: "close", reason: null }));
    expect(log).toEqual([{ kind: "detached" }]);
  });

  test("プログラムが終わったあとの操作と、遅れて届いた 2 つ目の CLOSE は、何も起こさない", async () => {
    const { core, connection, stream } = await attachT7();
    const log = record(stream);
    core.deliver(encodeFrame({ channel: 1, kind: "close", reason: { reason: "killed", exitCode: null, signal: 9 } }));
    stream.write(text("x"));
    stream.consumed(10);
    stream.close();
    expect(core.takeFrames()).toEqual([]);
    core.deliver(encodeFrame({ channel: 1, kind: "close", reason: null }));
    expect(log).toEqual([{ kind: "ended", reason: "killed", exitCode: null, signal: 9 }]);

    const listing = connection.listTerminals();
    core.deliver(reply(core.takeRequest(), { terminals: [] }));
    expect(await listing).toEqual([]);
  });

  test("受け手が例外を出したら、続きを失ったまま進まずに接続を閉じる", async () => {
    const { core, connection, stream } = await attachT7();
    const error = new Error("画面に書けない");
    stream.onData(() => {
      throw error;
    });
    core.deliver(data(1, "a"));
    expect(await connection.closed).toBe(error);
    expect(core.closed).toBe(true);
  });

  test("取っておいたデータを渡した受け手が例外を出しても、続きを渡さずに接続を閉じる", async () => {
    const { core, connection, stream } = await attachT7();
    core.deliver(data(1, "a"), data(1, "b"));
    const error = new Error("画面に書けない");
    const log: (string | ChannelEnd)[] = [];
    stream.onClose((end) => log.push(end));
    stream.onData((bytes) => {
      log.push(untext(bytes));
      throw error;
    });
    expect(log).toEqual(["a", { kind: "disconnected", error }]);
    expect(core.closed).toBe(true);
    expect(await connection.closed).toBe(error);
  });

  test("取っておいたデータを受け取る途中で接続を閉じても、受け手を入れ子で呼ばず、残りのデータのあとに終わりを伝える", async () => {
    const { core, connection, stream } = await attachT7();
    core.deliver(data(1, "a"), data(1, "b"));
    const log: string[] = [];
    stream.onClose((end) => log.push(end.kind));
    stream.onData((bytes) => {
      log.push(`${untext(bytes)} を受け取る`);
      connection.close();
      log.push(`${untext(bytes)} を受け取った`);
    });
    expect(log).toEqual(["a を受け取る", "a を受け取った", "b を受け取る", "b を受け取った", "disconnected"]);
  });

  test("端末が終わったあとに渡した onClose が例外を出したら、接続を閉じる", async () => {
    const { core, connection, stream } = await attachT7();
    core.deliver(encodeFrame({ channel: 1, kind: "close", reason: EXITED }));
    const error = new Error("画面を片付けられない");
    stream.onClose(() => {
      throw error;
    });
    expect(core.closed).toBe(true);
    expect(await connection.closed).toBe(error);
  });

  test("接続が切れたら、そのわけで終わる", async () => {
    const { core, stream } = await attachT7();
    const log = record(stream);
    core.hangUp("1006");
    expect(log).toEqual([{ kind: "disconnected", error: expect.any(DisconnectedError) }]);
  });

  test("切れたときに 1 つの onClose が例外を出しても、残りの端末に終わりを伝え、例外は実行環境に報告させる", async () => {
    const { core, connection, stream } = await attachT7();
    const attaching = connection.attach({ terminal: "t8", cols: 80, rows: 24 });
    core.deliver(reply(core.takeRequest(), { channel: 2, terminal: { ...T7, address: "t8" } }));
    const error = new Error("画面を片付けられない");
    stream.onClose(() => {
      throw error;
    });
    const log = record(await attaching);
    expect(await unhandledRejections(() => core.hangUp("1006"))).toEqual([error]);
    expect(log).toEqual([{ kind: "disconnected", error: expect.any(DisconnectedError) }]);
  });
});

describe("subscribe", () => {
  const event = (seq: number, type: string, terminal: string, data: unknown) =>
    JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq, type, terminal, data } }) + "\n";
  const notification = (method: string, params: object) => `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;

  async function subscribe() {
    const { core, connection } = await openConnection();
    const events: CoreEvent[] = [];
    const subscribing = connection.subscribe((event) => events.push(event));
    const request = core.takeRequest();
    return { core, connection, events, subscribing, request };
  }

  test("最初に snapshot、そのあと変化が届いた順に届く", async () => {
    const { core, events, subscribing, request } = await subscribe();
    expect(request.method).toBe("events.subscribe");
    core.deliver(
      reply(request, { channel: 1, seq: 10, terminals: [T7] }),
      data(
        1,
        event(11, "created", "t8", { ...T7, address: "t8" }) +
          event(12, "status", "t8", { status: null, records: {}, reported: true, status_ms: 5 }) +
          event(13, "title", "t8", { title: "less" }) +
          event(14, "labels", "t8", { labels: { space: "b" } }) +
          event(15, "size", "t8", { cols: 120, rows: 40 }) +
          event(16, "foreground", "t8", { pid: 1, name: "less", argv: ["less"], cwd: "/tmp" }) +
          event(17, "foreground", "t8", null) +
          event(18, "lost", "t8", { reason: "signaled", exit_code: null, signal: 9, finished_ms: null }) +
          event(19, "restarted", "t8", { ...T7, address: "t8" }) +
          event(20, "finished", "t8", { reason: "exited", exit_code: 0, signal: null, finished_ms: 1 }) +
          event(21, "removed", "t8", {}) +
          notification("heartbeat", { seq: 21 }),
      ),
    );
    await subscribing;
    const t8 = { ...T7_READ, address: "t8" };
    const update = (fields: object) => ({ kind: "update", address: "t8", fields });
    expect(events).toEqual([
      { kind: "snapshot", terminals: [T7_READ] },
      { kind: "put", terminal: t8, restarted: false },
      update({ status: null, statusMs: 5 }),
      update({ title: "less" }),
      update({ labels: { space: "b" } }),
      update({ cols: 120, rows: 40 }),
      update({ foreground: { name: "less", argv: ["less"], cwd: "/tmp" } }),
      update({ foreground: null }),
      update({ foreground: null }),
      { kind: "put", terminal: t8, restarted: true },
      update({ state: "finished", foreground: null }),
      { kind: "remove", address: "t8" },
      { kind: "heartbeat" },
    ]);
  });

  test("作業を終えた回数が届く。前の版の core は状態の時刻を送らないので、知っている時刻を変えない", async () => {
    const { core, events, request } = await subscribe();
    core.deliver(
      reply(request, { channel: 1, seq: 10, terminals: [T7] }),
      data(1, event(11, "status", "t7", { status: { state: "done" }, records: {} }) + event(12, "turn", "t7", { turn: 4, state: "done" })),
    );
    expect(events.slice(1)).toEqual([
      { kind: "update", address: "t7", fields: { status: { state: "done", msg: "", app: null } } },
      { kind: "update", address: "t7", fields: { turn: 4 } },
    ]);
  });

  test("購読の返事より先に届いたイベントを、snapshot のあとに渡す", async () => {
    const { core, events, subscribing, request } = await subscribe();
    core.deliver(data(1, event(11, "title", "t7", { title: "a" })), data(1, event(12, "title", "t7", { title: "b" })));
    expect(events).toEqual([]);
    core.deliver(reply(request, { channel: 1, seq: 10, terminals: [T7] }));
    await subscribing;
    expect(events).toEqual([
      { kind: "snapshot", terminals: [T7_READ] },
      { kind: "update", address: "t7", fields: { title: "a" } },
      { kind: "update", address: "t7", fields: { title: "b" } },
    ]);
  });

  test("購読の返事より先に届いたイベントを読めなければ、一覧が古いままにならないように接続を閉じる", async () => {
    const { core, connection, subscribing, request } = await subscribe();
    core.deliver(data(1, event(11, "title", "t7", { title: 1 })), reply(request, { channel: 1, seq: 10, terminals: [T7] }));
    const thrown = await subscribing.catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ProtocolError);
    expect(core.closed).toBe(true);
    expect(await connection.closed).toBe(thrown);
  });

  test("最初の snapshot で受け手が例外を出したら、購読を断り、接続を閉じる", async () => {
    const { core, connection } = await openConnection();
    const error = new Error("一覧を描けない");
    const subscribing = connection.subscribe(() => {
      throw error;
    });
    core.deliver(reply(core.takeRequest(), { channel: 1, seq: 10, terminals: [T7] }));
    await expect(subscribing).rejects.toBe(error);
    expect(core.closed).toBe(true);
    expect(await connection.closed).toBe(error);
  });

  test("1 行がフレームをまたいで、文字の途中で割れても読み、読んだ分の CREDIT を返す", async () => {
    const { core, events, request } = await subscribe();
    core.deliver(reply(request, { channel: 1, seq: 10, terminals: [] }));
    const bytes = text(event(11, "title", "t7", { title: "日本語" }));
    const at = bytes.indexOf(0xe6) + 1;
    for (const part of [bytes.subarray(0, at), bytes.subarray(at)]) {
      core.deliver(encodeFrame({ channel: 1, kind: "data", data: part }));
    }
    expect(events.slice(1)).toEqual([{ kind: "update", address: "t7", fields: { title: "日本語" } }]);
    expect(core.takeFrames()).toEqual([
      { channel: 1, kind: "credit", bytes: at },
      { channel: 1, kind: "credit", bytes: bytes.length - at },
    ]);
  });

  test("missed が届いたら snapshot にし、それより前のイベントを捨てる", async () => {
    const { core, events, request } = await subscribe();
    core.deliver(
      reply(request, { channel: 1, seq: 10, terminals: [] }),
      data(
        1,
        notification("missed", { seq: 57, terminals: [T7] }) +
          event(57, "title", "t7", { title: "old" }) +
          event(58, "title", "t7", { title: "new" }),
      ),
    );
    expect(events.slice(1)).toEqual([
      { kind: "snapshot", terminals: [T7_READ] },
      { kind: "update", address: "t7", fields: { title: "new" } },
    ]);
  });

  test("文書が書き換わると、名前と、どのマシンの文書かが届く。snapshot に含まれる分は飛ばす", async () => {
    const { core, events, request } = await subscribe();
    const doc = (seq: number, fields: object) => notification("event", { seq, type: "doc", ...fields });
    core.deliver(
      data(1, doc(10, { data: { name: "herdr-app", version: 1 } })),
      reply(request, { channel: 1, seq: 10, terminals: [] }),
      data(
        1,
        doc(11, { data: { name: "herdr-app", version: 2 } }) +
          doc(12, { data: { name: "herdr-app", version: 7 }, machine: "rohan" }) +
          notification("missed", { seq: 20, terminals: [] }) +
          doc(20, { data: { name: "old", version: 1 } }) +
          doc(21, { data: { name: "other", version: 1 } }),
      ),
    );
    expect(events).toEqual([
      { kind: "snapshot", terminals: [] },
      { kind: "document", name: "herdr-app", machine: null },
      { kind: "document", name: "herdr-app", machine: "rohan" },
      { kind: "snapshot", terminals: [] },
      { kind: "document", name: "other", machine: null },
    ]);
  });

  test("文書を名指しして購読しない。端末の変化が届かなくなる", async () => {
    const { request } = await subscribe();
    expect(request.params).toEqual({});
  });

  test("一覧に関わらないイベントと、知らないイベントは飛ばす", async () => {
    const { core, events, request } = await subscribe();
    core.deliver(
      reply(request, { channel: 1, seq: 10, terminals: [] }),
      data(
        1,
        event(11, "keep", "t7", { keep: true }) +
          event(13, "later", "t7", 1) +
          `${JSON.stringify({ jsonrpc: "2.0", method: "later" })}\n` +
          event(14, "title", "t7", { title: "next" }),
      ),
    );
    expect(events.slice(1)).toEqual([{ kind: "update", address: "t7", fields: { title: "next" } }]);
  });

  test("受け手が接続を閉じたら、同じかたまりの残りのイベントを渡さず、CREDIT も送らない", async () => {
    const { core, connection } = await openConnection();
    const events: CoreEvent[] = [];
    const subscribing = connection.subscribe((event) => {
      events.push(event);
      if (event.kind === "update") connection.close();
    });
    core.deliver(reply(core.takeRequest(), { channel: 1, seq: 10, terminals: [] }));
    await subscribing;
    core.deliver(
      data(1, event(11, "title", "t7", { title: "a" }) + event(12, "title", "t7", { title: "b" })),
      data(1, event(13, "title", "t7", { title: "c" })),
    );
    expect(events.slice(1)).toEqual([{ kind: "update", address: "t7", fields: { title: "a" } }]);
    expect(core.takeFrames()).toEqual([]);
  });

  test("購読の返事より先にイベントの channel が閉じていたら、購読を断り、接続を閉じる", async () => {
    const { core, connection, subscribing, request } = await subscribe();
    core.deliver(encodeFrame({ channel: 1, kind: "close", reason: null }), reply(request, { channel: 1, seq: 10, terminals: [] }));
    await expect(subscribing).rejects.toBeInstanceOf(ProtocolError);
    expect(await connection.closed).toBeInstanceOf(ProtocolError);
  });

  test("イベントの channel だけが閉じたら、一覧が古いままにならないように接続を閉じる", async () => {
    const { core, connection, request } = await subscribe();
    core.deliver(reply(request, { channel: 1, seq: 10, terminals: [] }));
    core.deliver(encodeFrame({ channel: 1, kind: "close", reason: null }));
    expect(await connection.closed).toBeInstanceOf(ProtocolError);
    expect(core.closed).toBe(true);
  });
});
