import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Frame } from "../protocol/index.ts";
import { Machine } from "./machine.ts";
import type { Pane } from "./pane.ts";
import { Panes } from "./panes.ts";
import { Screen, type ScreenInput } from "./screen.ts";
import { type Attach, FakeHub, type FakeSocket, settle, terminal } from "./test/fake-hub.ts";

// 並べて見せている、いくつもの端末。1 つだけを見せているときのことは pane.test.ts。

const HALF = { cols: 60, rows: 40 };
const WIDE = { cols: 120, rows: 40 };
/** Herdr アプリなど、ほかの画面が決めた大きさ。 */
const ELSEWHERE = { cols: 200, rows: 60 };

let hub: FakeHub;
let machine: Machine;
let panes: Panes;
/** 端末ごとの、画面で起きたことを伝える先。 */
const browsers = new Map<string, ScreenInput>();

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { visibilityState: "visible" });
  hub = new FakeHub();
  hub.terminals = [terminal("t1"), terminal("t2"), terminal("t3")];
  machine = new Machine("box", () => {});
  hub.latest.open();
  await settle();
  const created: ScreenInput[] = [];
  panes = new Panes(
    () => {},
    (input) => {
      created.push(input);
      // ブラウザの代わりに、ページがフォーカスを移したことを伝える。
      return Object.assign(new Screen(input), { focus: () => input.focused(true) });
    },
  );
  const show = panes.show.bind(panes);
  panes.show = (wanted, active) => {
    const fresh = [...wanted.keys()].filter((key) => !panes.shown.has(key));
    show(wanted, active);
    for (const [i, input] of created.splice(0).entries()) browsers.set(fresh[i] ?? "", input);
  };
});

afterEach(() => {
  panes.dispose();
  machine.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show = (addresses: readonly string[], active: string | null = null) =>
  panes.show(new Map(addresses.map((address) => [address, { machine, address }])), active);

function paneOf(address: string): Pane {
  const pane = panes.shown.get(address);
  if (!pane) throw new Error(`${address} は見えていない`);
  return pane;
}

function browserOf(address: string): ScreenInput {
  const browser = browsers.get(address);
  if (!browser) throw new Error(`${address} の画面がない`);
  return browser;
}

function attachOf(address: string, socket = hub.latest): Attach {
  const attach = socket.attaches.findLast((attach) => attach.terminal === address);
  if (!attach) throw new Error(`${address} につないでいない`);
  return attach;
}

/** 見せて、置いて、つながったところ。`size` は、端末の今の大きさ。 */
async function open(addresses: readonly string[], active: string | null = null, size?: typeof HALF): Promise<FakeSocket> {
  const fresh = addresses.filter((address) => !panes.shown.has(address));
  show(addresses, active);
  for (const address of fresh) {
    browserOf(address).fitted(HALF);
    attachOf(address).accept(size);
  }
  await settle();
  return hub.latest;
}

const typed = (address: string) => hub.latest.typed(attachOf(address).channel);

/** 人の操作に数えられるもの。core は、届いた画面に、端末の大きさを合わせる。 */
const acts = ({ kind }: Frame) => kind === "data" || kind === "resize" || kind === "focus";
const actsOn = (...channels: number[]) => hub.latest.frames.filter((frame) => channels.includes(frame.channel) && acts(frame));
const closedOn = (channel: number) => hub.latest.frames.some((frame) => frame.channel === channel && frame.kind === "close");

async function reconnect(): Promise<FakeSocket> {
  hub.latest.drop();
  await vi.advanceTimersByTimeAsync(2_000);
  hub.latest.open();
  await settle();
  return hub.latest;
}

describe("見えている端末にだけ、1 本の接続の中でつなぐ", () => {
  test("見えるようになったらつなぎ、見えなくなったら離れる。見えたままの端末は、つなぎ直さない", async () => {
    const socket = await open(["t1", "t2"], "t1");
    expect(socket.attaches.map(({ terminal }) => terminal)).toEqual(["t1", "t2"]);
    await open(["t2", "t3"], "t2");
    expect(socket.attaches.map(({ terminal }) => terminal)).toEqual(["t1", "t2", "t3"]);
    expect(["t1", "t2", "t3"].map((address) => closedOn(attachOf(address).channel))).toEqual([true, false, false]);
    expect(hub.sockets).toHaveLength(1);
  });

  test("切れたら、見えている端末のすべてに、resumed で戻る", async () => {
    await open(["t1", "t2"], "t1");
    paneOf("t1").choose();
    const socket = await reconnect();
    expect(socket.attaches).toMatchObject([
      { terminal: "t1", resumed: true },
      { terminal: "t2", resumed: true },
    ]);
  });

  test("離れた端末の画面から遅れて届いたものは、どこにも送らない", async () => {
    const socket = await open(["t1", "t2"], "t1");
    const late = browserOf("t1");
    show(["t2"], "t2");
    late.typed("rm -rf x\r");
    late.pasted("pasted");
    late.focused(true);
    late.fitted(WIDE);
    await settle();
    expect(actsOn(attachOf("t1").channel, attachOf("t2").channel)).toEqual([]);
    expect(socket.attaches).toHaveLength(2);
  });
});

describe("打ったものは、打った端末にだけ届く", () => {
  test("どの画面で打っても、貼り付けても、その画面の端末に入る", async () => {
    await open(["t1", "t2"], "t1");
    browserOf("t1").typed("one");
    show(["t1", "t2"], "t2");
    browserOf("t2").typed("two");
    browserOf("t2").pasted(" pasted");
    // 変換中に離れた文字は、打つ先が替わってから決まる。
    browserOf("t1").typed("かな");
    expect([typed("t1"), typed("t2")]).toEqual(["oneかな", "two pasted"]);
  });

  test("押してあった Ctrl と、押したままの矢印は、打つ先を替えると終わり、次の端末に持ち込まない", async () => {
    await open(["t1", "t2"], "t1");
    paneOf("t1").keys.hold("down");
    paneOf("t1").keys.toggle("ctrl");
    show(["t1", "t2"], "t2");
    await vi.advanceTimersByTimeAsync(5_000);
    browserOf("t2").typed("c");
    browserOf("t1").typed("c");
    expect([typed("t1"), typed("t2")]).toEqual(["\x1b[Bc", "c"]);
  });

  test("書きかけの文は、端末ごとのもの。見えなくなっても残る", async () => {
    await open(["t1", "t2"], "t1");
    paneOf("t1").draft = "for t1";
    paneOf("t2").draft = "for t2";
    expect(paneOf("t2").sendDraft()).toBe(true);
    expect([typed("t1"), typed("t2")]).toEqual(["", "for t2"]);
    await open(["t3"], "t3");
    await open(["t1", "t2"], "t2");
    expect([paneOf("t1").draft, paneOf("t2").draft]).toEqual(["for t1", ""]);
  });

  test("切れている間に打ったものは、どの端末にも、あとから届かない", async () => {
    await open(["t1", "t2"], "t1");
    hub.latest.drop();
    for (const address of ["t1", "t2"]) {
      browserOf(address).typed("rm -rf x\r");
      expect(paneOf(address).paste("pasted")).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    hub.latest.open();
    await settle();
    for (const address of ["t1", "t2"]) attachOf(address).accept();
    await settle();
    expect([typed("t1"), typed("t2")]).toEqual(["", ""]);
  });
});

describe("並べて見せているだけの端末は", () => {
  const channelsTo = (address: string) => hub.latest.attaches.filter(({ terminal }) => terminal === address).map(({ channel }) => channel);

  test("resumed でつなぎ、画面の大きさが変わっても、人の操作に数えられるものを送らずに、つなぎ直して伝える", async () => {
    const socket = await open(["t1", "t2"], "t1");
    browserOf("t2").fitted(WIDE);
    expect(socket.attaches).toMatchObject([
      { terminal: "t1", resumed: true },
      { terminal: "t2", resumed: true, ...HALF },
      { terminal: "t2", resumed: true, ...WIDE },
    ]);
    const [before = 0, after = 0] = channelsTo("t2");
    // 返事が来るまでは、前のつながりで見えている。
    expect([closedOn(before), paneOf("t2").state.get().kind]).toEqual([false, "open"]);
    attachOf("t2").accept();
    await settle();
    expect([closedOn(before), closedOn(after), paneOf("t2").state.get()]).toEqual([true, false, { kind: "open", fitted: true }]);
    expect(actsOn(before, after)).toEqual([]);
  });

  test("ほかの画面の大きさで写っていれば、こちらの大きさが変わっても、何もしない", async () => {
    const socket = await open(["t1", "t2"], "t1", ELSEWHERE);
    browserOf("t2").fitted(WIDE);
    await settle();
    expect(socket.attaches).toHaveLength(2);
    expect(actsOn(attachOf("t2").channel)).toEqual([]);
    // ほかの画面がいなくなると、初めに伝えた大きさになる。今の大きさを伝え直す。
    socket.event("size", "t2", HALF);
    expect(socket.attaches.at(-1)).toMatchObject({ terminal: "t2", resumed: true, ...WIDE });
  });

  test("選ぶと、この画面の大きさになる。ほかの端末の大きさは変わらない", async () => {
    await open(["t1", "t2", "t3"], null, ELSEWHERE);
    show(["t1", "t2", "t3"], "t2");
    paneOf("t2").choose();
    expect(actsOn(attachOf("t2").channel)).toEqual([{ channel: attachOf("t2").channel, kind: "resize", ...HALF }]);
    expect(actsOn(attachOf("t1").channel, attachOf("t3").channel)).toEqual([]);
  });

  test("人が押すと、選んだことになる。フォーカスが来ただけなら、打つまでならない", async () => {
    await open(["t1", "t2", "t3"], "t1", ELSEWHERE);
    const kindsOn = (address: string) => actsOn(attachOf(address).channel).map(({ kind }) => kind);
    browserOf("t2").pressed();
    browserOf("t2").focused(true);
    expect(kindsOn("t2")).toEqual(["resize", "focus"]);
    browserOf("t2").focused(false);

    // ページがフォーカスを移してから、人がウィンドウを切り替えて戻った。
    for (const address of ["t3", "t1"]) {
      paneOf(address).focus();
      browserOf(address).focused(false);
      browserOf(address).focused(true);
      expect([kindsOn(address), browserOf(address).isChosen()]).toEqual([[], false]);
    }
    browserOf("t1").typed("l");
    expect(kindsOn("t1")).toEqual(["focus", "data"]);
  });

  test("もうフォーカスがある端末を押しても、選んだことになる。ほかの画面で使ってから戻っても、同じ", async () => {
    const socket = await open(["t1", "t2"], "t1", ELSEWHERE);
    const { channel } = attachOf("t1");
    paneOf("t1").focus();
    browserOf("t1").pressed();
    const chosen = [{ channel, kind: "resize", ...HALF }, { channel, kind: "focus", focused: true }];
    expect([actsOn(channel), browserOf("t1").isChosen()]).toEqual([chosen, true]);

    socket.event("size", "t1", HALF);
    browserOf("t1").pressed();
    expect(actsOn(channel)).toEqual(chosen);
    socket.event("size", "t1", ELSEWHERE);
    browserOf("t1").pressed();
    expect(actsOn(channel)).toEqual([...chosen, { channel, kind: "resize", ...HALF }]);
  });

  test("つなぐ返事を待つ間に選んだら、つながってから、この画面の大きさにする", async () => {
    show(["t1", "t2"], "t1");
    browserOf("t2").fitted(HALF);
    expect(attachOf("t2").resumed).toBe(true);
    paneOf("t2").choose();
    attachOf("t2").accept(ELSEWHERE);
    await settle();
    expect(actsOn(attachOf("t2").channel)).toEqual([{ channel: attachOf("t2").channel, kind: "resize", ...HALF }]);
  });

  test("つなぎ直して伝えている間に打ったら、前のつながりで続け、大きさもそこで伝える", async () => {
    await open(["t1", "t2"], "t1");
    const [before = 0] = channelsTo("t2");
    browserOf("t2").fitted(WIDE);
    browserOf("t2").typed("l");
    attachOf("t2").accept();
    await settle();
    const [, after = 0] = channelsTo("t2");
    expect([closedOn(before), closedOn(after)]).toEqual([false, true]);
    expect(hub.latest.typed(before)).toBe("l");
    expect(actsOn(before)[0]).toEqual({ channel: before, kind: "resize", ...WIDE });
    expect(paneOf("t2").state.get().kind).toBe("open");
  });

  test("つなぎ直すのを断られても、前のつながりで見え続ける", async () => {
    await open(["t1", "t2"], "t1");
    browserOf("t2").fitted(WIDE);
    attachOf("t2").refuse("unavailable");
    await settle();
    hub.latest.data(channelsTo("t2")[0] ?? 0, "still here");
    await settle();
    expect(paneOf("t2").state.get().kind).toBe("open");
    expect(hub.latest.credit(channelsTo("t2")[0] ?? 0)).toBe("still here".length);
  });

  test("プログラムが終わっても、ほかの端末は使い続けられる", async () => {
    const socket = await open(["t1", "t2"], "t1");
    socket.end(attachOf("t2").channel, { reason: "exited", exitCode: 0, signal: null });
    await settle();
    browserOf("t1").typed("l");
    expect([paneOf("t2").state.get().kind, paneOf("t1").state.get().kind, typed("t1")]).toEqual(["ended", "open", "l"]);
  });
});

describe("並べた端末に送るファイル", () => {
  const text = (name: string) => ({ file: new File(["x"], name), isFolder: false });
  const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 5_000 });

  test("打つ先を替えても、送り始めた端末に届き、その端末に場所を貼り付ける", async () => {
    await open(["t1", "t2"], "t1");
    hub.files.holding = true;
    paneOf("t1").files.send([text("for-t1.txt")]);
    await until(() => hub.files.received > 0);
    show(["t1", "t2"], "t2");
    browserOf("t2").typed("ls ");
    paneOf("t2").files.send([text("for-t2.txt")]);
    await until(() => hub.files.received > 1);
    expect(panes.sendingTo.get()).toEqual(new Set([machine]));
    hub.files.release();
    await until(() => ["t1", "t2"].every((address) => paneOf(address).files.state.get().kind === "idle"));
    expect(hub.files.landed.map(({ terminal, name }) => [terminal, name])).toEqual([
      ["t1", "for-t1.txt"],
      ["t2", "for-t2.txt"],
    ]);
    expect([typed("t1"), typed("t2")]).toEqual(["/state/files/t1/for-t1.txt ", "ls /state/files/t2/for-t2.txt "]);
    expect(panes.sendingTo.get()).toEqual(new Set());
  });

  test("見えなくなった端末には貼り付けず、送れなかったことだけが残る。閉じると消える", async () => {
    await open(["t1", "t2"], "t1");
    hub.files.holding = true;
    const { files } = paneOf("t1");
    files.send([text("a.txt")]);
    await until(() => hub.files.received > 0);
    show(["t2"], "t2");
    expect(panes.left.get()).toMatchObject([{ files, target: { address: "t1" }, terminal: { address: "t1" } }]);
    expect(files.state.get()).toMatchObject({ kind: "failed", failures: [{ name: "a.txt", why: "left" }] });
    hub.files.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([typed("t1"), typed("t2")]).toEqual(["", ""]);
    files.cancel();
    expect(panes.left.get()).toEqual([]);
  });
});

test("捨てると、どの端末からも離れ、書きかけの文も、送っていないファイルも残さない", async () => {
  await open(["t1", "t2"], "t1");
  const first = paneOf("t1");
  first.draft = "secret";
  show(["t2"], "t2");
  first.files.send([{ file: new File(["x"], "a.txt"), isFolder: false }]);
  expect(panes.left.get()).toHaveLength(1);
  panes.dispose();
  expect([first.draft, panes.left.get(), panes.shown.size, panes.active]).toEqual(["", [], 0, null]);
  expect([closedOn(attachOf("t1").channel), closedOn(attachOf("t2").channel)]).toEqual([true, true]);
});
