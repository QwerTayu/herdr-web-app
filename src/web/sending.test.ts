import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Machine } from "./machine.ts";
import { Pane, type Target } from "./pane.ts";
import { Screen, type ScreenInput } from "./screen.ts";
import { FakeHub, type FakeSocket, settle, terminal } from "./test/fake-hub.ts";

const MINUTE = 60_000;

let hub: FakeHub;
let machine: Machine;
let pane: Pane;
let browser: ScreenInput;

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 4, 13, 45, 1) });
  vi.stubGlobal("document", { visibilityState: "visible" });
  hub = new FakeHub();
  hub.terminals = [terminal("t1"), terminal("t2"), terminal("box2/t1")];
  machine = new Machine("box", () => {});
  hub.latest.open();
  await settle();
  pane = new Pane((input) => {
    browser = input;
    return new Screen(input);
  });
  browser.fitted({ cols: 45, rows: 30 });
});

afterEach(() => {
  pane.close();
  machine.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Opened = { readonly socket: FakeSocket; readonly channel: number; readonly target: Target };

/** つなぐ頼みに、core が答える。 */
async function accept(address: string): Promise<Opened> {
  const attach = hub.latest.attaches.findLast((attach) => attach.terminal === address);
  if (!attach || !pane.target) throw new Error(`${address} につないでいない`);
  attach.accept();
  await settle();
  return { socket: hub.latest, channel: attach.channel, target: pane.target };
}

function open(address: string): Promise<Opened> {
  pane.open({ machine, address });
  return accept(address);
}

async function reconnect(address: string): Promise<Opened> {
  const before = hub.latest;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(hub.latest).not.toBe(before);
  hub.latest.open();
  await settle();
  return accept(address);
}

const text = (name: string, size = 10) => ({ file: new File(["x".repeat(size)], name), isFolder: false });
/** 送り直すためのものは除く。送り直せるかは `retriable` と、送り直した結果で見る。 */
function state() {
  const state = pane.files.state.get();
  if (state.kind !== "failed") return state;
  const failures = state.failures.map(({ again: _, ...failure }) => failure);
  return { kind: state.kind, sent: state.sent, failures };
}
function retriable(): boolean {
  const state = pane.files.state.get();
  return state.kind === "failed" && state.retriable;
}
const landed = () => hub.files.landed.map(({ name }) => name);

/** File の中身を読むのは、にせの時計の外で起きる。 */
const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 5_000 });
const sent = () => until(() => state().kind === "idle");

describe("選んだファイルを送る", () => {
  test("開いている端末に 1 つずつ置き、置いた場所を、選んだ順に、Enter なしで貼り付ける", async () => {
    const { socket, channel, target } = await open("t1");
    pane.files.send([text("b.txt"), text("a.pdf"), text("a.pdf")], target);
    await sent();
    expect(hub.files.landed).toMatchObject([
      { terminal: "t1", name: "b.txt", bytes: new TextEncoder().encode("x".repeat(10)) },
      { terminal: "t1", name: "a.pdf" },
      { terminal: "t1", name: "a.pdf" },
    ]);
    expect(socket.typed(channel)).toBe("/state/files/t1/b.txt /state/files/t1/a.pdf /state/files/t1/a-2.pdf ");
  });

  test("プログラムが頼んでいれば、貼り付けの印を付ける", async () => {
    const { socket, channel, target } = await open("t1");
    socket.data(channel, "\x1b[?2004h");
    await settle();
    pane.files.send([text("a.txt")], target);
    await sent();
    expect(socket.typed(channel)).toBe("\x1b[200~/state/files/t1/a.txt \x1b[201~");
  });

  test.each(["", "\x1b[?2004h"])("敵意のある名前でも、印を抜け出さず、改行も打たない（%j）", async (mode) => {
    const { socket, channel, target } = await open("t1");
    socket.data(channel, `${mode}$ `);
    await settle();
    pane.files.send([text("a\x1b[201~\rtouch pwned\r;$(id)`id`'\".txt"), text("-rf\n/")], target);
    await sent();
    const typed = socket.typed(channel).replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
    expect(typed).toBe("/state/files/t1/a_201_touch_pwned_id_id.txt /state/files/t1/rf ");
  });

  test("core の先にあるマシンの端末にも送れる", async () => {
    const { socket, channel, target } = await open("box2/t1");
    pane.files.send([text("a.txt")], target);
    await sent();
    expect(socket.calls).toContain("terminal.put");
    expect(socket.typed(channel)).toBe("/state/files/box2/t1/a.txt ");
  });

  test("送っている途中に選んだものは、続きに送る", async () => {
    const { target } = await open("t1");
    hub.files.holding = true;
    pane.files.send([text("a.txt")], target);
    await until(() => hub.files.received > 0);
    expect(state()).toMatchObject({ kind: "sending", index: 1, total: 1 });
    pane.files.send([text("b.txt"), text("c.txt")], target);
    expect(state()).toMatchObject({ kind: "sending", index: 1, total: 3 });
    hub.files.release();
    await sent();
    expect(landed()).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  describe("送っている間に", () => {
    /** 2 つ送り始め、1 つ目の答えを待つ間に `act` をする。 */
    async function typeWhileSending(act: () => void, mode = ""): Promise<string> {
      const { socket, channel, target } = await open("t1");
      socket.data(channel, `${mode}$ `);
      await settle();
      hub.files.holding = true;
      pane.files.send([text("a.txt"), text("b.txt")], target);
      await until(() => hub.files.received > 0);
      act();
      hub.files.release();
      await sent();
      return socket.typed(channel);
    }

    test("人が打っていたら、次に貼り付けるパスとの間に、空白を 1 つ打つ", async () => {
      const typed = await typeWhileSending(() => browser.typed("rm -rf ./build"));
      expect(typed).toBe("rm -rf ./build /state/files/t1/a.txt /state/files/t1/b.txt ");
    });

    test("人が貼り付けていても同じ。空白は、パスを貼り付ける印の外に置く", async () => {
      const typed = await typeWhileSending(() => browser.pasted("見て"), "\x1b[?2004h");
      const pasted = ["見て", "/state/files/t1/a.txt ", "/state/files/t1/b.txt "].map((text) => `\x1b[200~${text}\x1b[201~`);
      expect(typed).toBe(`${pasted[0]} ${pasted[1]}${pasted[2]}`);
    });

    test("矢印を押しただけか、マウスを動かしただけなら、空白を打たない", async () => {
      const typed = await typeWhileSending(() => {
        browser.typed("\x1b[A");
        browser.typed("\x1b[<35;10;10M");
      });
      expect(typed).toBe("\x1b[A\x1b[<35;10;10M/state/files/t1/a.txt /state/files/t1/b.txt ");
    });
  });

  test("送り始める前に打った文字には、これまでどおり、続けて貼り付ける", async () => {
    const { socket, channel, target } = await open("t1");
    browser.typed("cat ");
    pane.files.send([text("a.txt")], target);
    await sent();
    expect(socket.typed(channel)).toBe("cat /state/files/t1/a.txt ");
  });

  test("何も選ばなければ、何もしない", async () => {
    const { target } = await open("t1");
    pane.files.send([], target);
    expect(state()).toEqual({ kind: "idle" });
  });
});

describe("送れないもの", () => {
  test("フォルダ・空のファイル・8 MB を超えるファイルは、送り始める前に断り、残りは送る", async () => {
    const { socket, channel, target } = await open("t1");
    const limit = 8 * 1024 * 1024;
    const folder = { ...text("folder"), isFolder: true };
    pane.files.send([folder, text("empty.txt", 0), text("big.bin", limit + 1), text("just.bin", limit)], target);
    await until(() => state().kind === "failed");
    expect(state()).toEqual({
      kind: "failed",
      sent: 1,
      failures: [
        { name: "folder", why: "folder" },
        { name: "empty.txt", why: "empty" },
        { name: "big.bin", why: "tooBig" },
      ],
    });
    expect(landed()).toEqual(["just.bin"]);
    expect(hub.files.received).toBe(limit);
    expect(socket.typed(channel)).toBe("/state/files/t1/just.bin ");
    expect(retriable()).toBe(false);
    pane.files.cancel();
    expect(state()).toEqual({ kind: "idle" });
  });

  test("選んだあとで読めなくなったファイルは、そう伝えて、残りは送る", async () => {
    const { target } = await open("t1");
    const lost = text("lost.txt");
    vi.spyOn(lost.file, "arrayBuffer").mockRejectedValue(new DOMException("gone", "NotFoundError"));
    pane.files.send([lost, text("a.txt")], target);
    await until(() => state().kind === "failed");
    expect(state()).toEqual({ kind: "failed", sent: 1, failures: [{ name: "lost.txt", why: "unreadable" }] });
  });

  test("core が断ったら、そのわけを伝え、何も貼り付けない", async () => {
    const { socket, channel, target } = await open("t1");
    hub.files.refuse = { kind: "internal", message: "cannot write the file: no space" };
    pane.files.send([text("a.txt")], target);
    await until(() => state().kind === "failed");
    const failure = { name: "a.txt", why: "refused", message: "cannot write the file: no space" };
    expect(state()).toEqual({ kind: "failed", sent: 0, failures: [failure] });
    expect(socket.typed(channel)).toBe("");

    hub.files.refuse = null;
    pane.files.retry();
    await sent();
    expect(socket.typed(channel)).toBe("/state/files/t1/a.txt ");
  });

  test("端末が終わっていると core が答えたら、残りもやめる", async () => {
    const { target } = await open("t1");
    hub.files.refuse = { kind: "finished", message: "t1 has finished" };
    pane.files.send([text("a.txt"), text("b.txt")], target);
    await until(() => state().kind === "failed");
    expect(state()).toEqual({
      kind: "failed",
      sent: 0,
      failures: [
        { name: "a.txt", why: "ended" },
        { name: "b.txt", why: "ended" },
      ],
    });
    expect(retriable()).toBe(false);
  });
});

describe("途中で様子が変わったら", () => {
  /** 1 つ目は送り終え、2 つ目は core の答えを待っている。 */
  async function halfway(): Promise<Opened> {
    const opened = await open("t1");
    pane.files.send([text("first.txt")], opened.target);
    await sent();
    hub.files.holding = true;
    const before = hub.files.received;
    pane.files.send([text("a.txt", 9_000), text("b.txt")], opened.target);
    await until(() => hub.files.received > before);
    return opened;
  }
  const abandoned = (why: string) => ({
    kind: "failed",
    sent: 0,
    failures: [
      { name: "a.txt", why },
      { name: "b.txt", why },
    ],
  });

  test("別の端末に移ると、どこにも貼り付けず、core に残った分を消す", async () => {
    const { socket } = await halfway();
    const other = await open("t2");
    expect(state()).toEqual(abandoned("left"));
    hub.files.release();
    await until(() => hub.files.unfinished === 0);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(socket.typed(other.channel)).toBe("");
    expect(landed()).toEqual(["first.txt"]);
  });

  test("一覧に戻ってから同じ端末を開き直しても、続きを送らない", async () => {
    await halfway();
    pane.close();
    expect(state()).toEqual(abandoned("left"));
    const again = await open("t1");
    hub.files.release();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(hub.latest.typed(again.channel)).toBe("");
    expect(landed()).toEqual(["first.txt"]);
  });

  test("接続が切れると、つながり直しても送り直さない", async () => {
    const { socket } = await halfway();
    socket.drop();
    expect(state()).toEqual(abandoned("disconnected"));
    hub.files.holding = false;
    const again = await reconnect("t1");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(again.socket.calls.filter((method) => method.startsWith("terminal.put"))).toEqual([]);
    expect(again.socket.typed(again.channel)).toBe("");
    expect(state()).toEqual(abandoned("disconnected"));
  });

  test("プログラムが終わると、残りもやめる", async () => {
    const { socket, channel } = await halfway();
    socket.end(channel, { reason: "exited", exitCode: 0, signal: null });
    expect(state()).toEqual(abandoned("ended"));
  });

  test("人がやめると、何も貼り付けず、core に残った分を消す。次に選んだものは送れる", async () => {
    const { socket, channel, target } = await halfway();
    pane.files.cancel();
    expect(state()).toEqual({ kind: "idle" });
    hub.files.release();
    await until(() => hub.files.unfinished === 0);
    pane.files.send([text("c.txt")], target);
    await until(() => landed().length === 2);
    await sent();
    expect(landed()).toEqual(["first.txt", "c.txt"]);
    expect(socket.typed(channel)).toBe("/state/files/t1/first.txt /state/files/t1/c.txt ");
  });
});

describe("撮った場所などの記録を除けない写真は", () => {
  /** Node には、Chrome での HEIC と同じに、画像を開く仕組みがない。 */
  const heic = (name: string) => {
    const content = new Uint8Array(100).fill(7);
    content.set(new TextEncoder().encode("\0\0\0\x18ftypheic"));
    return { file: new File([content], name), isFolder: false };
  };

  /** 写真を 2 枚とほかのファイルを送り、写真のことを聞かれている。 */
  async function asked(): Promise<Opened> {
    const opened = await open("t1");
    pane.files.send([heic("IMG_1.HEIC"), text("a.txt"), heic("IMG_2.HEIC")], opened.target);
    await until(() => state().kind === "asking");
    expect(state()).toEqual({ kind: "asking", names: ["IMG_1.HEIC", "IMG_2.HEIC"] });
    return opened;
  }

  test("ほかを先に送ってから聞き、送ると決めたときだけ、元のまま送る", async () => {
    const { socket, channel } = await asked();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(landed()).toEqual(["a.txt"]);
    pane.files.decide(true);
    await sent();
    expect(landed()).toEqual(["a.txt", "IMG_1.HEIC", "IMG_2.HEIC"]);
    expect(hub.files.landed[1]?.bytes).toEqual(new Uint8Array(await heic("").file.arrayBuffer()));
    expect(socket.typed(channel)).toBe("/state/files/t1/a.txt /state/files/t1/IMG_1.HEIC /state/files/t1/IMG_2.HEIC ");
  });

  test("送らないと決めたら、送らない", async () => {
    await asked();
    pane.files.decide(false);
    expect(state()).toEqual({ kind: "idle" });
    pane.files.decide(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(landed()).toEqual(["a.txt"]);
  });

  test("聞いている間に選んだものは、すぐに送る。そのあとで、また聞く", async () => {
    const { target } = await asked();
    pane.files.send([text("b.txt")], target);
    await until(() => landed().includes("b.txt"));
    await until(() => state().kind === "asking");
    pane.files.decide(false);
    expect(state()).toEqual({ kind: "idle" });
  });

  test("聞いている間に切れても、問いは残る。切れている間に決めても、つながったら送る", async () => {
    const { socket } = await asked();
    socket.drop();
    expect(state().kind).toBe("asking");
    pane.files.decide(true);
    expect(state()).toEqual({ kind: "waiting", total: 3 });
    const again = await reconnect("t1");
    await sent();
    expect(again.socket.typed(again.channel)).toBe("/state/files/t1/IMG_1.HEIC /state/files/t1/IMG_2.HEIC ");
  });

  test("別の端末に移ると、聞くのをやめて送らない。戻ってもう一度送るときは、また聞く", async () => {
    await asked();
    await open("t2");
    const left = [
      { name: "IMG_1.HEIC", why: "left" },
      { name: "IMG_2.HEIC", why: "left" },
    ];
    expect(state()).toEqual({ kind: "failed", sent: 1, failures: left });
    pane.files.decide(true);
    expect(state().kind).toBe("failed");
    await open("t1");
    pane.files.retry();
    await until(() => state().kind === "asking");
    pane.files.cancel();
    expect(state()).toEqual({ kind: "idle" });
    expect(landed()).toEqual(["a.txt"]);
  });
});

describe("何も届かないうちに切れたら", () => {
  test("送り始めてから、黙って切れていたとわかっても、つながったら 1 度だけ送る", async () => {
    const { target } = await open("t1");
    hub.silent = true;
    await vi.advanceTimersByTimeAsync(10_000);
    pane.files.send([text("photo.txt")], target);
    await until(() => state().kind === "sending");
    machine.wake();
    await vi.advanceTimersByTimeAsync(4_100);
    expect(state()).toEqual({ kind: "waiting", total: 1 });
    hub.silent = false;
    hub.latest.open();
    await settle();
    const { socket, channel } = await accept("t1");
    await sent();
    expect(landed()).toEqual(["photo.txt"]);
    expect(socket.typed(channel)).toBe("/state/files/t1/photo.txt ");
  });

  test("頼みは届いていても、答えがなければ、つながったら送る。先に断ったものは、もう一度断らない", async () => {
    const { socket, target } = await open("t1");
    hub.files.holding = "terminal.put_begin";
    pane.files.send([text("empty.txt", 0), text("a.txt"), text("b.txt")], target);
    await until(() => socket.calls.includes("terminal.put_begin"));
    socket.drop();
    expect(state()).toEqual({ kind: "waiting", total: 3 });
    hub.files.holding = false;
    const again = await reconnect("t1");
    await until(() => state().kind === "failed");
    expect(landed()).toEqual(["a.txt", "b.txt"]);
    expect(again.socket.typed(again.channel)).toBe("/state/files/t1/a.txt /state/files/t1/b.txt ");
    expect(state()).toEqual({ kind: "failed", sent: 2, failures: [{ name: "empty.txt", why: "empty" }] });
  });
});

describe("もう一度送ると", () => {
  /** 1 つ目は送り終え、2 つ目の途中で切れた。 */
  async function dropHalfway(address: string, holding: FakeHub["files"]["holding"]): Promise<void> {
    const { socket, target } = await open(address);
    pane.files.send([text("first.txt")], target);
    await sent();
    hub.files.holding = holding;
    const before = socket.calls.length;
    pane.files.send([text("a.txt"), text("b.txt")], target);
    const held = holding === true ? /put(_chunk)?$/ : /put_finish$/;
    await until(() => socket.calls.slice(before).some((method) => held.test(method)));
    socket.drop();
    hub.files.holding = false;
  }

  test("送っていないものだけを、同じ端末に 1 度だけ送る。つながるのを待つ間にも頼める", async () => {
    await dropHalfway("t1", true);
    expect(retriable()).toBe(true);
    pane.files.retry();
    pane.files.retry();
    expect(state()).toEqual({ kind: "waiting", total: 2 });
    const { socket, channel } = await reconnect("t1");
    await sent();
    expect(landed()).toEqual(["first.txt", "a.txt", "b.txt"]);
    expect(socket.typed(channel)).toBe("/state/files/t1/a.txt /state/files/t1/b.txt ");
  });

  test.each([
    { how: "分けて送り終え、置いた答えを待つ間に切れた", address: "t1", holding: "terminal.put_finish" as const },
    { how: "1 度に送っている間に切れた", address: "box2/t1", holding: true },
  ])("$how ものは、届いたかもしれないので送らない", async ({ address, holding }) => {
    await dropHalfway(address, holding);
    const a = { name: "a.txt", why: "uncertain" };
    expect(state()).toEqual({ kind: "failed", sent: 0, failures: [a, { name: "b.txt", why: "disconnected" }] });
    await reconnect(address);
    pane.files.retry();
    await until(() => landed().includes("b.txt"));
    await until(() => state().kind === "failed");
    expect(landed()).toEqual(["first.txt", "a.txt", "b.txt"]);
    expect(state()).toEqual({ kind: "failed", sent: 1, failures: [a] });
    expect(retriable()).toBe(false);
  });

  test("ほかの端末には送らない。選んだ端末に戻れば送れる", async () => {
    const { target } = await open("t1");
    const other = await open("t2");
    pane.files.send([text("a.txt")], target);
    expect([state().kind, retriable()]).toEqual(["failed", false]);
    pane.files.retry();
    expect(state().kind).toBe("failed");

    const { socket, channel } = await open("t1");
    expect(retriable()).toBe(true);
    pane.files.retry();
    await sent();
    expect(hub.files.landed).toMatchObject([{ terminal: "t1", name: "a.txt" }]);
    expect([socket.typed(channel), socket.typed(other.channel)]).toEqual(["/state/files/t1/a.txt ", ""]);
  });
});

describe("分けて送れない端末では", () => {
  const puts = (socket: FakeSocket) => socket.calls.filter((method) => method === "terminal.put").length;

  /** 選んで、中身を読み終え、送れるようになるまで待つ。 */
  async function sendAndRead(name: string, target: Target): Promise<void> {
    const picked = text(name);
    const reading = vi.spyOn(picked.file, "arrayBuffer");
    pane.files.send([picked], target);
    await until(() => reading.mock.settledResults[0]?.type === "fulfilled");
    await settle();
  }

  test("やめたものが回線に残っていれば、終わるまで次を送らない。待つ間にやめたものは送らない", async () => {
    const { socket, channel, target } = await open("box2/t1");
    hub.files.holding = true;
    await sendAndRead("a.txt", target);
    pane.files.cancel();
    await sendAndRead("b.txt", target);
    pane.files.cancel();
    await sendAndRead("c.txt", target);
    expect(puts(socket)).toBe(1);

    hub.files.release();
    await sent();
    expect(landed()).toEqual(["a.txt", "c.txt"]);
    expect(socket.typed(channel)).toBe("/state/files/box2/t1/c.txt ");
  });
});

describe("選んでいる間に", () => {
  test("画面が 5 分より長く隠れて接続を休んでも、戻ったら、選んだ端末に送る", async () => {
    const { target } = await open("t1");
    // カメラなどが画面を覆っている。
    machine.pause();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    pane.files.send([text("photo.txt")], target);
    expect(state()).toEqual({ kind: "waiting", total: 1 });
    expect(hub.files.received).toBe(0);
    machine.wake();
    hub.latest.open();
    await settle();
    const { socket, channel } = await accept("t1");
    await sent();
    expect(socket.typed(channel)).toBe("/state/files/t1/photo.txt ");
  });

  test("別の端末に移っていたら、どちらにも送らない", async () => {
    const before = await open("t1");
    const after = await open("t2");
    pane.files.send([text("a.txt")], before.target);
    expect(state()).toEqual({ kind: "failed", sent: 0, failures: [{ name: "a.txt", why: "left" }] });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(hub.files.received).toBe(0);
    expect(hub.latest.typed(after.channel)).toBe("");
  });

  test("つながるのを待っている間に、人がやめられる", async () => {
    const { target, socket } = await open("t1");
    socket.drop();
    pane.files.send([text("a.txt")], target);
    expect(state().kind).toBe("waiting");
    pane.files.cancel();
    await reconnect("t1");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(hub.files.received).toBe(0);
  });
});
