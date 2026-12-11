import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type ExecResult, readLayout, type Space } from "../protocol/index.ts";
import { AGENTS } from "./agents.ts";
import type { MachineLayout } from "./layout-watch.ts";
import { Machine } from "./machine.ts";
import {
  appCommand,
  appRoutes,
  closeCommand,
  paneCloseCommand,
  DO_SECONDS,
  launchArgv,
  type Made,
  Maker,
  PROBE_ARGV,
  PROBE_SECONDS,
  readAppAnswer,
  splitCommand,
  type Wanted,
} from "./maker.ts";
import type { Source } from "./overview.ts";
import { DISPLAY } from "./screen.ts";
import { type ExecAnswer, type ExecCall, FakeHub, settle } from "./test/fake-hub.ts";

const [CLAUDE] = AGENTS;
const SPACE: Space = readLayout({ spaces: [{ id: "spweb", name: "web", tabs: [{ id: "tbdev", root: { type: "row", children: [] } }] }] })[0] as Space;

/** `name` の core。`added` は、その core が足したマシン（その core での名前と、core の id）。 */
const layoutOf = (name: string, added: Record<string, string> = {}): MachineLayout => ({
  spaces: [SPACE],
  core: { id: `core-${name}`, name },
  machines: Object.entries(added).map(([as, id]) => ({ name: as, core: { id, name: as } })),
  placed: new Set(),
});
const source = (name: string, layout: MachineLayout | null, online = true): Source => ({ name, online, terminals: [], layout });

describe("どのマシンのアプリに頼むか", () => {
  test("足す先のマシンが先。次に、そのマシンを足したマシンで、そのアプリでの呼び名を頭に付ける", () => {
    const sources = [source("box", layoutOf("box", { srv: "core-server" })), source("server", layoutOf("server")), source("other", layoutOf("other"))];
    expect(appRoutes(sources, "server")).toEqual([
      { machine: "server", prefix: "" },
      { machine: "box", prefix: "srv/" },
    ]);
    expect(appRoutes(sources, "box")).toEqual([{ machine: "box", prefix: "" }]);
  });

  test("並びがまだ読めていないマシンは、足したかどうかわからないので、頼まない", () => {
    const sources = [source("box", null), source("server", layoutOf("server"))];
    expect(appRoutes(sources, "server")).toEqual([{ machine: "server", prefix: "" }]);
  });
});

describe("アプリに渡すコマンド", () => {
  test("エージェントのタブは、argv を渡す。名前は渡さず、アプリの「+」のメニューと同じく名前なしのタブにする", () => {
    const wanted: Wanted = { kind: "tab", machine: "server", space: SPACE, folder: "/home/me/web", agent: CLAUDE ?? null };
    expect(appCommand(wanted, { machine: "box", prefix: "srv/" })).toEqual([
      "herdr-app",
      "do",
      "tab.new",
      JSON.stringify({ space: "srv/spweb", argv: ["claude"], folder: "/home/me/web" }),
    ]);
  });

  test("シェルのタブは、名前も argv も渡さない。フォルダがわからなければ渡さない", () => {
    const wanted: Wanted = { kind: "tab", machine: "box", space: SPACE, folder: null, agent: null };
    expect(appCommand(wanted, { machine: "box", prefix: "" })).toEqual(["herdr-app", "do", "tab.new", JSON.stringify({ space: "spweb" })]);
  });

  test("New space は、アプリでのマシンの名前を渡す。アプリのマシン自身なら空", () => {
    const wanted: Wanted = { kind: "space", machine: "server", folder: "/home/me" };
    expect(appCommand(wanted, { machine: "box", prefix: "srv/" })[3]).toBe(JSON.stringify({ machine: "srv", folder: "/home/me" }));
    expect(appCommand({ ...wanted, machine: "box" }, { machine: "box", prefix: "" })[3]).toBe(JSON.stringify({ machine: "", folder: "/home/me" }));
  });

  test("タブを閉じるのは、アプリでのタブの呼び名と confirmed", () => {
    expect(closeCommand("tbdev", { machine: "box", prefix: "" })).toEqual(["herdr-app", "do", "tab.close", JSON.stringify({ id: "tbdev", confirmed: true })]);
    expect(closeCommand("tbdev", { machine: "box", prefix: "srv/" })[3]).toBe(JSON.stringify({ id: "srv/tbdev", confirmed: true }));
  });

  test("場所を分ける・閉じるのは、アプリでの場所の呼び名と向き", () => {
    expect(splitCommand("pa", "right", { machine: "box", prefix: "" })).toEqual(["herdr-app", "do", "pane.split", JSON.stringify({ pane: "pa", direction: "right" })]);
    expect(splitCommand("pa", "down", { machine: "box", prefix: "srv/" })[3]).toBe(JSON.stringify({ pane: "srv/pa", direction: "down" }));
    expect(paneCloseCommand("pa", { machine: "box", prefix: "" })).toEqual(["herdr-app", "do", "pane.close", JSON.stringify({ pane: "pa" })]);
    expect(paneCloseCommand("pa", { machine: "box", prefix: "srv/" })[3]).toBe(JSON.stringify({ pane: "srv/pa" }));
  });

  test("人が入れたフォルダの文字は、JSON の中の文字のまま、1 つの要素で渡る", () => {
    const folder = `/home/me/a "b"; rm -rf ~ $(x)`;
    const argv = appCommand({ kind: "space", machine: "box", folder }, { machine: "box", prefix: "" });
    expect(argv).toHaveLength(4);
    expect(JSON.parse(argv[3] ?? "").folder).toBe(folder);
  });
});

describe("アプリの答えの読み方", () => {
  const route = { machine: "box", prefix: "srv/" };
  const result = (code: number | null, stdout: string, fields = {}): ExecResult => ({ code, stdout, stderr: "", timedOut: false, truncated: false, ...fields });

  test("頭の呼び名を外して、足す先のマシンでの id にする", () => {
    const answer = JSON.stringify({ space: "srv/spweb", tab: "srv/tbnew", terminal: "srv/t9" });
    expect(readAppAnswer(result(0, answer), route, "server")).toEqual({ machine: "server", tab: "tbnew", address: "t9", route: "app" });
  });

  test("アプリの断りは、そのわけを出す", () => {
    expect(() => readAppAnswer(result(1, JSON.stringify({ error: 'no space "srv/spweb"' })), route, "server")).toThrow(
      'The app refused: no space "srv/spweb"',
    );
  });

  test("時間切れは、作られたかどうかわからないと出す", () => {
    expect(() => readAppAnswer(result(null, "", { timedOut: true }), route, "server")).toThrow("unclear whether it was added");
  });

  test("ほかのマシンの id が返ってきたら、読めないとする", () => {
    const answer = JSON.stringify({ space: "x/spweb", tab: "x/tbnew", terminal: "x/t9" });
    expect(() => readAppAnswer(result(0, answer), route, "server")).toThrow("Couldn't read the app's answer");
  });

  test("頭の呼び名を外すと空になる id は、読めないとする", () => {
    const answer = JSON.stringify({ space: "srv/spweb", tab: "srv/", terminal: "srv/" });
    expect(() => readAppAnswer(result(0, answer), route, "server")).toThrow("Couldn't read the app's answer");
  });

  test("アプリ自身のマシンに頼んだのに、ほかのマシンの id が返ってきたら、読めないとする", () => {
    const here = { machine: "box", prefix: "" };
    expect(() => readAppAnswer(result(0, JSON.stringify({ tab: "", terminal: "" })), here, "box")).toThrow("Couldn't read the app's answer");
    expect(() => readAppAnswer(result(0, JSON.stringify({ tab: "other/tb1", terminal: "other/t9" })), here, "box")).toThrow("Couldn't read the app's answer");
  });

  test("配列の答えは、読めないとする", () => {
    expect(() => readAppAnswer(result(0, "[]"), route, "server")).toThrow("Couldn't read the app's answer");
  });

  test("シグナルで終わったときは、終了コードを出さずに、わからないと伝える", () => {
    expect(() => readAppAnswer(result(null, ""), route, "server")).toThrow("The app quit midway. It's unclear whether it was added.");
  });
});

describe("足して開く", () => {
  let hub: FakeHub;
  let machines: Machine[];
  let sources: Source[];
  let opened: Made[];
  let maker: Maker;

  /** マシンごと、argv の頭ごとの答え。決めていないものは、始められない。 */
  let answers: Record<string, Record<string, ExecAnswer>>;
  const answerOf = ({ machine, argv }: ExecCall): ExecAnswer => {
    const key = argv[0] === "herdr-app" ? `herdr-app ${argv[1]}` : (argv[0] ?? "");
    return answers[machine]?.[key] ?? { refuse: "spawn_failed" };
  };
  const callsTo = (machine: string) => hub.exec.calls.filter((call) => call.machine === machine).map(({ argv }) => argv);
  const socketOf = (machine: string) => {
    const socket = hub.sockets.findLast((each) => each.machine === machine);
    if (!socket) throw new Error(`${machine} につながっていない`);
    return socket;
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { visibilityState: "visible" });
    hub = new FakeHub();
    hub.exec.answer = answerOf;
    answers = {};
    machines = ["box", "server"].map((name) => new Machine(name, () => {}));
    for (const socket of hub.sockets) socket.open();
    await settle();
    sources = [source("box", layoutOf("box", { srv: "core-server" })), source("server", layoutOf("server"))];
    opened = [];
    maker = new Maker({ machines, sources: () => sources, opened: (made) => opened.push(made) });
  });

  afterEach(() => {
    for (const machine of machines) machine.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const STATUS_OK: ExecAnswer = { code: 0, stdout: "{}" };
  const NO_WINDOW: ExecAnswer = { code: 2, stderr: "herdr-app: no Herdr window at /x/herdr-app.sock: No such file or directory (os error 2)\n" };
  const claudeTab = (machine: string): Wanted => ({ kind: "tab", machine, space: SPACE, folder: "/home/me/web", agent: CLAUDE ?? null });

  test("足す先のマシンでアプリが答えれば、アプリに頼み、作ったタブを開く。端末は自分で始めない", async () => {
    answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: 0, stdout: JSON.stringify({ space: "spweb", tab: "tbnew", terminal: "t9" }) } };
    expect(await maker.make(claudeTab("box"))).toBe(true);
    expect(opened).toEqual([{ machine: "box", tab: "tbnew", address: "t9", route: "app" }]);
    expect(hub.exec.calls.find(({ argv }) => argv[0] === "herdr-app" && argv[1] === "status")).toMatchObject({ timeout: PROBE_SECONDS });
    expect(hub.exec.calls.find(({ argv }) => argv[1] === "do")).toMatchObject({ machine: "box", timeout: DO_SECONDS });
    expect(hub.runs.calls).toEqual([]);
    expect(maker.state.get()).toEqual({ kind: "idle" });
  });

  test("ほかのマシンの space は、そのマシンを足した Mac のアプリに、Mac での呼び名を付けて頼む", async () => {
    answers.server = {};
    answers.box = {
      "herdr-app status": STATUS_OK,
      "herdr-app do": { code: 0, stdout: JSON.stringify({ space: "srv/spweb", tab: "srv/tbnew", terminal: "srv/t3" }) },
    };
    expect(await maker.make(claudeTab("server"))).toBe(true);
    expect(callsTo("server")).toEqual([[...PROBE_ARGV]]);
    expect(callsTo("box")).toEqual([[...PROBE_ARGV], appCommand(claudeTab("server"), { machine: "box", prefix: "srv/" })]);
    expect(opened).toEqual([{ machine: "server", tab: "tbnew", address: "t3", route: "app" }]);
  });

  test.each([
    ["アプリがない", { refuse: "spawn_failed" }],
    ["アプリが動いていない", NO_WINDOW],
    ["アプリが 2 秒で答えない", { code: null, timedOut: true }],
  ] as const)("%s なら、ラベルと keep を付けて、足す先のマシンで端末を始める", async (_, status) => {
    answers.box = { "herdr-app status": status };
    answers.server = { "herdr-app status": status };
    expect(await maker.make(claudeTab("server"), { cols: 120, rows: 40 })).toBe(true);
    expect(hub.exec.calls.filter(({ argv }) => argv[1] === "do")).toEqual([]);
    expect(hub.runs.calls).toHaveLength(1);
    const [run] = hub.runs.calls;
    expect(run).toEqual({
      machine: "server",
      argv: launchArgv(["claude"]),
      cwd: "/home/me/web",
      labels: { "herdr.space": "spweb", "herdr.tab": expect.stringMatching(/^tb[0-9a-f]{32}$/) },
      keep: true,
      size: { cols: 120, rows: 40 },
      display: JSON.parse(JSON.stringify(DISPLAY)),
    });
    expect(opened).toEqual([{ machine: "server", tab: run?.labels["herdr.tab"], address: "t100", route: "labels" }]);
  });

  test("アプリが時間切れになったら、2 つ作らないように、ラベルの道に替えずに知らせる", async () => {
    answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: null, timedOut: true } };
    expect(await maker.make(claudeTab("box"))).toBe(false);
    expect(hub.runs.calls).toEqual([]);
    expect(opened).toEqual([]);
    expect(maker.state.get()).toEqual({ kind: "failed", message: `The app didn't answer within ${DO_SECONDS}s. It's unclear whether it was added.` });
    maker.dismiss();
    expect(maker.state.get()).toEqual({ kind: "idle" });
  });

  test("アプリに頼んだあとで接続が切れたら、2 つ作らないように、足せたかわからないと伝える", async () => {
    answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": "hold" };
    const making = maker.make(claudeTab("box"));
    await settle();
    socketOf("box").drop();
    expect(await making).toBe(false);
    expect(hub.runs.calls).toEqual([]);
    expect(opened).toEqual([]);
    expect(maker.state.get()).toEqual({ kind: "failed", message: "The connection dropped. It's unclear whether it was added." });
  });

  test("端末を始める頼みのあとで接続が切れたら、足せたかわからないと伝える", async () => {
    answers.box = { "herdr-app status": NO_WINDOW };
    // アプリがいないと答えたあとは、頼みを送っても返事が来ない回線にする。
    hub.exec.answer = (call) => {
      const answer = answerOf(call);
      if (call.argv[1] === "status") hub.silent = true;
      return answer;
    };
    const making = maker.make({ kind: "space", machine: "box", folder: "/home/me/web" });
    await settle();
    socketOf("box").drop();
    expect(await making).toBe(false);
    expect(opened).toEqual([]);
    expect(maker.state.get()).toEqual({ kind: "failed", message: "The connection dropped. It's unclear whether it was added." });
  });

  test("アプリが断ったら、ラベルの道に替えずに、そのわけを出す", async () => {
    answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: 1, stdout: JSON.stringify({ error: 'no space "spweb"' }) } };
    expect(await maker.make(claudeTab("box"))).toBe(false);
    expect(hub.runs.calls).toEqual([]);
    expect(maker.state.get()).toEqual({ kind: "failed", message: 'The app refused: no space "spweb"' });
  });

  test("New space をラベルで作るとき、フォルダがわからなければ、そのマシンのホームで始める。space の id も作る", async () => {
    answers.server = { sh: { code: 0, stdout: "/home/me" } };
    expect(await maker.make({ kind: "space", machine: "server", folder: null })).toBe(true);
    const [run] = hub.runs.calls;
    expect(run).toMatchObject({ machine: "server", argv: [], cwd: "/home/me", keep: true });
    expect(run?.labels["herdr.space"]).toMatch(/^sp[0-9a-f]{32}$/);
    expect(run?.labels["herdr.tab"]).toMatch(/^tb[0-9a-f]{32}$/);
  });

  test("ホームを調べた出力が途中で切れていたら、そのパスを使わない", async () => {
    answers.server = { "herdr-app status": NO_WINDOW, sh: { code: 0, stdout: "/home/m", truncated: true } };
    expect(await maker.make({ kind: "space", machine: "server", folder: null })).toBe(true);
    expect(hub.runs.calls[0]?.cwd).toBeUndefined();
  });

  test("仮の space は、まだアプリの文書にないので、アプリに聞かずに、同じ space の id のラベルで足す", async () => {
    answers.box = { "herdr-app status": STATUS_OK };
    const provisional: Space = { ...SPACE, id: "spnew", provisional: true };
    expect(await maker.make({ kind: "tab", machine: "box", space: provisional, folder: "/w", agent: null })).toBe(true);
    expect(hub.exec.calls).toEqual([]);
    expect(hub.runs.calls[0]?.labels["herdr.space"]).toBe("spnew");
  });

  test("足す先のマシンとつながっていなければ、何も頼まずに知らせる", async () => {
    machines[1]?.pause("hidden");
    expect(await maker.make(claudeTab("server"))).toBe(false);
    expect(hub.exec.calls).toEqual([]);
    expect(maker.state.get()).toEqual({ kind: "failed", message: "Can't add: not connected to server." });
  });

  test("足している間に、もう 1 つ頼まれても、重ねて足さない", async () => {
    answers.box = { "herdr-app status": "hold" };
    const first = maker.make(claudeTab("box"));
    expect(await maker.make(claudeTab("box"))).toBe(false);
    answers.box = { "herdr-app status": NO_WINDOW };
    hub.exec.release();
    expect(await first).toBe(true);
    expect(hub.runs.calls).toHaveLength(1);
  });

  test("core が端末を始められなければ、そのわけを出す", async () => {
    hub.runs.refuse = "spawn_failed";
    expect(await maker.make(claudeTab("box"))).toBe(false);
    expect(maker.state.get()).toEqual({ kind: "failed", message: "The machine refused: spawn_failed" });
  });

  describe("タブを閉じる", () => {
    test("アプリが答えれば、アプリに閉じてもらう", async () => {
      answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: 0, stdout: "{}" } };
      expect(await maker.closeTab("box", "tbdev")).toBe(true);
      expect(callsTo("box")).toEqual([[...PROBE_ARGV], ["herdr-app", "do", "tab.close", JSON.stringify({ id: "tbdev", confirmed: true })]]);
      expect(hub.exec.calls.find(({ argv }) => argv[1] === "do")).toMatchObject({ timeout: DO_SECONDS });
      expect(maker.state.get()).toEqual({ kind: "idle" });
    });

    test("ほかのマシンの space のタブは、そのマシンを足した Mac のアプリに、Mac での呼び名を付けて頼む", async () => {
      answers.server = {};
      answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: 0, stdout: "{}" } };
      expect(await maker.closeTab("server", "tbdev")).toBe(true);
      expect(callsTo("box")[1]).toEqual(["herdr-app", "do", "tab.close", JSON.stringify({ id: "srv/tbdev", confirmed: true })]);
    });

    test.each([
      ["アプリがない", { refuse: "spawn_failed" }],
      ["アプリが動いていない", NO_WINDOW],
      ["アプリが 2 秒で答えない", { code: null, timedOut: true }],
    ] as const)("%s なら、何も送らずに、アプリが要ると知らせる", async (_, status) => {
      answers.box = { "herdr-app status": status };
      expect(await maker.closeTab("box", "tbdev")).toBe(false);
      expect(hub.exec.calls.filter(({ argv }) => argv[1] === "do")).toEqual([]);
      // 端末を終わらせる代わりの道は作らない。
      expect(hub.runs.calls).toEqual([]);
      expect(maker.state.get()).toEqual({ kind: "failed", message: "Herdr app isn't running, so the tab can't be closed." });
    });

    test("アプリが断ったら、そのわけを出す", async () => {
      answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: 1, stdout: JSON.stringify({ error: 'no tab "tbdev"' }) } };
      expect(await maker.closeTab("box", "tbdev")).toBe(false);
      expect(maker.state.get()).toEqual({ kind: "failed", message: 'The app refused: no tab "tbdev"' });
    });

    test("時間切れは、閉じたかどうかわからないと出す", async () => {
      answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: null, timedOut: true } };
      expect(await maker.closeTab("box", "tbdev")).toBe(false);
      expect(maker.state.get()).toEqual({
        kind: "failed",
        message: `The app didn't answer within ${DO_SECONDS}s. It's unclear whether it was closed.`,
      });
    });

    test("つながっていなければ、何も頼まずに知らせる", async () => {
      machines[1]?.pause("hidden");
      expect(await maker.closeTab("server", "tbdev")).toBe(false);
      expect(hub.exec.calls).toEqual([]);
      expect(maker.state.get()).toEqual({ kind: "failed", message: "Can't close: not connected to server." });
    });
  });

  describe("場所を分ける・閉じる", () => {
    test("アプリが答えれば、アプリに分けてもらう", async () => {
      answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: 0, stdout: "{}" } };
      expect(await maker.splitPane("box", "pa", "right")).toBe(true);
      expect(callsTo("box")).toEqual([[...PROBE_ARGV], ["herdr-app", "do", "pane.split", JSON.stringify({ pane: "pa", direction: "right" })]]);
      expect(hub.exec.calls.find(({ argv }) => argv[1] === "do")).toMatchObject({ timeout: DO_SECONDS });
      expect(maker.state.get()).toEqual({ kind: "idle" });
    });

    test("ほかのマシンの space の場所は、そのマシンを足した Mac のアプリに、Mac での呼び名を付けて頼む", async () => {
      answers.server = {};
      answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: 0, stdout: "{}" } };
      expect(await maker.closePane("server", "pa")).toBe(true);
      expect(callsTo("box")[1]).toEqual(["herdr-app", "do", "pane.close", JSON.stringify({ pane: "srv/pa" })]);
    });

    test("アプリが動いていなければ、何も送らずに、アプリが要ると知らせる", async () => {
      answers.box = { "herdr-app status": NO_WINDOW };
      expect(await maker.splitPane("box", "pa", "down")).toBe(false);
      expect(maker.state.get()).toEqual({ kind: "failed", message: "Herdr app isn't running, so the pane can't be split." });
      expect(await maker.closePane("box", "pa")).toBe(false);
      expect(maker.state.get()).toEqual({ kind: "failed", message: "Herdr app isn't running, so the pane can't be closed." });
      expect(hub.exec.calls.filter(({ argv }) => argv[1] === "do")).toEqual([]);
      expect(hub.runs.calls).toEqual([]);
    });

    test("アプリが断ったら、そのわけを出す", async () => {
      answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: 1, stdout: JSON.stringify({ error: 'no pane "pa"' }) } };
      expect(await maker.closePane("box", "pa")).toBe(false);
      expect(maker.state.get()).toEqual({ kind: "failed", message: 'The app refused: no pane "pa"' });
    });

    test("時間切れは、できたかどうかわからないと出す", async () => {
      answers.box = { "herdr-app status": STATUS_OK, "herdr-app do": { code: null, timedOut: true } };
      expect(await maker.splitPane("box", "pa", "right")).toBe(false);
      expect(maker.state.get()).toEqual({ kind: "failed", message: `The app didn't answer within ${DO_SECONDS}s. It's unclear whether it was split.` });
    });

    test("つながっていなければ、何も頼まずに知らせる", async () => {
      machines[1]?.pause("hidden");
      expect(await maker.splitPane("server", "pa", "right")).toBe(false);
      expect(hub.exec.calls).toEqual([]);
      expect(maker.state.get()).toEqual({ kind: "failed", message: "Not connected to server." });
    });
  });
});
