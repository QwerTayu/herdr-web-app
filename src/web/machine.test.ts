import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Barred } from "./hub.ts";
import { Machine } from "./machine.ts";
import { FakeHub, settle, terminal } from "./test/fake-hub.ts";

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;

let hub: FakeHub;
let machines: Machine[];
let barred: Barred[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(1);
  hub = new FakeHub();
  machines = [];
  barred = [];
  vi.stubGlobal("document", { visibilityState: "visible" });
});

afterEach(() => {
  for (const machine of machines) machine.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function start(name = "box"): Machine {
  const machine = new Machine(name, (why) => barred.push(why));
  machines.push(machine);
  return machine;
}

async function startOnline(name = "box"): Promise<Machine> {
  const machine = start(name);
  hub.latest.open();
  await settle();
  expect(machine.state.get().kind).toBe("online");
  return machine;
}

/** 次の WebSocket が作られるまでの時間。 */
async function timeToNextSocket(): Promise<number> {
  const before = hub.sockets.length;
  const from = Date.now();
  while (hub.sockets.length === before) {
    if (Date.now() - from > HOUR) throw new Error("1 時間待っても、つなぎ直さない");
    await vi.advanceTimersByTimeAsync(100);
  }
  return Date.now() - from;
}

describe("つながっている間", () => {
  test("一覧は、core で変わるとすぐに変わる", async () => {
    hub.terminals = [terminal("t1")];
    const machine = await startOnline();
    expect(machine.terminals.get()).toEqual([terminal("t1")]);
    hub.latest.event("created", "t2", terminal("t2"));
    hub.latest.event("title", "t1", { title: "vim" });
    hub.latest.event("removed", "t2", {});
    expect(machine.terminals.get()).toEqual([terminal("t1", { title: "vim" })]);
  });

  test("自分から端末につながない", async () => {
    hub.terminals = [terminal("t1")];
    await startOnline();
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    expect(hub.latest.attaches).toEqual([]);
  });

  test("30 秒ごとに server.status を送り、答えがある限り切らない", async () => {
    const machine = await startOnline();
    await vi.advanceTimersByTimeAsync(10 * 60 * SECOND);
    expect(hub.latest.calls.filter((method) => method === "server.status")).toHaveLength(20);
    expect(hub.sockets).toHaveLength(1);
    expect(machine.state.get().kind).toBe("online");
  });

  test("何も届かなくなったら、開いたままに見えても見切りを付けてつなぎ直す", async () => {
    const machine = await startOnline();
    hub.silent = true;
    const [dead] = hub.sockets;
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    expect(machine.state.get().kind).toBe("online");
    await vi.advanceTimersByTimeAsync(15 * SECOND);
    expect(dead?.closedByPage).toBe(true);
    expect(hub.sockets.length).toBeGreaterThan(1);
  });
});

describe("切れたとき", () => {
  test.each([1000, 1006, 1011, 4003])("コード %i なら、待ってからつなぎ直し、一覧を取り直す", async (code) => {
    hub.terminals = [terminal("t1")];
    const machine = await startOnline();
    const before = Date.now();
    hub.latest.drop(code);
    await settle();
    expect(machine.state.get()).toEqual({
      kind: "waiting",
      retryAt: before + 1 * SECOND,
      reason: code === 4003 ? "unreachable" : "dropped",
    });
    expect(machine.terminals.get()).toEqual([terminal("t1")]);

    hub.terminals = [terminal("t2")];
    expect(await timeToNextSocket()).toBe(1 * SECOND);
    hub.latest.open();
    await settle();
    expect(machine.state.get().kind).toBe("online");
    expect(machine.terminals.get()).toEqual([terminal("t2")]);
  });

  test("失敗が続くと倍に延び、30 秒で止まる。待つ時間は半分までばらける", async () => {
    start();
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      hub.latest.drop();
      waits.push(await timeToNextSocket());
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 30, 30, 30].map((seconds) => seconds * SECOND));

    vi.spyOn(Math, "random").mockReturnValue(0);
    hub.latest.drop();
    expect(await timeToNextSocket()).toBe(15 * SECOND);
  });

  test("すぐ切れる接続が続いても間隔は延び、30 秒続いた接続のあとは、また短くなる", async () => {
    start();
    const waits: number[] = [];
    for (const seconds of [1, 1, 1, 31]) {
      hub.latest.open();
      await vi.advanceTimersByTimeAsync(seconds * SECOND);
      hub.latest.drop();
      waits.push(await timeToNextSocket());
    }
    expect(waits).toEqual([1, 2, 4, 1].map((seconds) => seconds * SECOND));
  });

  test("hello に答えないままなら、20 秒あまりで見切りを付ける", async () => {
    hub.silent = true;
    const machine = start();
    hub.latest.open();
    await vi.advanceTimersByTimeAsync(15 * SECOND);
    expect(machine.state.get().kind).toBe("connecting");
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(hub.sockets[0]?.closedByPage).toBe(true);
    expect(hub.sockets.length).toBeGreaterThan(1);
  });

  test("前の WebSocket から遅れて届いたものは、今の接続に関わらない", async () => {
    const machine = await startOnline();
    const [old] = hub.sockets;
    hub.silent = true;
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    hub.silent = false;
    hub.terminals = [terminal("t2")];
    if (machine.state.get().kind === "waiting") await timeToNextSocket();
    hub.latest.open();
    await settle();

    old?.event("created", "t9", terminal("t9"));
    old?.drop(4001);
    await settle();
    expect(machine.state.get().kind).toBe("online");
    expect(machine.terminals.get()).toEqual([terminal("t2")]);
  });

  test("1 台が届かなくても、もう 1 台は使い続けられる", async () => {
    const box = await startOnline("box");
    const [boxSocket] = hub.sockets;
    const asleep = start("asleep");
    for (let i = 0; i < 5; i++) {
      hub.latest.open();
      hub.latest.drop(4003);
      await timeToNextSocket();
    }
    expect(asleep.state.get().kind).not.toBe("online");
    expect(box.state.get().kind).toBe("online");
    expect(boxSocket?.closedByPage).toBe(false);
  });
});

describe("つなぎ直さない失敗", () => {
  test.each([
    [4001, "hostKeyMismatch"],
    [4002, "loginRefused"],
    [4004, "misconfigured"],
  ])("コード %i では、待っても、画面が長く隠れてから戻っても、つなぎ直さない。人が選べばつなぐ", async (code, reason) => {
    const machine = start();
    hub.latest.open();
    hub.latest.drop(code);
    await settle();
    expect(machine.state.get()).toEqual({ kind: "stopped", reason });
    machine.pause("hidden");
    machine.wake();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(hub.sockets).toHaveLength(1);

    machine.retry();
    hub.latest.open();
    await settle();
    expect(machine.state.get().kind).toBe("online");
  });

  test.each([
    ["401", { ok: false, status: 401 }, "signInNeeded"],
    ["403", { ok: false, status: 403 }, "signInNeeded"],
    ["ログインの画面への転送", { ok: false, status: 0, type: "opaqueredirect" as const }, "signInNeeded"],
    ["登録がないときの 403", { ok: false, status: 403, json: async () => ({ reason: "register" }) }, "registrationNeeded"],
    ["ほかのわけの 403", { ok: false, status: 403, json: async () => ({ reason: "foreignPage" }) }, "signInNeeded"],
    ["設定の間違いの 500", { ok: false, status: 500, json: async () => ({ reason: "misconfigured", problem: "" }) }, "misconfigured"],
  ])("開く前に断られ、/api/machines が %s なら、そう知らせて、つなぎ直さない", async (_, response, kind) => {
    hub.machines = async () => response;
    start();
    hub.latest.drop();
    await settle();
    expect(barred).toMatchObject([{ kind }]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(hub.sockets).toHaveLength(1);
  });

  test.each([
    ["ふつうに答えるなら", async () => ({ ok: true, status: 200, json: async () => ({ machines: ["box"] }) })],
    ["Hub が失敗したなら", async () => ({ ok: false, status: 500 })],
    ["Hub に届かないなら", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("開く前に断られても、/api/machines が%s、つなぎ直す", async (_, reply) => {
    hub.machines = reply;
    const machine = start();
    hub.latest.drop();
    await settle();
    expect(machine.state.get().kind).toBe("waiting");
    expect(barred).toEqual([]);
    expect(await timeToNextSocket()).toBe(1 * SECOND);
  });

  test("core が話し方を知らないなら、つなぎ直さない", async () => {
    hub.refuseHello = "unsupported_generation";
    const machine = start();
    hub.latest.open();
    await settle();
    expect(machine.state.get()).toEqual({ kind: "stopped", reason: "unsupportedCore" });
  });
});

describe("画面に戻ったとき、ネットワークが戻ったとき", () => {
  test("待っている途中なら、すぐにつなぐ", async () => {
    const machine = start();
    for (let i = 0; i < 6; i++) {
      hub.latest.drop();
      await timeToNextSocket();
    }
    hub.latest.drop();
    await settle();
    const before = hub.sockets.length;
    machine.wake();
    machine.wake();
    expect(hub.sockets).toHaveLength(before + 1);
  });

  test("通じている接続は、そのまま使う", async () => {
    const machine = await startOnline();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    machine.wake();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(hub.sockets).toHaveLength(1);
    expect(hub.latest.calls).toContain("server.status");
  });

  test("開いたままに見える接続が答えなければ、数秒でつなぎ直す", async () => {
    const machine = await startOnline();
    hub.silent = true;
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    machine.wake();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(hub.sockets).toHaveLength(2);
    expect(hub.sockets[0]?.closedByPage).toBe(true);
  });

  describe("大きなファイルを 1 度に送っていて、返事が来ない間は", () => {
    /** core の先のマシンの端末に送り始め、core はまだ読み終えていない。 */
    async function startPutting(): Promise<Machine> {
      const machine = await startOnline();
      const state = machine.state.get();
      if (state.kind !== "online") throw new Error("つながっていない");
      const signal = { aborted: false };
      const file = { terminal: "box2/t1", name: "a", bytes: new Uint8Array(9), signal, onProgress() {}, onStep() {} };
      hub.silent = true;
      state.connection.put(file).catch(() => {});
      return machine;
    }

    test("画面に戻っても、数秒で切れたとみなさない", async () => {
      const machine = await startPutting();
      await vi.advanceTimersByTimeAsync(5 * SECOND);
      machine.wake();
      await vi.advanceTimersByTimeAsync(5 * SECOND);
      hub.latest.heartbeat();
      await vi.advanceTimersByTimeAsync(40 * SECOND);
      expect(hub.sockets).toHaveLength(1);
    });

    test("core からの合図も 45 秒来なければ、切れたとみなす", async () => {
      const machine = await startPutting();
      machine.wake();
      await vi.advanceTimersByTimeAsync(51 * SECOND);
      expect(hub.sockets).toHaveLength(2);
    });
  });

  test("長く止まっていたページの接続は、確かめずにつなぎ直す", async () => {
    const machine = await startOnline();
    // 止まっている間は、時計だけが進み、タイマーは動かない。
    vi.setSystemTime(Date.now() + 10 * 60 * SECOND);
    machine.wake();
    expect(hub.sockets).toHaveLength(2);
  });

  test("止まる前に始めた接続は、待たずにやり直す", async () => {
    const machine = start();
    vi.setSystemTime(Date.now() + 10 * 60 * SECOND);
    machine.wake();
    expect(hub.sockets).toHaveLength(2);
    hub.latest.open();
    await settle();
    expect(machine.state.get().kind).toBe("online");
  });
});
