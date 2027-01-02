import type { Terminal as Xterm } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Alerts } from "./alerts.ts";
import { App, type AppState } from "./app.ts";
import type { Machine } from "./machine.ts";
import { goToList } from "./navigation.ts";
import { findTerminal } from "./overview.ts";
import { Screen, type ScreenInput } from "./screen.ts";
import { Store } from "./store.ts";
import { FakeHub, type FakeSocket, settle, terminal } from "./test/fake-hub.ts";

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

/** ブラウザの履歴。「戻る」は、あとから popstate で知らされる。 */
class FakeHistory {
  entries: unknown[] = [null];
  get state(): unknown {
    return this.entries.at(-1);
  }
  pushState(state: unknown): void {
    this.entries.push(state);
  }
  replaceState(state: unknown): void {
    this.entries[this.entries.length - 1] = state;
  }
  back(): void {
    this.entries.pop();
    page.dispatchEvent(new Event("popstate"));
  }
}

let hub: FakeHub;
let page: EventTarget;
let browserDocument: EventTarget & { visibilityState: string };
let browserHistory: FakeHistory;
/** ページを閉じても残るもの。 */
let stored: Map<string, string>;

beforeEach(() => {
  vi.useFakeTimers();
  hub = new FakeHub();
  hub.terminals = [terminal("t1"), terminal("t2")];
  hub.machines = async () => ({ ok: true, status: 200, json: async () => ({ machines: ["box", "asleep"] }) });
  page = new EventTarget();
  browserDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
  browserHistory = new FakeHistory();
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("document", browserDocument);
  vi.stubGlobal("history", browserHistory);
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function start() {
  // 置いてから大きさがわかるまでの代わり。
  const createScreen = (input: ScreenInput) => {
    queueMicrotask(() => input.fitted({ cols: 80, rows: 24 }));
    return new Screen(input);
  };
  const app = new App(new Store(false), createScreen);
  await settle();
  return app;
}

function readyOf(app: App): Extract<AppState, { kind: "ready" }> {
  const state = app.state.get();
  if (state.kind !== "ready") throw new Error(`一覧が読めていない: ${state.kind}`);
  return state;
}

async function startReady() {
  const before = hub.sockets.length;
  const app = await start();
  const { workspace } = readyOf(app);
  const [box, asleep] = workspace.machines as [Machine, Machine];
  const { panes } = workspace;
  const [boxSocket, asleepSocket] = hub.sockets.slice(before) as [FakeSocket, FakeSocket];
  boxSocket.open();
  await settle();
  /** 人が一覧から選んだ。 */
  const choose = async (address: string) => {
    const found = findTerminal(workspace.state.get().sources, { machine: "box", address });
    if (!found) throw new Error(`${address} が一覧にない`);
    workspace.openTerminal(found);
    await settle();
    if (!panes.active) throw new Error(`${address} を開いていない`);
    return panes.active;
  };
  return { app, panes, choose, box, asleep, boxSocket, asleepSocket };
}

const refusal = (status: number, body: object) => async () => ({ ok: false, status, json: async () => body });
const signInPage = async () => ({ ok: false, status: 0, type: "opaqueredirect" as const });

const MINUTE = 60_000;
const setVisibility = (visibility: "visible" | "hidden") => {
  browserDocument.visibilityState = visibility;
  browserDocument.dispatchEvent(new Event("visibilitychange"));
};
/** 人がこのページを触った。既定は、画面を押したとき。 */
const touch = (event: Event = new Event("pointerdown", { cancelable: true })) => {
  page.dispatchEvent(event);
  return event;
};

describe("マシンの一覧", () => {
  test("Hub にある全部のマシンに、別々につなぐ", async () => {
    const { box, asleep, asleepSocket } = await startReady();
    asleepSocket.open();
    asleepSocket.drop(4003);
    await settle();
    expect(hub.sockets.slice(0, 2).map(({ machine }) => machine)).toEqual(["box", "asleep"]);
    expect([box.state.get().kind, asleep.state.get().kind]).toEqual(["online", "waiting"]);
  });

  test("ログインが要るなら、どのマシンにもつながず、自分では試し直さない", async () => {
    hub.machines = async () => ({ ok: false, status: 403 });
    const app = await start();
    expect(app.state.get()).toEqual({ kind: "signInNeeded" });
    hub.machines = async () => {
      throw new Error("試し直した");
    };
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(app.state.get()).toEqual({ kind: "signInNeeded" });
    expect(hub.sockets).toEqual([]);
  });

  const misconfigured = refusal(500, { reason: "misconfigured", problem: "ACCESS_AUD に…を書く" });

  test("Hub の設定が間違っていたら、直すところを伝えて、自分では試し直さない", async () => {
    hub.machines = misconfigured;
    const app = await start();
    expect(app.state.get()).toEqual({ kind: "misconfigured", problem: "ACCESS_AUD に…を書く" });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(app.state.get().kind).toBe("misconfigured");
  });

  test("番号を送ったときや、登録を外そうとしたときに、設定が間違っているとわかっても同じ", async () => {
    hub.posted = misconfigured;
    const { app: leaving } = await startReady();
    await leaving.unregister("this");
    hub.machines = refusal(403, { reason: "register" });
    const registering = await start();
    await registering.register("123456");
    for (const app of [leaving, registering]) {
      expect(app.state.get()).toEqual({ kind: "misconfigured", problem: "ACCESS_AUD に…を書く" });
    }
    expect(hub.visits).toEqual([]);
  });

  test("Hub に届かなければ、届くまで試す", async () => {
    const { machines } = hub;
    hub.machines = async () => Promise.reject(new TypeError("Failed to fetch"));
    const app = await start();
    expect(app.state.get().kind).toBe("unreachable");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(app.state.get().kind).toBe("unreachable");
    hub.machines = machines;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(app.state.get().kind).toBe("ready");
  });
});

describe("登録", () => {
  async function startUnregistered() {
    const { machines } = hub;
    hub.machines = refusal(403, { reason: "register" });
    const app = await start();
    expect(app.state.get()).toEqual({ kind: "registrationNeeded", attempt: { kind: "none" } });
    expect(hub.sockets).toEqual([]);
    return { app, letIn: () => (hub.machines = machines) };
  }

  const attempt = (app: App) => {
    const state = app.state.get();
    return state.kind === "registrationNeeded" ? state.attempt : state;
  };

  test("番号が通れば、マシンにつなぐ", async () => {
    const { app, letIn } = await startUnregistered();
    letIn();
    await app.register("123456");
    expect(hub.posts).toEqual([["/api/register", { code: "123456", browser: "Browser" }]]);
    expect(app.state.get().kind).toBe("ready");
    expect(hub.sockets).toHaveLength(2);
  });

  test.each(["123 456", " 123456\n", "１２３４５６"])("%j は 123456 として送る", async (text) => {
    const { app } = await startUnregistered();
    await app.register(text);
    expect(hub.posts).toEqual([["/api/register", { code: "123456", browser: "Browser" }]]);
  });

  test.each(["", "12345", "1234567", "12345a", "-12345"])("%j は番号でないので、送らない", async (text) => {
    const { app } = await startUnregistered();
    await app.register(text);
    expect(attempt(app)).toEqual({ kind: "notACode" });
    expect(hub.posts).toEqual([]);
  });

  test.each([
    ["番号が違う", refusal(403, { reason: "wrongCode" }), { kind: "wrongCode" }],
    ["Hub が失敗した", refusal(503, { reason: "unavailable" }), { kind: "failed" }],
    ["Hub に届かない", async () => Promise.reject(new TypeError("Failed to fetch")), { kind: "failed" }],
  ])("%sなら、そう伝えて、もう一度試せる", async (_, posted, expected) => {
    const { app, letIn } = await startUnregistered();
    hub.posted = posted;
    await app.register("123456");
    expect(attempt(app)).toEqual(expected);
    hub.posted = async () => ({ ok: true, status: 204 });
    letIn();
    await app.register("654321");
    expect(app.state.get().kind).toBe("ready");
  });

  test("止められていれば、いつまでかを伝える", async () => {
    const { app } = await startUnregistered();
    hub.posted = refusal(429, { reason: "locked", retryAfterSeconds: 900 });
    await app.register("123456");
    expect(attempt(app)).toEqual({ kind: "locked", until: Date.now() + 15 * 60_000 });
  });

  test.each([
    ["401", refusal(401, { reason: "signIn" })],
    ["ログインの画面への転送", signInPage],
  ])("番号を送ったときにログインが切れていたら（%s）、ログインを頼む", async (_, posted) => {
    const { app } = await startUnregistered();
    hub.posted = posted;
    await app.register("123456");
    expect(app.state.get()).toEqual({ kind: "signInNeeded" });
  });

  test("答えを待つ間にもう一度押しても、番号を 2 度送らない", async () => {
    const { app } = await startUnregistered();
    const first = app.register("123456");
    expect(attempt(app)).toEqual({ kind: "sending" });
    await Promise.all([first, app.register("123456")]);
    expect(hub.posts).toHaveLength(1);
  });

  test.each([
    ["このブラウザ", "this", "/api/unregister"],
    ["すべてのブラウザ", "all", "/api/unregister-all"],
  ] as const)("%sの登録を外したら、端末を捨ててから、Access からもログアウトする", async (_, browsers, path) => {
    const { app } = await startReady();
    expect(await app.unregister(browsers)).toBe(true);
    expect(hub.posts).toEqual([[path, null]]);
    expect(app.state.get()).toEqual({ kind: "registrationNeeded", attempt: { kind: "none" } });
    expect(hub.visits).toEqual(["/cdn-cgi/access/logout"]);
  });

  test("アプリとして開いていれば、ログアウトのあとに、このアプリに戻してもらう", async () => {
    const { app } = await startReady();
    hub.standalone = true;
    await app.unregister("this");
    expect(hub.visits).toEqual(["/cdn-cgi/access/logout?returnTo=https%3A%2F%2Fhub.example.com"]);
  });

  test.each(["this", "all"] as const)("外そうとしたときにログインが切れていたら、まだ外せていないと伝えて、ログインを頼む（%s）", async (browsers) => {
    const { app } = await startReady();
    hub.posted = signInPage;
    expect(await app.unregister(browsers)).toBe(true);
    expect(app.state.get()).toEqual({ kind: "signInNeeded", unregistering: browsers });
    expect(hub.visits).toEqual([]);
  });

  test("すべてを外そうとしたときに、このブラウザの登録がなくなっていたら、外せたことにせず、登録し直しを頼む", async () => {
    const { app, boxSocket } = await startReady();
    hub.posted = refusal(403, { reason: "register" });
    expect(await app.unregister("all")).toBe(true);
    expect(attempt(app)).toEqual({ kind: "unregisterRefused" });
    expect(boxSocket.closedByPage).toBe(true);
    expect(hub.visits).toEqual([]);
    hub.posted = async () => ({ ok: true, status: 204 });
    await app.register("123456");
    expect(app.state.get().kind).toBe("ready");
  });

  test.each(["this", "all"] as const)("Hub が失敗したら、外せたことにせず、端末も使い続けられる（%s）", async (browsers) => {
    const { app, boxSocket } = await startReady();
    hub.posted = refusal(503, { reason: "unavailable" });
    expect(await app.unregister(browsers)).toBe(false);
    expect(app.state.get().kind).toBe("ready");
    expect(hub.visits).toEqual([]);
    expect(boxSocket.closedByPage).toBe(false);
  });
});

describe("登録を外すように頼んだ答えが、届かないとき", () => {
  const unregistered = refusal(403, { reason: "register" });
  const noAnswer = async () => Promise.reject(new TypeError("Failed to fetch"));
  const PLAIN = { kind: "registrationNeeded", attempt: { kind: "none" } };
  const LOGOUT = "/cdn-cgi/access/logout";
  /** 登録がなくなっていたときの終わり方。すべてなら、ほかのブラウザの登録が残っているかもしれないので、人に任せる。 */
  const ENDS = [
    ["this", { screen: PLAIN, visits: [LOGOUT] }],
    ["all", { screen: { kind: "registrationNeeded", attempt: { kind: "unregisterRefused" } }, visits: [] }],
  ] as const;
  const endOf = (app: App) => ({ screen: app.state.get(), visits: hub.visits });

  /** 登録がなくなったブラウザの接続を、Hub が切り、つなぎ直しも断る。 */
  async function cut(socket: FakeSocket): Promise<void> {
    hub.machines = unregistered;
    socket.drop(1011);
    await vi.advanceTimersByTimeAsync(1_000);
    hub.latest.drop();
    await settle();
  }

  /** 頼んだが、答えがなく、Hub にもう一度聞くこともできなかったところ。 */
  async function startUnsure(browsers: "this" | "all") {
    const tab = await startReady();
    const { machines } = hub;
    hub.posted = noAnswer;
    hub.machines = noAnswer;
    expect(await tab.app.unregister(browsers)).toBe(false);
    await settle();
    expect(tab.app.state.get().kind).toBe("ready");
    return { ...tab, letIn: () => (hub.machines = machines) };
  }

  test.each(ENDS)("登録がまだあるかを Hub に聞き、なくなっていれば、接続が切れるのを待たずに終える（%s）", async (browsers, end) => {
    const { app } = await startReady();
    hub.posted = noAnswer;
    hub.machines = unregistered;
    await app.unregister(browsers);
    await settle();
    expect(endOf(app)).toEqual(end);
  });

  test.each(ENDS)("答えを待つ間に、先に接続を断られても、同じに終える（%s）", async (browsers, end) => {
    const { app, boxSocket } = await startReady();
    const { promise, reject } = Promise.withResolvers<Partial<Response>>();
    hub.posted = () => promise;
    const asked = app.unregister(browsers);
    await cut(boxSocket);
    expect(endOf(app)).toEqual(end);
    reject(new TypeError("Failed to fetch"));
    await asked;
    await settle();
    expect(endOf(app)).toEqual(end);
  });

  test.each(ENDS)("答えがないとわかってから接続を断られても、同じに終える（%s）", async (browsers, end) => {
    const { app, boxSocket } = await startUnsure(browsers);
    await cut(boxSocket);
    expect(endOf(app)).toEqual(end);
  });

  test.each(ENDS)("ほかのタブが先に断られても、頼んだタブは同じに終える（%s）", async (browsers, end) => {
    const other = await startReady();
    const { app } = await startUnsure(browsers);
    await cut(other.boxSocket);
    expect(endOf(app)).toEqual(end);
    expect(other.app.state.get()).toEqual(PLAIN);
  });

  test("先に接続を断られたあとで、すべて外せたと答えが届いたら、ログアウトする", async () => {
    const { app, boxSocket } = await startReady();
    const { promise, resolve } = Promise.withResolvers<Partial<Response>>();
    hub.posted = () => promise;
    const asked = app.unregister("all");
    await cut(boxSocket);
    expect(hub.visits).toEqual([]);
    resolve({ ok: true, status: 204 });
    await asked;
    expect(hub.visits).toEqual([LOGOUT]);
  });

  describe("頼んだことを忘れ、あとで登録が切れても、勝手にログアウトしない", () => {
    test.each(["this", "all"] as const)("「やめる」を押した（%s）", async (browsers) => {
      const { app, boxSocket } = await startUnsure(browsers);
      app.keepRegistration();
      await cut(boxSocket);
      expect(endOf(app)).toEqual({ screen: PLAIN, visits: [] });
    });

    test("登録がなくなったとわかって、登録し直した", async () => {
      const { app, boxSocket } = await startReady();
      const { machines } = hub;
      const { promise, reject } = Promise.withResolvers<Partial<Response>>();
      hub.posted = () => promise;
      const asked = app.unregister("all");
      await cut(boxSocket);
      reject(new TypeError("Failed to fetch"));
      await asked;
      hub.posted = async () => ({ ok: true, status: 204 });
      hub.machines = machines;
      await app.register("123456");
      expect(app.state.get().kind).toBe("ready");
      hub.latest.open();
      await settle();
      await cut(hub.latest);
      expect(endOf(app)).toEqual({ screen: PLAIN, visits: [] });
    });

    test("すぐに聞いて、登録がまだあるとわかった", async () => {
      const { app, boxSocket } = await startReady();
      hub.posted = refusal(503, { reason: "unavailable" });
      expect(await app.unregister("this")).toBe(false);
      await settle();
      await cut(boxSocket);
      expect(endOf(app)).toEqual({ screen: PLAIN, visits: [] });
    });

    test.each([
      ["ネットワークが戻ったとき", async () => void page.dispatchEvent(new Event("online"))],
      ["5 分ごとの確かめ", () => vi.advanceTimersByTimeAsync(5 * MINUTE)],
    ])("%sに、登録がまだあるとわかった", async (_, wait) => {
      const { app, boxSocket, letIn } = await startUnsure("this");
      letIn();
      await wait();
      await settle();
      await cut(boxSocket);
      expect(endOf(app)).toEqual({ screen: PLAIN, visits: [] });
    });
  });

  test("頼む前や、答えを待つ間に聞いた「まだある」では、頼んだことを忘れない", async () => {
    const { app, boxSocket, letIn } = await startUnsure("this");
    const late = Promise.withResolvers<void>();
    letIn();
    const { machines } = hub;
    hub.machines = () => late.promise.then(machines);
    page.dispatchEvent(new Event("online"));
    const second = Promise.withResolvers<Partial<Response>>();
    hub.posted = () => second.promise;
    const asked = app.unregister("this");
    late.resolve();
    page.dispatchEvent(new Event("online"));
    await settle();
    await cut(boxSocket);
    expect(endOf(app)).toEqual({ screen: PLAIN, visits: [LOGOUT] });
    second.reject(new TypeError("Failed to fetch"));
    await asked;
  });
});

describe("Hub に入れてもらえなくなったら", () => {
  /** 端末を開き、中身が写っていて、入力欄にも書きかけの文があるタブ。 */
  async function openTab() {
    const tab = await startReady();
    const pane = await tab.choose("t1");
    const [attach] = tab.boxSocket.attaches;
    if (!attach) throw new Error("端末につないでいない");
    attach.accept();
    tab.boxSocket.data(attach.channel, `${"history\r\n".repeat(100)}secret`);
    await settle();
    const buffer = created.at(-1)?.buffer.active;
    if (!buffer) throw new Error("xterm が作られていない");
    /** 遡れる行も含めた、xterm の中身。 */
    const kept = () => Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true)).join("");
    expect(kept()).toMatch(/^(history){100}secret$/);
    pane.draft = "half-written secret";
    return { ...tab, pane, channel: attach.channel, kept };
  }

  /** 端末の中身も、書きかけの文も、接続も、つなぎ直しも残っていない。 */
  async function expectDropped({ pane, panes, kept }: Awaited<ReturnType<typeof openTab>>): Promise<void> {
    // タイマーの中で頼まれた xterm の書き込みは、1 ミリ秒あとになる。
    await vi.advanceTimersByTimeAsync(1);
    expect(kept()).toBe("");
    expect(pane.draft).toBe("");
    expect([pane.state.get().kind, panes.active]).toEqual(["closed", null]);
    expect(hub.sockets.every(({ closedByPage, readyState }) => closedByPage || readyState === 3)).toBe(true);
    const before = hub.sockets.length;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(hub.sockets).toHaveLength(before);
  }

  test.each([
    ["登録が切れた", refusal(403, { reason: "register" }), { kind: "registrationNeeded", attempt: { kind: "none" } }],
    ["ログインが切れた", signInPage, { kind: "signInNeeded" }],
  ])("%sとわかったとき、どのマシンの中身も捨てて、その画面に移る", async (_, refused, screen) => {
    const tab = await openTab();
    hub.machines = refused;
    tab.boxSocket.drop(1011);
    await vi.advanceTimersByTimeAsync(1_000);
    hub.latest.drop();
    await settle();
    expect(tab.app.state.get()).toEqual(screen);
    await expectDropped(tab);
  });

  test.each(["this", "all"] as const)("1 つのタブで登録を外すと（%s）、ほかのタブも、切れるのを待たずに中身を捨てる", async (browsers) => {
    const other = await openTab();
    const { app } = await startReady();
    await app.unregister(browsers);
    await settle();
    expect(other.app.state.get()).toEqual({ kind: "registrationNeeded", attempt: { kind: "none" } });
    expect(browserHistory.state).toBe("list");
    await expectDropped(other);
  });

  describe("接続がなくて、断られることがなくても", () => {
    /** 5 分隠れて、接続を休んでいるタブ。 */
    async function openPausedTab() {
      const tab = await openTab();
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect([tab.box, tab.asleep].map(({ state }) => state.get().kind)).toEqual(["paused", "paused"]);
      return tab;
    }

    test.each([
      ["登録が切れた", refusal(403, { reason: "register" }), { kind: "registrationNeeded", attempt: { kind: "none" } }],
      ["ログインが切れた", signInPage, { kind: "signInNeeded" }],
    ])("%sら、隠れたまま、5 分までに中身を捨て、ほかのタブにも伝える", async (_, refused, screen) => {
      const tab = await openPausedTab();
      await vi.advanceTimersByTimeAsync(MINUTE);
      // つながったままなので、自分では気づかない。
      const other = await startReady();
      other.asleepSocket.drop(4001);
      const before = hub.sockets.length;
      hub.machines = refused;
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      expect([tab, other].map(({ app }) => app.state.get())).toEqual([screen, screen]);
      expect(hub.sockets).toHaveLength(before);
      await expectDropped(tab);
    });

    test("どのマシンにもつなげず、止まっていても、5 分までに中身を捨てる", async () => {
      const tab = await openTab();
      tab.asleepSocket.drop(4001);
      tab.boxSocket.drop(4002);
      await settle();
      expect([tab.box, tab.asleep].map(({ state }) => state.get().kind)).toEqual(["stopped", "stopped"]);
      hub.machines = refusal(403, { reason: "register" });
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(tab.app.state.get().kind).toBe("registrationNeeded");
      await expectDropped(tab);
    });

    test.each([
      ["見えるようになった", () => setVisibility("visible")],
      ["ネットワークが戻った", () => page.dispatchEvent(new Event("online"))],
    ])("%sら、5 分も、つなぎ直しを断られるのも待たずに捨てる", async (_, wake) => {
      const tab = await openPausedTab();
      hub.machines = refusal(403, { reason: "register" });
      wake();
      await settle();
      expect(tab.app.state.get().kind).toBe("registrationNeeded");
      await expectDropped(tab);
    });

    test("Hub に届かないか、まだ入れてもらえるなら、中身も一覧もそのまま。聞くのは 1 日に 288 回", async () => {
      const tab = await openPausedTab();
      const { machines } = hub;
      let asked = 0;
      hub.machines = async () => {
        asked++;
        return asked % 2 === 0 ? machines() : Promise.reject(new TypeError("Failed to fetch"));
      };
      const before = hub.sockets.length;
      await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
      expect(asked).toBe(288);
      expect(hub.sockets).toHaveLength(before);
      expect(tab.kept()).toMatch(/secret$/);
      setVisibility("visible");
      hub.sockets[before]?.open();
      await settle();
      expect(tab.box.state.get().kind).toBe("online");
    });

    test("聞いた答えが遅れて届いても、登録し直した画面に関わらない", async () => {
      const { app } = await openPausedTab();
      const { machines } = hub;
      const { promise: late, resolve: answer } = Promise.withResolvers<Partial<Response>>();
      hub.machines = () => late;
      page.dispatchEvent(new Event("online"));
      await app.unregister("this");
      hub.machines = machines;
      await app.register("123456");
      answer({ ok: false, status: 401 });
      await settle();
      expect(app.state.get().kind).toBe("ready");
    });

    test("つながっているマシンがあれば、そこで断られるので、別には聞かない", async () => {
      const { asleepSocket } = await openTab();
      asleepSocket.drop(4001);
      let asked = 0;
      hub.machines = async () => {
        asked++;
        return { ok: false, status: 401 };
      };
      // 人が触っている間は、つながったまま。
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(20 * MINUTE);
        touch();
      }
      expect(asked).toBe(0);
    });
  });

  test("届いたばかりで、まだ写していない中身も残らない", async () => {
    const tab = await openTab();
    tab.boxSocket.data(tab.channel, "more secret");
    await tab.app.unregister("this");
    await expectDropped(tab);
  });

  test("1 つのタブで登録し直すと、ほかのタブも使えるようになる", async () => {
    const [one, two] = [await startReady(), await startReady()];
    const { machines } = hub;
    hub.machines = refusal(403, { reason: "register" });
    await one.app.unregister("this");
    await settle();
    expect(two.app.state.get().kind).toBe("registrationNeeded");
    hub.machines = machines;
    await one.app.register("123456");
    await settle();
    expect([one, two].map(({ app }) => app.state.get().kind)).toEqual(["ready", "ready"]);
  });

  test("捨てたマシンに遅れて届いた答えは、登録し直した画面に関わらない", async () => {
    const { app, boxSocket } = await startReady();
    const { machines } = hub;
    const { promise: late, resolve: answer } = Promise.withResolvers<Partial<Response>>();
    hub.machines = () => late;
    boxSocket.drop(1011);
    await vi.advanceTimersByTimeAsync(1_000);
    hub.latest.drop();
    await app.unregister("this");
    hub.machines = machines;
    await app.register("123456");
    answer({ ok: false, status: 401 });
    await settle();
    expect(app.state.get().kind).toBe("ready");
  });
});

describe("画面が隠れている間", () => {
  const openSockets = () => hub.sockets.filter(({ closedByPage, readyState }) => !closedByPage && readyState < 2).length;

  test("5 分で接続を切り、見えたらすぐに、同じ端末に resumed で戻る。失敗には見せない", async () => {
    const { choose, box, boxSocket } = await startReady();
    const pane = await choose("t1");
    boxSocket.attaches[0]?.accept();
    await settle();
    const seen: string[] = [];
    box.state.subscribe(({ kind }) => seen.push(kind));

    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(boxSocket.closedByPage).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(openSockets()).toBe(0);
    const before = hub.sockets.length;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    page.dispatchEvent(new Event("online"));
    expect(hub.sockets).toHaveLength(before);

    setVisibility("visible");
    expect(hub.sockets.slice(before).map(({ machine }) => machine)).toEqual(["box", "asleep"]);
    const socket = hub.sockets[before];
    socket?.open();
    await settle();
    expect(socket?.attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
    socket?.attaches[0]?.accept();
    await settle();
    expect(pane.state.get()).toMatchObject({ kind: "open" });
    expect(seen).toEqual(["paused", "connecting", "online"]);
  });

  describe("ファイルを送っていれば", () => {
    /** 送り始めてから画面を隠した。core は、届いたかたまりに答えていない。 */
    async function hideWhileSending() {
      const { choose, box, boxSocket } = await startReady();
      const pane = await choose("t1");
      boxSocket.attaches[0]?.accept();
      await settle();
      hub.files.holding = true;
      pane.files.send([{ file: new File(["x"], "a.txt"), isFolder: false }]);
      await vi.waitUntil(() => hub.files.received > 0);
      setVisibility("hidden");
      return { pane, box, boxSocket, channel: boxSocket.attaches[0]?.channel ?? 0 };
    }

    test("そのマシンだけは 5 分たっても切らず、送り終えて場所を貼り付けたら、すぐに切る", async () => {
      const { pane, box, boxSocket, channel } = await hideWhileSending();
      await vi.advanceTimersByTimeAsync(12 * MINUTE);
      expect([openSockets(), box.state.get().kind]).toEqual([1, "online"]);
      hub.files.release();
      await settle();
      expect(boxSocket.typed(channel)).toBe("/state/files/t1/a.txt ");
      expect(pane.files.state.get().kind).toBe("idle");
      expect([openSockets(), box.state.get().kind]).toEqual([0, "paused"]);
    });

    test("送れないまま 30 分たったら切る。見えたら、送れなかったとわかる", async () => {
      const { pane, box } = await hideWhileSending();
      await vi.advanceTimersByTimeAsync(30 * MINUTE - 1);
      expect(openSockets()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect([openSockets(), box.state.get().kind]).toEqual([0, "paused"]);
      expect(pane.files.state.get()).toMatchObject({ kind: "failed", failures: [{ name: "a.txt", why: "disconnected" }] });
    });
  });

  test("隠れている間は、知らせの「完了」を消さずにおき、見えたら数え始める。隠れたまま開いたページも同じ", async () => {
    const { app } = await startReady();
    const hold = vi.spyOn(readyOf(app).workspace.alerts, "hold");
    setVisibility("hidden");
    setVisibility("visible");
    expect(hold.mock.calls).toEqual([
      ["page", true],
      ["page", false],
    ]);

    browserDocument.visibilityState = "hidden";
    const opening = vi.spyOn(Alerts.prototype, "hold");
    await start();
    setVisibility("visible");
    expect(opening.mock.calls).toEqual([
      ["page", true],
      ["page", false],
    ]);
  });

  test("5 分にならないうちに見えたら切らず、次に隠れたときに、また 5 分数える", async () => {
    const { boxSocket } = await startReady();
    for (let i = 0; i < 5; i++) {
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
    }
    expect(boxSocket.closedByPage).toBe(false);
  });

  test("止まっていたページで、見えた知らせより先に遅れたタイマーが動いても、切らない", async () => {
    const { boxSocket } = await startReady();
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    browserDocument.visibilityState = "visible";
    await vi.advanceTimersByTimeAsync(1);
    setVisibility("visible");
    expect(boxSocket.closedByPage).toBe(false);
  });

  test("隠れたまま開いたページも、そのあとで Hub に届いたときも、5 分あまりで切る", async () => {
    const { machines } = hub;
    browserDocument.visibilityState = "hidden";
    hub.machines = async () => Promise.reject(new TypeError("Failed to fetch"));
    await start();
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    hub.machines = machines;
    while (hub.sockets.length === 0) await vi.advanceTimersByTimeAsync(1_000);
    for (const socket of hub.sockets) socket.open();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(openSockets()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(hub.sockets).toHaveLength(2);
    setVisibility("visible");
    expect(openSockets()).toBe(2);
  });
});

describe("人の操作がない間", () => {
  const IDLE = 30 * MINUTE;

  /** 端末を 1 つ開き、core が答えたところ。 */
  async function watching() {
    const started = await startReady();
    const pane = await started.choose("t1");
    const attach = started.boxSocket.attaches[0];
    attach?.accept();
    await settle();
    return { ...started, pane, channel: attach?.channel ?? 0 };
  }

  test("操作がないまま 30 分たったら、見えていても休ませる", async () => {
    const { box, asleep, boxSocket } = await startReady();
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(boxSocket.closedByPage).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect([box, asleep].map(({ state }) => state.get())).toEqual([
      { kind: "paused", reason: "idle" },
      { kind: "paused", reason: "idle" },
    ]);
    expect(boxSocket.closedByPage).toBe(true);
  });

  test("30 分たつ前に操作があれば、そこから数え直す", async () => {
    const { box, boxSocket } = await startReady();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(IDLE - MINUTE);
      touch();
    }
    expect([boxSocket.closedByPage, box.state.get().kind]).toEqual([false, "online"]);
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(box.state.get()).toEqual({ kind: "paused", reason: "idle" });
  });

  test.each(["keydown", "pointerdown", "pointermove", "wheel", "touchstart"])("%s は、操作に数える", async (type) => {
    const { box } = await startReady();
    await vi.advanceTimersByTimeAsync(IDLE - MINUTE);
    touch(new Event(type, { cancelable: true }));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(box.state.get().kind).toBe("online");
  });

  // 24 時間分のタイマーを動かすので、込み合ったマシンでは 5 秒を超える。
  test("ときどき触っていれば、1 日たっても切らない", { timeout: 60_000 }, async () => {
    const { boxSocket } = await startReady();
    for (let i = 0; i < 50; i++) {
      await vi.advanceTimersByTimeAsync(IDLE - MINUTE);
      touch();
    }
    expect(boxSocket.closedByPage).toBe(false);
  });

  test("端末の出力と、30 秒の合図では、休むのを延ばさない", async () => {
    const { box, boxSocket, channel } = await watching();
    for (let i = 0; i < 29; i++) {
      boxSocket.data(channel, "x");
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(box.state.get().kind).toBe("online");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(box.state.get()).toEqual({ kind: "paused", reason: "idle" });
  });

  test("休んだあと、操作でつなぎ直して、見ていた端末に resumed で戻る", async () => {
    const { pane, box } = await watching();
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(box.state.get()).toEqual({ kind: "paused", reason: "idle" });

    // ネットワークが戻っただけでは、つなぎ直さない。
    const before = hub.sockets.length;
    page.dispatchEvent(new Event("online"));
    await settle();
    expect(hub.sockets).toHaveLength(before);

    touch();
    const socket = hub.sockets[before];
    socket?.open();
    await settle();
    expect(socket?.attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
    socket?.attaches[0]?.accept();
    await settle();
    expect(pane.state.get()).toMatchObject({ kind: "open" });
    expect(box.state.get().kind).toBe("online");
  });

  test("つなぎ直すきっかけになったキーは、端末に送らない", async () => {
    await watching();
    const reached: string[] = [];
    // 端末の画面もボタンも、window より内側で受け取る。
    page.addEventListener("keydown", () => reached.push("key"), { capture: true });

    await vi.advanceTimersByTimeAsync(IDLE);
    const key = touch(new Event("keydown", { cancelable: true }));
    expect([key.defaultPrevented, reached]).toEqual([true, []]);

    const socket = hub.latest;
    socket.open();
    await settle();
    socket.attaches[0]?.accept();
    await settle();
    expect(socket.typed(socket.attaches[0]?.channel ?? 0)).toBe("");
  });

  test("休んでいないときのキーは、そのまま端末に届く", async () => {
    await watching();
    const reached: string[] = [];
    page.addEventListener("keydown", () => reached.push("key"), { capture: true });
    const key = touch(new Event("keydown", { cancelable: true }));
    expect([key.defaultPrevented, reached]).toEqual([false, ["key"]]);
  });

  describe("ファイルを送っていれば", () => {
    /** 送り始めてから、誰も触らなくなった。core は、届いたかたまりに答えていない。 */
    async function sendThenLeave() {
      const { pane, box, boxSocket, channel } = await watching();
      hub.files.holding = true;
      pane.files.send([{ file: new File(["x"], "a.txt"), isFolder: false }]);
      await vi.waitUntil(() => hub.files.received > 0);
      return { pane, box, boxSocket, channel };
    }

    test("そのマシンだけは 30 分たっても切らず、送り終えたら、すぐに切る", async () => {
      const { box, boxSocket, channel } = await sendThenLeave();
      await vi.advanceTimersByTimeAsync(IDLE + 5 * MINUTE);
      expect(box.state.get().kind).toBe("online");
      hub.files.release();
      await settle();
      expect(boxSocket.typed(channel)).toBe("/state/files/t1/a.txt ");
      expect(box.state.get()).toEqual({ kind: "paused", reason: "idle" });
    });

    test("切れていないので、30 分すぎに押したキーは、そのまま端末に届く", async () => {
      const { boxSocket } = await sendThenLeave();
      await vi.advanceTimersByTimeAsync(IDLE + 5 * MINUTE);
      const reached: string[] = [];
      page.addEventListener("keydown", () => reached.push("key"), { capture: true });
      const key = touch(new Event("keydown", { cancelable: true }));
      expect([key.defaultPrevented, reached]).toEqual([false, ["key"]]);
      expect(boxSocket.closedByPage).toBe(false);
    });

    test("送れないまま 30 分たったら切る", async () => {
      const { pane, box } = await sendThenLeave();
      await vi.advanceTimersByTimeAsync(IDLE + 25 * MINUTE);
      expect(box.state.get().kind).toBe("online");
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(box.state.get()).toEqual({ kind: "paused", reason: "idle" });
      expect(pane.files.state.get()).toMatchObject({ kind: "failed", failures: [{ name: "a.txt", why: "disconnected" }] });
    });
  });
});

describe("待っている途中で", () => {
  /** 何度も失敗して、次まで長く待っているところ。 */
  async function waiting() {
    const { asleepSocket } = await startReady();
    asleepSocket.drop();
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      hub.latest.drop();
    }
    await settle();
    return hub.sockets.length;
  }

  test("画面が見えるようになったら、すぐにつなぐ。隠れたときは、つながない", async () => {
    const before = await waiting();
    browserDocument.visibilityState = "hidden";
    browserDocument.dispatchEvent(new Event("visibilitychange"));
    expect(hub.sockets).toHaveLength(before);
    browserDocument.visibilityState = "visible";
    browserDocument.dispatchEvent(new Event("visibilitychange"));
    expect(hub.sockets).toHaveLength(before + 1);
  });

  test.each(["online", "pageshow"])("ブラウザが %s を伝えたら、すぐにつなぐ", async (type) => {
    const before = await waiting();
    page.dispatchEvent(new Event(type));
    expect(hub.sockets).toHaveLength(before + 1);
  });
});

describe("開いている端末と、ブラウザの履歴", () => {
  test("端末を何度切り替えても、「戻る」1 回で一覧に戻り、端末から離れる", async () => {
    const { choose, panes, boxSocket } = await startReady();
    await choose("t1");
    const pane = await choose("t2");
    const last = boxSocket.attaches.at(-1);
    last?.accept();
    await settle();
    expect([pane.target.address, pane.state.get().kind]).toEqual(["t2", "open"]);

    goToList();
    expect([panes.shown.size, pane.state.get().kind]).toEqual([0, "closed"]);
    expect(boxSocket.frames).toContainEqual({ channel: last?.channel, kind: "close", reason: null });
    expect(browserHistory.entries).toEqual(["list"]);
  });

  test("ページを開き直したら、開いていた端末に resumed でつなぎ直す", async () => {
    browserHistory.entries = [null, { machine: "box", address: "t2" }];
    const { boxSocket } = await startReady();
    expect(boxSocket.attaches).toMatchObject([{ terminal: "t2", resumed: true }]);
  });

  describe("ページを閉じてから、新しく開くと", () => {
    /** 端末を見てから閉じた。 */
    async function seeThenClose(address: string): Promise<void> {
      const { choose } = await startReady();
      await choose(address);
      browserHistory.entries = [null];
    }

    test("前に見ていた端末を resumed で開く。「戻る」1 回で一覧に戻れる", async () => {
      await seeThenClose("t2");
      const { panes, boxSocket } = await startReady();
      expect(boxSocket.attaches).toMatchObject([{ terminal: "t2", resumed: true }]);
      goToList();
      expect(panes.shown.size).toBe(0);
      expect(browserHistory.entries).toEqual(["list"]);
    });

    test("一覧に戻ってから読み直したのなら、一覧のまま", async () => {
      await seeThenClose("t2");
      browserHistory.entries = ["list"];
      expect((await startReady()).panes.shown.size).toBe(0);
    });

    test.each([
      ["登録がなくなっていたら", refusal(403, { reason: "register" })],
      ["ほかのタブで登録を外したら", null],
    ])("%s、前に見ていたものを残さない", async (_, refused) => {
      await seeThenClose("t2");
      expect(stored.size).toBe(1);
      if (refused) {
        hub.machines = refused;
        await start();
      } else {
        const { app } = await startReady();
        await app.unregister("this");
      }
      expect(stored.size).toBe(0);
    });

    test.each([
      ["記録が壊れている", () => stored.set([...stored.keys()][0] ?? "", '{"machine":7}')],
      ["設定から消えたマシン", () => stored.set([...stored.keys()][0] ?? "", '{"machine":"gone","tab":null,"address":"t1"}')],
      [
        "記録を禁じたブラウザ",
        () =>
          vi.stubGlobal("localStorage", {
            getItem() {
              throw new Error("禁じられている");
            },
          }),
      ],
    ])("%sなら、一覧から始まる", async (_, spoil) => {
      await seeThenClose("t2");
      spoil();
      const { panes, choose } = await startReady();
      expect(panes.shown.size).toBe(0);
      expect((await choose("t1")).target.address).toBe("t1");
    });
  });

  test("開いていた端末のマシンが設定から消えていたら、一覧に戻る", async () => {
    browserHistory.entries = [null, { machine: "gone", address: "t2" }];
    const { panes, boxSocket } = await startReady();
    expect(panes.shown.size).toBe(0);
    expect(boxSocket.attaches).toEqual([]);
    expect(browserHistory.state).toBe("list");
  });
});

test("通知を一覧が届いてから開き、なくなった端末や知らないマシンなら一覧に戻る", async () => {
  const app = await start();
  const { workspace } = readyOf(app);
  app.openPush({ machine: "box", address: "t2" });
  expect(workspace.panes.active).toBeNull();
  hub.sockets[0]!.open();
  await settle();
  expect(workspace.panes.active?.target.address).toBe("t2");
  app.openPush({ machine: "box", address: "t3" });
  await settle();
  expect(workspace.state.get().opened).toBeNull();
  app.openPush({ machine: "box", address: "t1" });
  expect(workspace.panes.active?.target.address).toBe("t1");
  app.openPush({ machine: "unknown", address: "t1" });
  expect(workspace.state.get().opened).toBeNull();
});

test("このブラウザの登録を外すと、ログアウト前に購読も外す", async () => {
  const { app } = await startReady();
  const unsubscribe = vi.fn(async () => true);
  const getSubscription = async () => ({ unsubscribe });
  const getRegistration = async () => ({ pushManager: { getSubscription } });
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration } });
  await app.unregister("this");
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

test.each([
  [401, "signIn", "signInNeeded"],
  [403, "register", "registrationNeeded"],
])("通知の設定を頼んで %i %s で断られたら、ログインか登録の画面に移る", async (status, reason, kind) => {
  const { app } = await startReady();
  vi.stubGlobal("fetch", async () => Response.json({ reason }, { status }));
  expect(await app.push("")).toBeNull();
  expect(app.state.get().kind).toBe(kind);
});

describe("通知で押した端末のマシンに、まだつながっていない", () => {
  test("つながる前に人が別の端末を開いたら、あとから引き戻さない", async () => {
    const { app, panes, choose, asleepSocket } = await startReady();
    app.openPush({ machine: "asleep", address: "t1" });
    await choose("t2");
    asleepSocket.open();
    await settle();
    expect([panes.active?.target.machine.name, panes.active?.target.address]).toEqual(["box", "t2"]);
  });

  test("つながる前に人が一覧に戻ったら、あとから開かない", async () => {
    const { app, panes, choose, asleepSocket } = await startReady();
    await choose("t2");
    app.openPush({ machine: "asleep", address: "t1" });
    goToList();
    asleepSocket.open();
    await settle();
    expect(panes.active).toBeNull();
  });

  test.each([
    [9_000, "asleep"],
    [11_000, "box"],
  ])("%i ミリ秒後につながったら、%s の端末を見ている", async (wait, name) => {
    const { app, panes, choose, asleepSocket } = await startReady();
    await choose("t2");
    app.openPush({ machine: "asleep", address: "t1" });
    await vi.advanceTimersByTimeAsync(wait);
    asleepSocket.open();
    await settle();
    expect(panes.active?.target.machine.name).toBe(name);
  });
});

test("裏にいた間に切れていて、新しい端末がまだ一覧になければ、つなぎ直してから開く", async () => {
  const { app, panes } = await startReady();
  setVisibility("hidden");
  await vi.advanceTimersByTimeAsync(20_000);
  hub.silent = true;
  hub.terminals = [...hub.terminals, terminal("t9")];
  setVisibility("visible");
  app.openPush({ machine: "box", address: "t9" });
  await settle();
  expect(panes.active).toBeNull();
  hub.silent = false;
  await vi.advanceTimersByTimeAsync(4_000);
  hub.sockets.at(-1)!.open();
  await settle();
  expect(panes.active?.target.address).toBe("t9");
});

test("購読をやめる返事が来なくても、3 秒でログアウトする", async () => {
  const { app } = await startReady();
  const getSubscription = async () => ({ unsubscribe: () => new Promise(() => {}) });
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription } }) } });
  void app.unregister("this");
  await vi.advanceTimersByTimeAsync(2_900);
  expect(hub.visits).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(200);
  expect(hub.visits).toHaveLength(1);
});

describe("通知で押した端末のマシンにつながる前に、見ていた端末の方が動いた", () => {
  const tab = (id: string, address: string) => ({ id, name: id, root: { id: `${id}-pane`, type: "block", content: { terminal: address } } });
  const arrange = (...tabs: ReturnType<typeof tab>[]) => hub.layout.write({ spaces: [{ id: "s", name: "s", tabs }] });
  const startAtT2 = async () => {
    arrange(tab("a", "t1"), tab("b", "t2"));
    const ready = await startReady();
    await ready.choose("t2");
    ready.app.openPush({ machine: "asleep", address: "t1" });
    return ready;
  };

  test("アプリが別のタブへ移しても、通知の端末を開く", async () => {
    const { panes, boxSocket, asleepSocket } = await startAtT2();
    arrange(tab("a", "t1"), tab("c", "t2"));
    boxSocket.documentChanged();
    await vi.advanceTimersByTimeAsync(300);
    asleepSocket.open();
    await settle();
    expect(panes.active?.target.machine.name).toBe("asleep");
  });

  test("端末が終わって隣のタブへ移っても、通知の端末を開く", async () => {
    const { panes, boxSocket, asleepSocket } = await startAtT2();
    boxSocket.event("finished", "t2", {});
    await vi.advanceTimersByTimeAsync(1_500);
    asleepSocket.open();
    await settle();
    expect(panes.active?.target.machine.name).toBe("asleep");
  });
});

test("登録が切れる前に押した通知の端末を、登録し直したあとに開かない", async () => {
  const { app, boxSocket } = await startReady();
  app.openPush({ machine: "asleep", address: "t1" });
  const { machines } = hub;
  hub.machines = refusal(403, { reason: "register" });
  boxSocket.drop(1011);
  await vi.advanceTimersByTimeAsync(1_000);
  hub.latest.drop();
  await settle();
  expect(app.state.get().kind).toBe("registrationNeeded");
  hub.machines = machines;
  hub.posted = async () => ({ ok: true, status: 204 });
  await app.register("123456");
  await settle();
  hub.sockets.at(-1)!.open();
  await settle();
  expect(readyOf(app).workspace.panes.active).toBeNull();
});

test("通知から開いたページで一覧が届くのが遅くても、前に見ていた端末ではなく、通知の端末を開く", async () => {
  await (await startReady()).choose("t2");
  browserHistory.entries = [null];
  const { machines } = hub;
  hub.machines = () => new Promise((resolve) => setTimeout(() => resolve(machines()), 11_000));
  const before = hub.sockets.length;
  const app = await start();
  app.openPush({ machine: "box", address: "t1" });
  await vi.advanceTimersByTimeAsync(11_500);
  hub.sockets[before]!.open();
  await settle();
  expect(readyOf(app).workspace.panes.active?.target.address).toBe("t1");
});
