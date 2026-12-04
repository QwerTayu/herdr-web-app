import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { encodeFrame } from "../protocol/index.ts";
import { type Browser, ENDINGS, type Ending, MAX_UNSENT_BYTES, pipe, type RemoteEvents } from "./pipe.ts";

const text = (value: string) => new TextEncoder().encode(value);
const untext = (bytes: ArrayBuffer | Uint8Array) => new TextDecoder().decode(bytes);
const buffer = (value: string): ArrayBuffer => Uint8Array.from(text(value)).buffer;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** 中身を取り出すのに時間がかかる Blob。 */
class SlowBlob extends Blob {
  override async arrayBuffer(): Promise<ArrayBuffer> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return super.arrayBuffer();
  }
}

class BrokenBlob extends Blob {
  override arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.reject(new Error("broken"));
  }
}

/** ブラウザとマシンの代わり。起きたことを、起きた順に `log` に書き留める。`gone` なら、ブラウザに送るのも閉じるのも例外になる。 */
function start({ reading = true, gone = false } = {}) {
  const log: string[] = [];
  const socket = new EventTarget();
  const browser: Browser = {
    addEventListener: socket.addEventListener.bind(socket),
    send(message) {
      if (!(message instanceof ArrayBuffer)) throw new Error("ArrayBuffer ではない");
      log.push(`browser< ${untext(message)}`);
      if (gone) throw new Error("gone");
    },
    close(code) {
      log.push(`browser closed ${code}`);
      if (gone) throw new Error("gone");
    },
  };
  let events: RemoteEvents | undefined;
  pipe(browser, (given) => {
    events = given;
    return () => log.push("remote hung up");
  });
  if (!events) throw new Error("マシンにつなぎ始めていない");
  const { opened, data, ended } = events;
  return {
    log,
    receive: (message: ArrayBuffer | Blob | string) =>
      socket.dispatchEvent(new MessageEvent("message", { data: message })),
    leave: () => socket.dispatchEvent(new Event("close")),
    opened: () =>
      opened((bytes, sent) => {
        log.push(bytes.length > 100 ? `remote< ${bytes.length} bytes` : `remote< ${untext(bytes)}`);
        if (reading) sent();
      }),
    data,
    ended: (ending: Ending) => ended(ending, "確かめ"),
  };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("ブラウザからマシンへ", () => {
  test("SSH が使えるまで取っておき、届いた順に送り、そのあとも順を保つ", async () => {
    const { log, opened, receive } = start();
    receive(buffer("1"));
    receive(buffer("2"));
    await settle();
    expect(log).toEqual([]);
    opened();
    receive(buffer("3"));
    await settle();
    expect(log).toEqual(["remote< 1", "remote< 2", "remote< 3"]);
  });

  test("ArrayBuffer・Blob・文字列が混ざっても、Blob を待つ間に SSH が使えるようになっても、順を保つ", async () => {
    const { log, opened, receive } = start();
    receive(new SlowBlob(["1"]));
    receive(buffer("2"));
    receive("3");
    receive(new Blob(["4"]));
    opened();
    receive(buffer("5"));
    await settle();
    expect(log).toEqual(["remote< 1", "remote< 2", "remote< 3", "remote< 4", "remote< 5"]);
  });

  test("閉じる前に届いたものは、送ってから切る", async () => {
    const { log, opened, receive, leave } = start();
    opened();
    receive(new SlowBlob(["last"]));
    leave();
    await settle();
    expect(log).toEqual(["remote< last", "remote hung up", "browser closed 1000"]);
  });

  test("中身を取り出せなければ 1011 で閉じる", async () => {
    const { log, opened, receive } = start();
    opened();
    receive(new BrokenBlob(["x"]));
    receive(buffer("after"));
    await settle();
    expect(log).toEqual(["remote hung up", "browser closed 1011"]);
  });
});

describe("溜めておく量の上限", () => {
  const half = () => new Uint8Array(MAX_UNSENT_BYTES / 2).buffer;

  test("SSH が使える前に上限を超えたら、何も送らずに 1011 で閉じる", async () => {
    const { log, opened, receive } = start();
    receive(half());
    receive(new Blob([half()]));
    await settle();
    expect(log).toEqual([]);
    receive(buffer("x"));
    opened();
    await settle();
    expect(log).toEqual(["remote hung up", "browser closed 1011"]);
  });

  test("マシンが読まずに上限を超えたら、1011 で閉じる", async () => {
    const { log, opened, receive } = start({ reading: false });
    opened();
    receive(half());
    receive(half());
    receive(buffer("x"));
    await settle();
    expect(log.slice(-2)).toEqual(["remote hung up", "browser closed 1011"]);
  });

  test("いちばん大きいフレームは、前に送ったものが残っていても 1 つ入る", async () => {
    const { log, opened, receive } = start({ reading: false });
    opened();
    receive(buffer("1"));
    const frame = encodeFrame({ channel: 1, kind: "data", data: new Uint8Array(16 * 1024 * 1024) });
    receive(frame.buffer);
    await settle();
    expect(log).toEqual(["remote< 1", `remote< ${frame.length} bytes`]);
  });

  test("送り終えた分は数えない", async () => {
    const { log, opened, receive } = start();
    opened();
    for (let i = 0; i < 4; i++) {
      receive(half());
      await settle();
    }
    expect(log).toEqual(Array(4).fill(`remote< ${MAX_UNSENT_BYTES / 2} bytes`));
  });
});

describe("ブラウザから何も届かないとき", () => {
  const MINUTE = 60_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("3 分で、いなくなったとみなして切る。マシンから届くものは数えない", async () => {
    const { log, opened, data } = start();
    opened();
    await vi.advanceTimersByTimeAsync(2.9 * MINUTE);
    data(text("output"));
    expect(log).toEqual(["browser< output"]);
    await vi.advanceTimersByTimeAsync(0.1 * MINUTE);
    expect(log).toEqual(["browser< output", "remote hung up", "browser closed 1000"]);
  });

  test("裏に回ったタブのように 1 分ごとに届けば、切らない", async () => {
    const { log, opened, receive } = start();
    opened();
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      receive(buffer("ping"));
    }
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(log).toEqual(Array(10).fill("remote< ping"));
  });

  test("終わったあとは、遅れて何かが届いても、タイマーを残さない", async () => {
    const { opened, ended, receive } = start();
    opened();
    receive(buffer("1"));
    ended("ended");
    receive(buffer("late"));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("マシンからブラウザへ", () => {
  test("大きなバッファの一部として届いても、その部分だけを送る", () => {
    const { log, opened, data } = start();
    opened();
    data(text("xxhelloxx").subarray(2, 7));
    expect(log).toEqual(["browser< hello"]);
  });
});

describe("終わり方", () => {
  test.each<[Ending, number]>([
    ["ended", 1000],
    ["hostKeyMismatch", 4001],
    ["loginRefused", 4002],
    ["unreachable", 4003],
    ["failed", 1011],
  ])("%s はコード %i で閉じる", (ending, code) => {
    const { log, ended } = start();
    ended(ending);
    expect(log).toEqual(["remote hung up", `browser closed ${code}`]);
  });

  test("理由は、WebSocket で送れる 123 バイトに収まる", () => {
    for (const { reason } of Object.values(ENDINGS)) expect(text(reason).length).toBeLessThanOrEqual(123);
  });

  test("ブラウザに送るのも閉じるのも例外になったら、ブラウザが閉じたとみなし、SSH の側に例外を出さずに切る", () => {
    const { log, opened, data } = start({ gone: true });
    opened();
    data(text("1"));
    data(text("2"));
    expect(log).toEqual(["browser< 1", "remote hung up", "browser closed 1000"]);
  });

  test("マシンが終わったあとにブラウザも閉じたとき、どちらも 1 度だけ閉じる", async () => {
    const { log, opened, data, ended, receive, leave } = start();
    opened();
    ended("ended");
    leave();
    receive(buffer("late"));
    data(text("late"));
    ended("failed");
    await settle();
    expect(log).toEqual(["remote hung up", "browser closed 1000"]);
  });

  test("つなぎかけでブラウザが閉じたら切り、そのあと SSH が使えるようになっても何もしない", async () => {
    const { log, opened, data, ended, receive, leave } = start();
    receive(buffer("hello"));
    leave();
    await settle();
    expect(log).toEqual(["remote hung up", "browser closed 1000"]);
    opened();
    data(text("late"));
    ended("failed");
    await settle();
    expect(log).toEqual(["remote hung up", "browser closed 1000"]);
  });
});
