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
const state = () => pane.files.state.get();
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
