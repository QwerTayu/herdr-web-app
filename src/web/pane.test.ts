import type { Terminal as Xterm } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Machine } from "./machine.ts";
import { Pane } from "./pane.ts";
import { Screen, type ScreenInput } from "./screen.ts";
import { type Attach, FakeHub, type FakeSocket, settle, terminal } from "./test/fake-hub.ts";

// 画面は本物の xterm で、DOM に置かずに使う。大きさと打鍵は、ブラウザの代わりにテストが伝える。
const created: Xterm[] = vi.hoisted(() => []);
vi.mock("@xterm/xterm", async (importOriginal) => {
  const original = await importOriginal<typeof import("@xterm/xterm")>();
  return {
    Terminal: class extends original.Terminal {
      constructor(options: ConstructorParameters<typeof original.Terminal>[0]) {
        super(options);
        created.push(this);
      }
    },
  };
});

const PHONE = { cols: 45, rows: 30 };
const WIDE = { cols: 120, rows: 40 };
const SOMEONE_ELSES = { cols: 200, rows: 60 };

let hub: FakeHub;
let machine: Machine;
let pane: Pane;
let browser: ScreenInput;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { visibilityState: "visible" });
  hub = new FakeHub();
  hub.terminals = [terminal("t1"), terminal("t2"), terminal("t3")];
  machine = new Machine("box", () => {});
  hub.latest.open();
  await settle();
  pane = new Pane((input) => {
    browser = input;
    return new Screen(input);
  });
});

afterEach(() => {
  pane.close();
  machine.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 遡れる行も含めた、画面の文字。 */
function shown(): string {
  const buffer = created.at(-1)?.buffer.active;
  const lines = Array.from({ length: buffer?.length ?? 0 }, (_, i) => buffer?.getLine(i)?.translateToString(true) ?? "");
  return lines.join("\n").trimEnd();
}

const attachTo = (socket: FakeSocket, address: string): Attach => {
  const attach = socket.attaches.findLast((attach) => attach.terminal === address);
  if (!attach) throw new Error(`${address} につないでいない`);
  return attach;
};

/** 端末を選び、core が認めて、最初の画面が届いたところ。 */
async function openT1(size = PHONE) {
  browser.fitted(size);
  pane.open({ machine, address: "t1" });
  const { accept, channel } = attachTo(hub.latest, "t1");
  accept();
  hub.latest.data(channel, "$ ");
  await settle();
  return { socket: hub.latest, channel };
}

async function reconnect(): Promise<FakeSocket> {
  const before = hub.latest;
  before.drop();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(hub.latest).not.toBe(before);
  hub.latest.open();
  await settle();
  return hub.latest;
}

const resizes = (socket: FakeSocket, channel: number) =>
  socket.frames.filter((frame) => frame.channel === channel && frame.kind === "resize");

describe("つなぐ", () => {
  test("選んだ端末に、画面に入る大きさでつなぐ。大きさがわかるまでは待つ", async () => {
    pane.open({ machine, address: "t1" });
    expect(hub.latest.attaches).toEqual([]);
    expect(pane.state.get().kind).toBe("opening");
    browser.fitted(PHONE);
    expect(hub.latest.attaches).toMatchObject([{ terminal: "t1", ...PHONE, resumed: false }]);

    const { accept, channel } = attachTo(hub.latest, "t1");
    accept();
    hub.latest.data(channel, "hello");
    await settle();
    expect(shown()).toBe("hello");
    expect(pane.state.get()).toMatchObject({ kind: "open", fitted: true });
  });

  test("同じ端末をもう 1 度選んでも、つなぎ直さない", async () => {
    const { socket } = await openT1();
    pane.open({ machine, address: "t1" });
    expect(socket.attaches).toHaveLength(1);
  });

  test("CREDIT は、xterm が書き終えた分だけ返す", async () => {
    const { socket, channel } = await openT1();
    const before = socket.credit(channel);
    socket.data(channel, "x".repeat(1000));
    expect(socket.credit(channel)).toBe(before);
    await settle();
    expect(socket.credit(channel)).toBe(before + 1000);
  });

  test("core が断ったら、そのわけを伝える。端末が戻ってきたら開く", async () => {
    browser.fitted(PHONE);
    pane.open({ machine, address: "t1" });
    attachTo(hub.latest, "t1").refuse("finished");
    await settle();
    expect(pane.state.get()).toMatchObject({ kind: "refused", error: { kind: "finished" } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hub.latest.attaches).toHaveLength(1);

    hub.latest.event("restarted", "t1", terminal("t1"));
    expect(hub.latest.attaches).toHaveLength(2);
  });

  describe("core が、今はつなげないと断ったら", () => {
    beforeEach(async () => {
      browser.fitted(PHONE);
      pane.open({ machine, address: "t1" });
      attachTo(hub.latest, "t1").refuse("unavailable");
      await settle();
    });

    // core の先のマシンに届くようになっても、端末が前のままなら、core は何も知らせてこない。
    test("間を延ばしながら、つながるまで試し続ける", async () => {
      const socket = hub.latest;
      const times: number[] = [Date.now()];
      for (let second = 0; second < 600; second++) {
        await vi.advanceTimersByTimeAsync(1_000);
        socket.heartbeat();
        if (socket.attaches.length === times.length) continue;
        times.push(Date.now());
        expect(pane.state.get()).toMatchObject({ kind: "unavailable", target: { address: "t1" } });
        attachTo(socket, "t1").refuse("unavailable");
      }
      const waits = times.slice(1).map((time, i) => time - (times[i] ?? 0));
      expect(waits[0]).toBeLessThanOrEqual(2_000);
      expect(waits.at(-1)).toBeGreaterThanOrEqual(15_000);
      expect(waits.at(-1)).toBeLessThanOrEqual(31_000);
      expect(socket.attaches.slice(1).every(({ resumed }) => resumed)).toBe(true);

      await vi.advanceTimersByTimeAsync(31_000);
      attachTo(socket, "t1").accept(SOMEONE_ELSES);
      await settle();
      expect(pane.state.get()).toMatchObject({ kind: "open", fitted: false });
    });

    test("別の端末を選んだら、もう試さない", async () => {
      pane.open({ machine, address: "t2" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(hub.latest.attaches.map((attach) => attach.terminal)).toEqual(["t1", "t2"]);
    });
  });

  test("プログラムが終わったら、最後の画面を残して、わけを伝える", async () => {
    const { socket, channel } = await openT1();
    socket.data(channel, "bye");
    socket.end(channel, { reason: "exited", exitCode: 3, signal: null });
    await settle();
    expect(pane.state.get()).toMatchObject({ kind: "ended", reason: { exitCode: 3 } });
    expect(shown()).toBe("$ bye");
    browser.typed("x");
    expect(socket.typed(channel)).toBe("");
  });
});

describe("つないだ返事と同じかたまりで", () => {
  /** 返事のすぐあとに `next` が届いてから、画面が返事を読む。 */
  async function openWith(next: (socket: FakeSocket, channel: number) => void) {
    browser.fitted(PHONE);
    pane.open({ machine, address: "t1" });
    const socket = hub.latest;
    const { accept, channel } = attachTo(socket, "t1");
    accept();
    next(socket, channel);
    await settle();
    return { socket, channel };
  }

  test("プログラムの終わりが届いたら、最後の画面を残して、わけを伝える", async () => {
    await openWith((socket, channel) => {
      socket.data(channel, "bye");
      socket.end(channel, { reason: "exited", exitCode: 0, signal: null });
    });
    expect(pane.state.get()).toMatchObject({ kind: "ended", reason: { exitCode: 0 } });
    expect(shown()).toBe("bye");
  });

  test("core が中継をやめたら、少し待ってつなぎ直す", async () => {
    const { socket } = await openWith((socket, channel) => socket.end(channel, null));
    expect(pane.state.get().kind).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1_000);
    attachTo(socket, "t1").accept();
    await settle();
    expect(socket.attaches).toHaveLength(2);
    expect(pane.state.get().kind).toBe("open");
  });

  test("ほかの画面が操作したと届いたら、その大きさで写し、そう伝える", async () => {
    await openWith((socket) => socket.event("size", "t1", SOMEONE_ELSES));
    expect(created.at(-1)).toMatchObject(SOMEONE_ELSES);
    expect(pane.state.get()).toMatchObject({ kind: "open", fitted: false });
  });

  test("接続が切れたら、同じ端末につなぎ直す", async () => {
    await openWith((socket) => socket.drop());
    expect(pane.state.get().kind).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1_000);
    hub.latest.open();
    await settle();
    expect(hub.latest.attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
  });
});

describe("端末を切り替える", () => {
  test("前の端末から離れ、前の画面は残らない", async () => {
    const { socket, channel } = await openT1();
    pane.open({ machine, address: "t2" });
    expect(socket.frames).toContainEqual({ channel, kind: "close", reason: null });
    await settle();
    expect(shown()).toBe("");
  });

  test("前の端末から遅れて届いたデータと終わりは、今の画面に関わらない", async () => {
    const { socket, channel } = await openT1();
    pane.open({ machine, address: "t2" });
    const second = attachTo(socket, "t2");
    second.accept();
    socket.data(second.channel, "second");
    socket.data(channel, "STALE");
    await settle();
    socket.end(channel, null);
    await settle();
    expect(shown()).toBe("second");
    expect(pane.state.get()).toMatchObject({ kind: "open", target: { address: "t2" } });
  });

  test("前の端末の、まだ書き終えていないデータへの応答を、今の端末に送らない", async () => {
    const { socket, channel } = await openT1();
    socket.data(channel, "\x1b[c");
    pane.open({ machine, address: "t2" });
    const second = attachTo(socket, "t2");
    second.accept();
    await settle();
    expect(socket.frames.filter((frame) => frame.channel === second.channel && frame.kind !== "credit")).toEqual([]);

    socket.data(second.channel, "\x1b[c");
    await settle();
    expect(socket.frames).toContainEqual({
      channel: second.channel,
      kind: "automaticInput",
      data: new TextEncoder().encode("\x1b[?1;2c"),
    });
  });

  test("続けて切り替えると、返事の順にかかわらず、最後に選んだ端末になる", async () => {
    browser.fitted(PHONE);
    for (const address of ["t1", "t2", "t3"]) pane.open({ machine, address });
    const socket = hub.latest;
    for (const address of ["t3", "t1", "t2"]) {
      const { accept, channel } = attachTo(socket, address);
      accept();
      socket.data(channel, `I am ${address}`);
    }
    await settle();
    expect(shown()).toBe("I am t3");
    expect(pane.state.get()).toMatchObject({ kind: "open", target: { address: "t3" } });
    const closed = socket.frames.filter(({ kind }) => kind === "close").map(({ channel }) => channel);
    expect(closed.sort()).toEqual([attachTo(socket, "t1").channel, attachTo(socket, "t2").channel]);

    browser.typed("x");
    expect(socket.typed(attachTo(socket, "t3").channel)).toBe("x");
  });

  test("一覧に戻ると、端末から離れ、つなぎ直しもしない", async () => {
    const { socket, channel } = await openT1();
    pane.close();
    expect(socket.frames).toContainEqual({ channel, kind: "close", reason: null });
    expect((await reconnect()).attaches).toEqual([]);
  });
});

describe("切れたとき", () => {
  test("切れる前の画面を見せたまま、同じ端末に resumed でつなぎ直す。画面も遡れる行も二重にならない", async () => {
    const { socket, channel } = await openT1();
    const history = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\r\n");
    socket.data(channel, history);
    await settle();
    const before = shown();
    socket.drop();
    await settle();
    expect(pane.state.get()).toMatchObject({ kind: "reconnecting", target: { address: "t1" } });
    expect(shown()).toBe(before);

    const next = await reconnect();
    expect(next.attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
    expect(shown()).toBe(before);
    const again = attachTo(next, "t1");
    again.accept();
    next.data(again.channel, `$ ${history}`);
    await settle();
    expect(shown()).toBe(before);
    expect(pane.state.get().kind).toBe("open");
  });

  test("通じなくなった WebSocket が閉じなくても、見切りを付けて同じ端末につなぎ直す", async () => {
    const { socket } = await openT1();
    hub.silent = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hub.latest).not.toBe(socket);
    expect(pane.state.get().kind).toBe("reconnecting");

    hub.silent = false;
    hub.latest.open();
    await settle();
    expect(hub.latest.attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
  });

  test("人が操作するまで、端末の大きさを変えるものを送らない", async () => {
    await openT1();
    browser.focused(true);
    const next = await reconnect();
    const again = attachTo(next, "t1");
    again.accept(SOMEONE_ELSES);
    next.data(again.channel, "$ ");
    browser.fitted(WIDE);
    await settle();
    expect(next.frames.filter((frame) => frame.channel === again.channel && frame.kind !== "credit")).toEqual([]);
  });

  test.each([
    ["切れている間に端末を押したら", false],
    ["切れる前から端末にフォーカスがあったら", true],
  ])("%s、つながって最初に打ったときに、フォーカスを先に伝える", async (_, before) => {
    const { socket } = await openT1();
    if (before) browser.focused(true);
    socket.drop();
    await settle();
    if (!before) browser.focused(true);
    const next = await reconnect();
    const { accept, channel } = attachTo(next, "t1");
    accept();
    await settle();
    const sent = () => next.frames.filter((frame) => frame.channel === channel && frame.kind !== "credit");
    expect(sent()).toEqual([]);

    browser.typed("l");
    browser.typed("s");
    expect(sent()).toEqual([
      { channel, kind: "focus", focused: true },
      { channel, kind: "data", data: new TextEncoder().encode("l") },
      { channel, kind: "data", data: new TextEncoder().encode("s") },
    ]);
  });

  test("切れている間に打ったものを、つながってから送らない", async () => {
    const { socket } = await openT1();
    socket.drop();
    await settle();
    browser.typed("rm -rf x\r");
    const next = await reconnect();
    const again = attachTo(next, "t1");
    again.accept();
    await settle();
    expect(next.typed(again.channel)).toBe("");
  });

  test("貼り付けを送れたかどうかを返す。送れなかったものを、つながってから送らない", async () => {
    const { socket, channel } = await openT1();
    expect(pane.paste("one")).toBe(true);
    expect(socket.typed(channel)).toBe("one");
    socket.drop();
    await settle();
    expect(pane.paste("two")).toBe(false);

    const next = await reconnect();
    expect(pane.paste("three")).toBe(false);
    const again = attachTo(next, "t1");
    again.accept();
    await settle();
    expect(next.typed(again.channel)).toBe("");
  });

  test("接続はそのままで core が中継だけをやめたら、少し待ってつなぎ直す", async () => {
    const { socket, channel } = await openT1();
    socket.end(channel, null);
    await settle();
    expect(socket.attaches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.attaches).toMatchObject([{ resumed: false }, { terminal: "t1", resumed: true }]);
  });
});

describe("選んでから、つながるまで", () => {
  beforeEach(() => browser.fitted(PHONE));

  /** 切れている間に選び、`ms` のあとにマシンがつながった。 */
  async function openAfter(ms: number): Promise<FakeSocket> {
    hub.latest.drop(4003);
    await settle();
    pane.open({ machine, address: "t1" });
    await vi.advanceTimersByTimeAsync(ms);
    hub.latest.open();
    await settle();
    return hub.latest;
  }

  test("すぐにつながれば、選んだことを人の操作として伝える", async () => {
    expect((await openAfter(1_000)).attaches).toMatchObject([{ terminal: "t1", resumed: false }]);
  });

  // ここから下は、つながったときには同じ端末をほかの画面で使っているかもしれない。
  test("眠っていたマシンがあとで起きても、人の操作に数えない", async () => {
    expect((await openAfter(10_000)).attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
  });

  test("つながる前にページを見るのをやめたら、人の操作に数えない", async () => {
    vi.stubGlobal("document", { visibilityState: "hidden" });
    expect((await openAfter(1_000)).attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
  });

  test("返事が来る前に切れたら、すぐにつなぎ直しても、人の操作に数えない", async () => {
    pane.open({ machine, address: "t1" });
    expect(hub.latest.attaches).toMatchObject([{ resumed: false }]);
    expect((await reconnect()).attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
  });

  test("断られたら、すぐに端末が戻ってきても、人の操作に数えない", async () => {
    pane.open({ machine, address: "t1" });
    attachTo(hub.latest, "t1").refuse("unavailable");
    await settle();
    hub.latest.event("restarted", "t1", terminal("t1"));
    expect(hub.latest.attaches).toMatchObject([{ resumed: false }, { terminal: "t1", resumed: true }]);
  });
});

describe("端末の大きさ", () => {
  test("画面の大きさが変わったら伝え、core が決めた大きさで写す", async () => {
    const { socket, channel } = await openT1();
    browser.fitted(WIDE);
    expect(resizes(socket, channel)).toEqual([{ channel, kind: "resize", ...WIDE }]);
    expect(created.at(-1)).toMatchObject(PHONE);
    socket.event("size", "t1", WIDE);
    await settle();
    expect(created.at(-1)).toMatchObject(WIDE);
  });

  test("返事を待つ間に何度も変わったら、最後の大きさになる", async () => {
    const { socket, channel } = await openT1();
    browser.fitted(WIDE);
    browser.fitted({ cols: 60, rows: 20 });
    browser.fitted({ cols: 70, rows: 25 });
    socket.event("size", "t1", WIDE);
    expect(resizes(socket, channel).at(-1)).toMatchObject({ cols: 70, rows: 25 });
  });

  test("ほかの画面が操作したら、その大きさで写し、こちらの大きさは押しつけない", async () => {
    const { socket, channel } = await openT1();
    socket.event("size", "t1", SOMEONE_ELSES);
    await settle();
    expect(created.at(-1)).toMatchObject(SOMEONE_ELSES);
    expect(pane.state.get()).toMatchObject({ kind: "open", fitted: false });
    browser.fitted(WIDE);
    expect(resizes(socket, channel)).toEqual([]);

    browser.typed("l");
    const sent = socket.frames.filter((frame) => frame.channel === channel && frame.kind !== "credit");
    expect(sent).toEqual([
      { channel, kind: "resize", ...WIDE },
      { channel, kind: "data", data: new TextEncoder().encode("l") },
    ]);
  });

  test("人が頼めば、打たなくても、この画面の大きさにする", async () => {
    const { socket, channel } = await openT1();
    socket.event("size", "t1", SOMEONE_ELSES);
    pane.takeSize();
    expect(resizes(socket, channel)).toEqual([{ channel, kind: "resize", ...PHONE }]);
  });

  test("ほかの端末の大きさが変わっても、関わらない", async () => {
    await openT1();
    hub.latest.event("size", "t2", SOMEONE_ELSES);
    await settle();
    expect(created.at(-1)).toMatchObject(PHONE);
  });
});

describe("打つ", () => {
  const APPLICATION_CURSOR = "\x1b[?1h";
  const BRACKETED_PASTE = "\x1b[?2004h";

  async function typedAfter(mode: string, act: () => void): Promise<string> {
    const { socket, channel } = await openT1();
    socket.data(channel, mode);
    await settle();
    act();
    return socket.typed(channel);
  }

  test("日本語は、決めた文字が 1 度だけ届く", async () => {
    expect(await typedAfter("", () => browser.typed("日本語"))).toBe("日本語");
  });

  test.each([
    ["esc", "\x1b", "\x1b"],
    ["tab", "\t", "\t"],
    ["up", "\x1b[A", "\x1bOA"],
    ["down", "\x1b[B", "\x1bOB"],
    ["right", "\x1b[C", "\x1bOC"],
    ["left", "\x1b[D", "\x1bOD"],
  ] as const)("帯の %s。矢印は、プログラムが頼んだ形で送る", async (key, normal, application) => {
    expect(await typedAfter("", () => pane.press(key))).toBe(normal);
    pane.close();
    expect(await typedAfter(APPLICATION_CURSOR, () => pane.press(key))).toBe(application);
  });

  test("Ctrl は、次に打った 1 文字にだけ付く", async () => {
    const typed = await typedAfter("", () => {
      pane.toggleCtrl();
      expect(pane.ctrl.get()).toBe(true);
      browser.typed("r");
      expect(pane.ctrl.get()).toBe(false);
      browser.typed("r");
    });
    expect(typed).toBe("\x12r");
  });

  test.each([
    ["大文字", "C", "\x03"],
    ["[ は Esc", "[", "\x1b"],
    ["空白は NUL", " ", "\0"],
    ["/ は Ctrl+_ と同じ", "/", "\x1f"],
    ["- も Ctrl+_ と同じ", "-", "\x1f"],
    ["Ctrl と合わせられない文字は、そのまま", "あ", "あ"],
    ["Enter は、そのまま", "\r", "\r"],
  ])("Ctrl のあとの%s", async (_, text, expected) => {
    const typed = await typedAfter("", () => {
      pane.toggleCtrl();
      browser.typed(text);
      browser.typed("c");
    });
    expect(typed).toBe(`${expected}c`);
  });

  test("Ctrl は、次に押した矢印にも付く。もう 1 度押すと外れる", async () => {
    const typed = await typedAfter(APPLICATION_CURSOR, () => {
      pane.toggleCtrl();
      pane.press("left");
      pane.press("left");
      pane.toggleCtrl();
      pane.toggleCtrl();
      browser.typed("c");
    });
    expect(typed).toBe("\x1b[1;5D\x1bODc");
  });

  test("Ctrl のあとに端末を触っても（マウスの報告）、Ctrl は次の文字に付く", async () => {
    const typed = await typedAfter("", () => {
      pane.toggleCtrl();
      browser.typed("\x1b[<0;5;5M");
      browser.typed("c");
    });
    expect(typed).toBe("\x1b[<0;5;5M\x03");
  });

  test("Ctrl+C を 1 度に押す。あとに Ctrl は残らない", async () => {
    const typed = await typedAfter("", () => {
      pane.pressControl("c");
      browser.typed("c");
    });
    expect(typed).toBe("\x03c");
  });

  test("貼り付けは、プログラムが頼んだときだけ印で囲む", async () => {
    const paste = () => pane.paste("one\ntwo\r\nthree");
    expect(await typedAfter("", paste)).toBe("one\rtwo\rthree");
    pane.close();
    expect(await typedAfter(BRACKETED_PASTE, paste)).toBe("\x1b[200~one\rtwo\rthree\x1b[201~");
  });

  test("貼り付けた文字の中から、囲みを終わらせられない。Ctrl も付かない", async () => {
    const typed = await typedAfter(BRACKETED_PASTE, () => {
      pane.toggleCtrl();
      pane.paste("a\x1b[201~rm -rf /\r");
      pane.paste("c");
    });
    expect(typed).toBe("\x1b[200~a[201~rm -rf /\r\x1b[201~\x1b[200~c\x1b[201~");
  });

  test("フォーカスは、プログラムの頼みにかかわらず FOCUS で伝える", async () => {
    const { socket, channel } = await openT1();
    browser.focused(true);
    browser.focused(false);
    expect(socket.frames.filter(({ kind }) => kind === "focus")).toEqual([
      { channel, kind: "focus", focused: true },
      { channel, kind: "focus", focused: false },
    ]);
  });
});
