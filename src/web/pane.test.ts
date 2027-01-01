import type { Terminal as Xterm } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Machine } from "./machine.ts";
import type { Pane } from "./pane.ts";
import { Panes } from "./panes.ts";
import { Screen, type ScreenInput, type Size } from "./screen.ts";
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
let panes: Panes;
/** 最後に開いた端末と、その画面。 */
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
  panes = new Panes(
    () => {},
    (input) => {
      browser = input;
      return new Screen(input);
    },
  );
});

afterEach(() => {
  panes.dispose();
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

/** 人が端末を 1 つ選んだ。`size` は、画面に入る大きさ。 */
function choose(address: string, size: Size | null = PHONE): void {
  panes.show(new Map([[address, { machine, address }]]), address);
  if (!panes.active) throw new Error("端末を開いていない");
  if (pane === panes.active) return;
  pane = panes.active;
  pane.choose();
  if (size) browser.fitted(size);
}

/** 一覧に戻った。 */
const leave = () => panes.show(new Map(), null);

/** 端末を選び、core が認めて、最初の画面が届いたところ。 */
async function openT1(size = PHONE) {
  choose("t1", size);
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
    choose("t1", null);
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
    choose("t1");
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
    choose("t1");
    attachTo(hub.latest, "t1").refuse("finished");
    await settle();
    expect(pane.state.get()).toMatchObject({ kind: "refused", error: { kind: "finished" } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hub.latest.attaches).toHaveLength(1);

    hub.latest.event("restarted", "t1", terminal("t1"));
    expect(hub.latest.attaches).toHaveLength(2);
  });

  test.each([
    ["internal", "opening", 2],
    ["not_found", "refused", 1],
    ["finished", "refused", 1],
  ])("断られた端末を選び直すと、終わっていなければ、つなぎ直す（%s）", async (kind, state, attaches) => {
    choose("t1");
    attachTo(hub.latest, "t1").refuse(kind);
    await settle();
    expect(pane.state.get().kind).toBe("refused");
    pane.choose();
    expect([pane.state.get().kind, hub.latest.attaches.length]).toEqual([state, attaches]);
  });

  describe("core が、今はつなげないと断ったら", () => {
    beforeEach(async () => {
      choose("t1");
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
        expect(pane.state.get()).toMatchObject({ kind: "unavailable" });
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
      choose("t2");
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
    choose("t1");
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
    choose("t2");
    expect(socket.frames).toContainEqual({ channel, kind: "close", reason: null });
    await settle();
    expect(shown()).toBe("");
  });

  test("前の端末から遅れて届いたデータと終わりは、今の画面に関わらない", async () => {
    const { socket, channel } = await openT1();
    choose("t2");
    const second = attachTo(socket, "t2");
    second.accept();
    socket.data(second.channel, "second");
    socket.data(channel, "STALE");
    await settle();
    socket.end(channel, null);
    await settle();
    expect(shown()).toBe("second");
    expect(pane.state.get()).toMatchObject({ kind: "open" });
  });

  test("前の端末の、まだ書き終えていないデータへの応答を、今の端末に送らない", async () => {
    const { socket, channel } = await openT1();
    socket.data(channel, "\x1b[c");
    choose("t2");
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
    for (const address of ["t1", "t2", "t3"]) choose(address);
    const socket = hub.latest;
    for (const address of ["t3", "t1", "t2"]) {
      const { accept, channel } = attachTo(socket, address);
      accept();
      socket.data(channel, `I am ${address}`);
    }
    await settle();
    expect(shown()).toBe("I am t3");
    expect(pane.state.get()).toMatchObject({ kind: "open" });
    const closed = socket.frames.filter(({ kind }) => kind === "close").map(({ channel }) => channel);
    expect(closed.sort()).toEqual([attachTo(socket, "t1").channel, attachTo(socket, "t2").channel]);

    browser.typed("x");
    expect(socket.typed(attachTo(socket, "t3").channel)).toBe("x");
  });

  test("一覧に戻ると、端末から離れ、つなぎ直しもしない", async () => {
    const { socket, channel } = await openT1();
    leave();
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
    expect(pane.state.get()).toMatchObject({ kind: "reconnecting" });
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
    if (!before) {
      browser.pressed();
      browser.focused(true);
    }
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
  /** 切れている間に選び、`ms` のあとにマシンがつながった。 */
  async function openAfter(ms: number): Promise<FakeSocket> {
    hub.latest.drop(4003);
    await settle();
    choose("t1");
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
    choose("t1");
    expect(hub.latest.attaches).toMatchObject([{ resumed: false }]);
    expect((await reconnect()).attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
  });

  test("断られたら、すぐに端末が戻ってきても、人の操作に数えない", async () => {
    choose("t1");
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

  const NONE = { ctrl: false, alt: false };
  const CTRL = { ctrl: true, alt: false };
  const ALT = { ctrl: false, alt: true };
  const BOTH = { ctrl: true, alt: true };

  /** 帯の Ctrl と Alt を押しておく。 */
  const arm = ({ ctrl, alt }: typeof NONE) => {
    if (ctrl) pane.keys.toggle("ctrl");
    if (alt) pane.keys.toggle("alt");
  };

  describe.each([
    ["ふつうの矢印を頼んだプログラム", "", "\x1b["],
    ["別の形の矢印を頼んだプログラム", APPLICATION_CURSOR, "\x1bO"],
  ])("帯のキーを、%sに送る", (_, mode, plainArrow) => {
    test.each([
      { key: "esc", plain: "\x1b", ctrl: "\x1b", alt: "\x1b\x1b", both: "\x1b\x1b" },
      { key: "tab", plain: "\t", ctrl: "\t", alt: "\x1b\t", both: "\x1b\t" },
      { key: "backtab", plain: "\x1b[Z", ctrl: "\x1b[Z", alt: "\x1b[Z", both: "\x1b[Z" },
      { key: "enter", plain: "\r", ctrl: "\r", alt: "\x1b\r", both: "\x1b\r" },
      { key: "shiftEnter", plain: "\x1b\r", ctrl: "\x1b\r", alt: "\x1b\r", both: "\x1b\r" },
      { key: "up", plain: `${plainArrow}A`, ctrl: "\x1b[1;5A", alt: "\x1b[1;3A", both: "\x1b[1;7A" },
      { key: "down", plain: `${plainArrow}B`, ctrl: "\x1b[1;5B", alt: "\x1b[1;3B", both: "\x1b[1;7B" },
      { key: "right", plain: `${plainArrow}C`, ctrl: "\x1b[1;5C", alt: "\x1b[1;3C", both: "\x1b[1;7C" },
      { key: "left", plain: `${plainArrow}D`, ctrl: "\x1b[1;5D", alt: "\x1b[1;3D", both: "\x1b[1;7D" },
    ] as const)("$key", async ({ key, plain, ctrl, alt, both }) => {
      const { socket, channel } = await openT1();
      socket.data(channel, mode);
      await settle();
      for (const modifiers of [NONE, CTRL, ALT, BOTH]) {
        arm(modifiers);
        pane.keys.press(key);
      }
      // 付くのは 1 度だけ。
      pane.keys.press(key);
      expect(socket.typed(channel)).toBe([plain, ctrl, alt, both, plain].join(""));
    });
  });

  test.each([
    ["Ctrl は、次に打った 1 文字にだけ付く", CTRL, "r", "\x12"],
    ["Alt は、次に打った 1 文字にだけ付く", ALT, "r", "\x1br"],
    ["Ctrl と Alt は、合わせて付く", BOTH, "r", "\x1b\x12"],
    ["Ctrl と大文字", CTRL, "C", "\x03"],
    ["Ctrl と [ は Esc", CTRL, "[", "\x1b"],
    ["Ctrl と空白は NUL", CTRL, " ", "\0"],
    ["Ctrl と / は Ctrl+_ と同じ", CTRL, "/", "\x1f"],
    ["Ctrl と - も Ctrl+_ と同じ", CTRL, "-", "\x1f"],
    ["Ctrl と合わせられない文字は、そのまま", CTRL, "1", "1"],
    ["Ctrl と合わせられない文字にも、Alt は付く", BOTH, "1", "\x1b1"],
    ["Ctrl と Enter は、Enter だけ", CTRL, "\r", "\r"],
    ["Alt と Enter", ALT, "\r", "\x1b\r"],
    ["Alt と Backspace", ALT, "\x7f", "\x1b\x7f"],
    ["日本語には、Ctrl を付けない", CTRL, "あ", "あ"],
    ["日本語には、Alt を付けない", ALT, "日本語", "日本語"],
    ["予測変換で 1 度に入った語には、Alt を付けない", ALT, "word ", "word "],
  ])("%s", async (_, modifiers, text, expected) => {
    const typed = await typedAfter("", () => {
      arm(modifiers);
      browser.typed(text);
      expect(pane.keys.modifiers.get()).toEqual(NONE);
      browser.typed("c");
    });
    expect(typed).toBe(`${expected}c`);
  });

  describe("Ctrl の付いた Enter", () => {
    const PLAIN = "\r";
    const DISTINCT = "\x1b[13;5u";
    /** Claude Code が、キーを見分けられる形で送るように頼む（kitty keyboard protocol）。 */
    const PUSH = "\x1b[>5u";
    const ctrlEnter = () => {
      arm(CTRL);
      pane.keys.press("enter");
    };

    test.each([
      { from: "帯の Enter", enter: () => pane.keys.press("enter") },
      { from: "ソフトキーボードの Enter", enter: () => browser.typed("\r") },
    ])("$from は、見分けられる形を頼んだプログラムに、Ctrl の付いた形で届く。Ctrl がなければ変わらない", async ({ enter }) => {
      const typed = await typedAfter(PUSH, () => {
        for (const modifiers of [NONE, CTRL, ALT, BOTH, NONE]) {
          arm(modifiers);
          enter();
        }
      });
      expect(typed).toBe(["\r", "\x1b[13;5u", "\x1b\r", "\x1b[13;7u", "\r"].join(""));
    });

    test("見分けられる形を頼んだプログラムにも、ほかのキーは今までどおり届く", async () => {
      const typed = await typedAfter(PUSH, () => {
        for (const key of ["esc", "tab", "shiftEnter", "backspace", "up"] as const) {
          arm(CTRL);
          pane.keys.press(key);
        }
        pane.keys.pressControl("c");
        arm(CTRL);
        browser.typed("m");
      });
      expect(typed).toBe(["\x1b", "\t", "\x1b\r", "\b", "\x1b[1;5A", "\x03", "\r"].join(""));
    });

    test.each([
      ["頼んでいない", "", PLAIN],
      ["Claude Code が始めに頼む", "\x1b[=0;1u\x1b[<u\x1b[>5u\x1b[>4;2m", DISTINCT],
      ["Claude Code が頼み、終わるときに外す", "\x1b[=0;1u\x1b[<u\x1b[>5u\x1b[>4;2m\x1b[<u", PLAIN],
      ["見分けられる形のほかを、すべて頼む", "\x1b[>30u", PLAIN],
      ["flags を省いて積む", "\x1b[>1u\x1b[>u", PLAIN],
      ["1 つ外すと、前の頼みに戻る", "\x1b[>1u\x1b[>2u\x1b[<u", DISTINCT],
      ["3 つのうち 2 つを外す", "\x1b[>1u\x1b[>1u\x1b[>1u\x1b[<2u", DISTINCT],
      ["3 つとも外す", "\x1b[>1u\x1b[>1u\x1b[>1u\x1b[<3u", PLAIN],
      ["積んだ数より多く外す", "\x1b[>1u\x1b[<99u", PLAIN],
      ["積まずに置き換える", "\x1b[=1u", DISTINCT],
      ["置き換えるのは、いちばん上だけ", "\x1b[>1u\x1b[>1u\x1b[=0;1u\x1b[<u", DISTINCT],
      ["足す", "\x1b[=2;1u\x1b[=1;2u", DISTINCT],
      ["ほかを足しても、残る", "\x1b[=1;1u\x1b[=4;2u", DISTINCT],
      ["外す", "\x1b[=5;1u\x1b[=1;3u", PLAIN],
      ["ほかを外しても、残る", "\x1b[=5;1u\x1b[=4;3u", DISTINCT],
      ["際限なく積んだら、古いものは捨てる", `\x1b[>1u${"\x1b[>0u".repeat(100)}\x1b[<100u`, PLAIN],
      ["際限なく積んでも、新しいものは残る", `${"\x1b[>0u".repeat(100)}\x1b[>1u`, DISTINCT],
      ["ふつうの画面の頼みは、alternate screen では効かない", "\x1b[>1u\x1b[?1049h", PLAIN],
      ["alternate screen の頼みは、ふつうの画面では効かない", "\x1b[?1049h\x1b[>1u\x1b[?1049l", PLAIN],
      ["alternate screen で外しても、ふつうの画面の頼みは残る", "\x1b[>1u\x1b[?1049h\x1b[<9u\x1b[?1049l", DISTINCT],
      ["端末を初めの状態に戻す（RIS）", "\x1b[>1u\x1bc", PLAIN],
      ["RIS は、alternate screen の頼みも消す", "\x1b[?1049h\x1b[>1u\x1bc\x1b[?1049h", PLAIN],
    ])("%s", async (_, output, expected) => {
      expect(await typedAfter(output, ctrlEnter)).toBe(expected);
    });

    test("別の端末に移ると、前の端末の頼みは効かない", async () => {
      const { socket, channel } = await openT1();
      socket.data(channel, PUSH);
      await settle();
      ctrlEnter();
      choose("t2");
      const second = attachTo(socket, "t2");
      second.accept();
      await settle();
      ctrlEnter();
      expect([socket.typed(channel), socket.typed(second.channel)]).toEqual([DISTINCT, PLAIN]);
    });

    test("つなぎ直すと、core が送り直した頼みだけが効く", async () => {
      const { socket, channel } = await openT1();
      socket.data(channel, PUSH);
      await settle();
      const next = await reconnect();
      const again = attachTo(next, "t1");
      again.accept();
      next.data(again.channel, "\x1b[=0;1u$ ");
      await settle();
      ctrlEnter();
      next.data(again.channel, "\x1b[=5;1u");
      await settle();
      ctrlEnter();
      expect(next.typed(again.channel)).toBe(PLAIN + DISTINCT);
    });
  });

  test("もう 1 度押すと、付かなくなる", async () => {
    const typed = await typedAfter("", () => {
      arm(BOTH);
      pane.keys.toggle("ctrl");
      expect(pane.keys.modifiers.get()).toEqual(ALT);
      pane.keys.toggle("alt");
      browser.typed("c");
    });
    expect(typed).toBe("c");
  });

  test("Ctrl と Alt のあとに端末を触っても（マウスの報告）、次の文字に付く", async () => {
    const typed = await typedAfter("", () => {
      arm(BOTH);
      browser.typed("\x1b[<0;5;5M");
      browser.typed("c");
    });
    expect(typed).toBe("\x1b[<0;5;5M\x1b\x03");
  });

  test("^C・^D・^R を 1 度に押す。あとに Ctrl は残らず、Alt は合わせて付く", async () => {
    const typed = await typedAfter("", () => {
      pane.keys.pressControl("c");
      pane.keys.pressControl("d");
      arm(ALT);
      pane.keys.pressControl("r");
      browser.typed("c");
    });
    expect(typed).toBe("\x03\x04\x1b\x12c");
  });

  test("押してあった Ctrl と Alt を、次の端末に持ち込まない", async () => {
    const { socket } = await openT1();
    arm(BOTH);
    choose("t2");
    const second = attachTo(socket, "t2");
    second.accept();
    await settle();
    browser.typed("c");
    expect(socket.typed(second.channel)).toBe("c");
  });

  test("Backspace は xterm と同じく DEL を送り、Ctrl を付けると BS、Alt を付けると前に ESC を足す", async () => {
    const typed = await typedAfter("", () => {
      pane.keys.press("backspace");
      arm(CTRL);
      pane.keys.press("backspace");
      arm(ALT);
      pane.keys.press("backspace");
      arm(BOTH);
      pane.keys.press("backspace");
    });
    expect(typed).toBe("\x7f\b\x1b\x7f\x1b\b");
  });

  describe("矢印を押したままにすると", () => {
    test("少し待ってから繰り返し、離すと止まる", async () => {
      const { socket, channel } = await openT1();
      const release = pane.keys.hold("down");
      const count = () => socket.typed(channel).length / "\x1b[B".length;
      expect(count()).toBe(1);
      await vi.advanceTimersByTimeAsync(300);
      expect(count()).toBe(1);
      await vi.advanceTimersByTimeAsync(700);
      const held = count();
      expect(held).toBeGreaterThan(5);
      release();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(count()).toBe(held);
      expect(socket.typed(channel)).toBe("\x1b[B".repeat(held));
    });

    test("Ctrl と Alt は離すまで付き、そのあとには残らない", async () => {
      const { socket, channel } = await openT1();
      arm(BOTH);
      const release = pane.keys.hold("left");
      await vi.advanceTimersByTimeAsync(1_000);
      release();
      const [first, ...rest] = socket.typed(channel).split(/(?=\x1b)/);
      expect(first).toBe("\x1b[1;7D");
      expect(new Set(rest)).toEqual(new Set(["\x1b[1;7D"]));
      pane.keys.press("left");
      expect(socket.typed(channel).endsWith("\x1b[D")).toBe(true);
    });

    test("2 本目の指で別の矢印を押すと、そちらだけを繰り返す。1 本目を離しても止まらない", async () => {
      const { socket, channel } = await openT1();
      const releaseFirst = pane.keys.hold("up");
      await vi.advanceTimersByTimeAsync(1_000);
      const before = socket.typed(channel).length;
      const releaseSecond = pane.keys.hold("right");
      releaseFirst();
      await vi.advanceTimersByTimeAsync(1_000);
      releaseSecond();
      const after = socket.typed(channel).slice(before);
      expect(after.length).toBeGreaterThan("\x1b[C".length);
      expect(after.replaceAll("\x1b[C", "")).toBe("");
    });

    test("切れると止まり、つながり直しても、離さないまま続けない", async () => {
      const { socket } = await openT1();
      pane.keys.hold("down");
      socket.drop();
      await settle();
      const next = await reconnect();
      const again = attachTo(next, "t1");
      again.accept();
      await settle();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(next.typed(again.channel)).toBe("");
    });

    test("別の端末に移ると、止まる", async () => {
      const { socket } = await openT1();
      pane.keys.hold("down");
      choose("t2");
      const second = attachTo(socket, "t2");
      second.accept();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(socket.typed(second.channel)).toBe("");
    });
  });

  test("貼り付けは、プログラムが頼んだときだけ印で囲む", async () => {
    const paste = () => pane.paste("one\ntwo\r\nthree");
    expect(await typedAfter("", paste)).toBe("one\rtwo\rthree");
    leave();
    expect(await typedAfter(BRACKETED_PASTE, paste)).toBe("\x1b[200~one\rtwo\rthree\x1b[201~");
  });

  test("貼り付けた文字の中から、囲みを終わらせられない。Ctrl と Alt も付かない", async () => {
    const typed = await typedAfter(BRACKETED_PASTE, () => {
      arm(BOTH);
      pane.paste("a\x1b[201~rm -rf /\r");
      pane.paste("c");
    });
    expect(typed).toBe("\x1b[200~a[201~rm -rf /\r\x1b[201~\x1b[200~c\x1b[201~");
  });

  test("入力欄の文は、書いた端末にだけ、1 度だけ貼り付ける。送れなければ残る", async () => {
    const { socket, channel } = await openT1();
    const first = pane;
    first.draft = "for t1";
    choose("t2");
    const second = attachTo(socket, "t2");
    expect([pane.draft, pane.sendDraft()]).toEqual(["", true]);
    pane.draft = "for t2";
    // まだつながっていない。
    expect([pane.sendDraft(), pane.draft]).toEqual([false, "for t2"]);
    second.accept();
    await settle();
    expect([pane.sendDraft(), pane.sendDraft()]).toEqual([true, true]);
    expect([socket.typed(channel), socket.typed(second.channel)]).toEqual(["", "for t2"]);
    expect([first.draft, pane.draft]).toEqual(["for t1", ""]);
  });

  test("入力欄の文は、貼り付けと同じ形で送る。終わりの改行は送らない", async () => {
    const send = () => {
      pane.draft = "one\n  two \n\n  ";
      pane.sendDraft();
    };
    expect(await typedAfter(BRACKETED_PASTE, send)).toBe("\x1b[200~one\r  two \x1b[201~");
    leave();
    expect(await typedAfter("", send)).toBe("one\r  two ");
  });

  describe("入力欄の文を入れて、届いたとわかる前に", () => {
    const uncertain = () => [...pane.drafts.uncertain.get().values()];
    const send = (text: string) => {
      pane.draft = text;
      expect(pane.sendDraft()).toBe(true);
    };

    test("黙って切れていたら、空いている欄に戻して、そう伝える。つながっても、自分では送り直さない", async () => {
      await openT1();
      hub.silent = true;
      send("long text\n");
      await settle();
      expect([pane.draft, uncertain()]).toEqual(["", []]);
      hub.silent = false;
      const next = await reconnect();
      expect([pane.draft, uncertain()]).toEqual(["long text", [{ text: "long text", returned: true }]]);
      const again = attachTo(next, "t1");
      again.accept();
      await settle();
      expect(next.typed(again.channel)).toBe("");

      // もう 1 度入れれば、済んだこと。
      expect(pane.sendDraft()).toBe(true);
      await settle();
      expect([next.typed(again.channel), pane.draft, uncertain()]).toEqual(["long text", "", []]);
    });

    test("続けて入れた文も届いていなければ、どれも戻す", async () => {
      await openT1();
      hub.silent = true;
      for (const text of ["one", "two", "three"]) send(text);
      hub.latest.drop();
      await settle();
      expect([pane.draft, uncertain()]).toEqual(["one\ntwo\nthree", [{ text: "one\ntwo\nthree", returned: true }]]);
    });

    test("次の文を書き始めていたら、それを変えずに、入れた文を伝える。人が閉じるまで残る", async () => {
      await openT1();
      hub.silent = true;
      for (const text of ["one", "two"]) send(text);
      pane.draft = "next";
      hub.latest.drop();
      await settle();
      expect([pane.draft, uncertain()]).toEqual(["next", [{ text: "one\ntwo", returned: false }]]);
      pane.drafts.dismiss(pane.key);
      expect(uncertain()).toEqual([]);
    });

    test("別の端末に移ってから切れても、入れた端末の欄に戻す", async () => {
      await openT1();
      hub.silent = true;
      send("for t1");
      const first = pane;
      choose("t2");
      hub.latest.drop();
      await settle();
      expect([first.draft, pane.draft]).toEqual(["for t1", ""]);
    });

    test("接続はそのままで core が中継だけをやめていたら、戻す", async () => {
      const { socket, channel } = await openT1();
      send("long text");
      socket.end(channel, null);
      await settle();
      expect([pane.draft, uncertain()]).toEqual(["long text", [{ text: "long text", returned: true }]]);
    });

    test("画面ごと捨てたら、戻さない", async () => {
      await openT1();
      hub.silent = true;
      send("secret");
      panes.dispose();
      hub.latest.drop();
      await settle();
      expect([pane.draft, uncertain()]).toEqual(["", []]);
    });
  });

  test.each([
    ["そのまま", () => {}],
    ["別の端末に移って", () => choose("t2")],
  ])("入力欄の文が届いたとわかったら、%sあとで切れても、戻さない", async (_, act) => {
    const { socket } = await openT1();
    const first = pane;
    first.draft = "long text";
    first.sendDraft();
    act();
    await settle();
    socket.drop();
    await settle();
    expect([first.draft, first.drafts.uncertain.get().size]).toEqual(["", 0]);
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
