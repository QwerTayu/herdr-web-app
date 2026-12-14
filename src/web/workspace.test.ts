import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Machine } from "./machine.ts";
import { findTerminal } from "./overview.ts";
import { Screen, type ScreenInput } from "./screen.ts";
import { sidePanels } from "./side-panels.ts";
import { Store } from "./store.ts";
import { FakeHub, type FakeSocket, settle, terminal } from "./test/fake-hub.ts";
import { Workspace } from "./workspace.ts";

const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
/** 書かれたラベルを、読みやすい `名前=中身` にする。 */
const pairs = (labels: Readonly<Record<string, string>>) =>
  Object.entries(labels)
    .map(([name, value]) => `${name}=${value}`)
    .join(",");
const tab = (id: string, ...addresses: string[]) => ({ id, name: id, root: { type: "row", children: addresses.map((address) => block(address)) } });
/** タブが 1 つだけの並び。 */
const only = (...children: object[]) => ({ spaces: [{ id: "web", tabs: [{ id: "dev", name: "dev", root: { type: "row", children } }] }] });
/** t1 と t2 を重ねて、`front` を見せる。 */
const stacked = (front: string) => ({ type: "stack", active: `p-${front}`, children: [block("t1"), block("t2")] });
const LAYOUT = {
  spaces: [
    { id: "web", name: "web", tabs: [tab("dev", "t1", "t2"), tab("logs", "t3")] },
    { id: "notes", name: "notes", tabs: [tab("draft", "t4")] },
  ],
};
const HALF = { cols: 60, rows: 40 };

let hub: FakeHub;
let socket: FakeSocket;
let history: { state: unknown; entries: unknown[] };
let wide: Store<boolean>;
let workspace: Workspace;
/** 作られた順の、画面で起きたことを伝える先。 */
let browsers: ScreenInput[];

beforeEach(async () => {
  vi.useFakeTimers();
  hub = new FakeHub();
  hub.terminals = ["t1", "t2", "t3", "t4", "loose"].map((address) => terminal(address));
  hub.layout.write(LAYOUT);
  vi.stubGlobal("document", { visibilityState: "visible" });
  history = {
    entries: [null],
    get state() {
      return this.entries.at(-1);
    },
  };
  vi.stubGlobal("history", {
    get state() {
      return history.state;
    },
    pushState: (state: unknown) => history.entries.push(state),
    replaceState: (state: unknown) => history.entries.splice(-1, 1, state),
  });
  wide = new Store(true);
  browsers = [];
  workspace = new Workspace([new Machine("box", () => {})], wide, (input) => {
    browsers.push(input);
    return new Screen(input);
  });
  socket = hub.latest;
  socket.open();
  await settle();
});

afterEach(() => {
  workspace.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const opened = () => workspace.state.get().opened;
const shown = () => [...workspace.panes.shown.values()].map(({ target }) => target.address);
const active = () => workspace.panes.active?.target.address ?? null;

/** 置いて、大きさがわかり、core が認めたところ。 */
async function mount(): Promise<void> {
  for (const browser of browsers.splice(0)) browser.fitted(HALF);
  for (const { channel, accept } of socket.attaches) if (!socket.frames.some((frame) => frame.channel === channel)) accept();
  await settle();
}

const attaches = () => socket.attaches.map(({ terminal, resumed }) => `${terminal}${resumed ? "" : " chosen"}`);

function openTab(id: string): void {
  for (const space of workspace.state.get().sources[0]?.layout?.spaces ?? []) {
    for (const tab of space.tabs) if (tab.id === id) workspace.openTab({ machine: "box", space, tab });
  }
}

function openTerminal(address: string): void {
  const found = findTerminal(workspace.state.get().sources, { machine: "box", address });
  if (!found) throw new Error(`${address} が一覧にない`);
  workspace.openTerminal(found);
}

async function rewrite(layout: object): Promise<void> {
  hub.layout.write(layout);
  socket.documentChanged();
  await vi.advanceTimersByTimeAsync(1_000);
}

describe("タブを開くと", () => {
  test("見えている端末のすべてにつなぐ。どれも人が選んだのではないので、大きさを変えない", async () => {
    openTab("dev");
    await mount();
    expect([shown(), active(), attaches()]).toEqual([["t1", "t2"], "t1", ["t1", "t2"]]);
  });

  test("見えるのが 1 つだけなら、人がその端末を選んだのと同じ", async () => {
    openTab("logs");
    await mount();
    expect([shown(), active(), attaches()]).toEqual([["t3"], "t3", ["t3 chosen"]]);
  });

  test("前に打っていた端末を、また打つ先にする。space も、前に見ていたタブに戻る", async () => {
    openTab("dev");
    workspace.choose([...workspace.panes.shown.keys()][1] ?? "");
    expect(active()).toBe("t2");
    const [web, notes] = workspace.state.get().sources[0]?.layout?.spaces ?? [];
    if (!web || !notes) throw new Error("space が読めていない");
    workspace.openSpace("box", notes);
    expect(active()).toBe("t4");
    workspace.openSpace("box", web);
    expect(active()).toBe("t2");
    openTab("logs");
    workspace.openSpace("box", notes);
    workspace.openSpace("box", web);
    expect(active()).toBe("t3");
  });

  describe.each([
    ["広い画面", true],
    ["狭い画面", false],
  ])("重ねた裏と、隠した場所の端末は、人が選ぶまで見せない（%s）", (_, isWide) => {
    test.each([
      ["重ねた裏", [stacked("t2"), block("t3")], ["t2", "t3"]],
      ["隠した場所", [block("t1", { hidden: true }), block("t2"), block("t3")], ["t2", "t3"]],
      ["見える端末がない", [block("t1", { hidden: true }), { id: "m", type: "block", content: { mod: "help" } }], []],
    ])("%s", async (_, children, visible) => {
      wide.set(isWide);
      await rewrite(only(...children));
      openTab("dev");
      await mount();
      const expected = isWide ? visible : visible.slice(0, 1);
      expect([shown(), active(), attaches()]).toEqual([expected, expected[0] ?? null, isWide ? expected : expected.map((address) => `${address} chosen`)]);

      openTerminal("t1");
      await mount();
      expect([shown(), active(), attaches().at(-1)]).toEqual([["t1"], "t1", "t1 chosen"]);
    });
  });

  test("狭い画面では、重ねた裏の端末を選んで見ていたタブに戻ると、またその端末を見せる。広い画面では、アプリと同じ並びに戻る", async () => {
    await rewrite({ spaces: [...only(stacked("t2"), block("t3")).spaces, { id: "notes", tabs: [tab("draft", "t4")] }] });
    for (const isWide of [false, true]) {
      wide.set(isWide);
      openTerminal("t1");
      openTab("draft");
      openTab("dev");
      expect([shown(), active()]).toEqual(isWide ? [["t2", "t3"], "t2"] : [["t1"], "t1"]);
    }
  });

  test("狭い画面では、打つ先の端末にだけつなぐ。1 つずつ替えると、前の端末から離れる", async () => {
    wide.set(false);
    openTab("dev");
    await mount();
    const view = opened();
    const second = view?.kind === "view" ? view.view.terminals[1] : undefined;
    workspace.choose(second?.key ?? "");
    await mount();
    expect([shown(), attaches()]).toEqual([["t2"], ["t1 chosen", "t2 chosen"]]);
    expect(socket.frames).toContainEqual({ channel: socket.attaches[0]?.channel, kind: "close", reason: null });
  });
});

describe("端末を選ぶと", () => {
  test("その端末のあるタブを開く。大きさを変えてよいのは、選んだ端末だけ", async () => {
    openTerminal("t2");
    await mount();
    expect([shown(), active(), attaches()]).toEqual([["t1", "t2"], "t2", ["t1", "t2 chosen"]]);
  });

  test("同じ端末が 2 つのタブにあれば、今開いているタブの中で、打つ先だけを替える。なければ、1 つめのタブを開く", async () => {
    await rewrite({ spaces: [{ id: "web", tabs: [tab("dev", "t1"), tab("logs", "t3", "t1"), tab("draft", "t4")] }] });
    const placeOf = () => {
      const view = opened();
      return view?.kind === "view" ? view.view.place?.tab.id : null;
    };
    openTab("logs");
    await mount();
    const before = [...workspace.panes.shown.values()];
    openTerminal("t1");
    expect([placeOf(), active(), [...workspace.panes.shown.values()]]).toEqual(["logs", "t1", before]);
    openTab("draft");
    openTerminal("t1");
    expect([placeOf(), active()]).toEqual(["dev", "t1"]);
  });

  test("どのタブにもない端末も開ける", async () => {
    openTerminal("loose");
    await mount();
    expect([shown(), active(), attaches()]).toEqual([["loose"], "loose", ["loose chosen"]]);
  });

  test("画面を押すと、そこが打つ先になる。「戻る」1 回で一覧に戻れ、開き直すと、同じ端末に戻る", async () => {
    openTab("dev");
    const [, second] = browsers;
    await mount();
    second?.focused(true);
    expect(active()).toBe("t2");
    expect(history.entries).toEqual(["list", { machine: "box", tab: "dev", address: "t2", viewer: null }]);
    second?.typed("ls");
    expect(socket.typed(socket.attaches[1]?.channel ?? 0)).toBe("ls");
  });
});

test.each([
  ["一覧の端末", () => openTerminal("t3")],
  ["タブ", () => openTab("logs")],
  ["端末の見出し", () => workspace.choose(workspace.panes.active?.key ?? "")],
])("一時的なエラーで開けなかった端末は、%sを押すと、開き直す", async (_, press) => {
  openTab("logs");
  for (const browser of browsers) browser.fitted(HALF);
  socket.attaches[0]?.refuse("internal");
  await settle();
  expect(workspace.panes.active?.state.get().kind).toBe("refused");
  press();
  await mount();
  expect([workspace.panes.active?.state.get().kind, attaches()]).toEqual(["open", ["t3 chosen", "t3 chosen"]]);
});

test("閉じたばかりの端末を選んでも（落としたファイルが間に合わなかったなど）、打つ先の端末の大きさを変えない", async () => {
  openTab("dev");
  await mount();
  const [first, second] = [...workspace.panes.shown.values()];
  await rewrite({ spaces: [{ id: "web", tabs: [tab("dev", "t1")] }] });
  workspace.choose(second?.key ?? "");
  expect(workspace.panes.active).toBe(first);
  const [attach] = socket.attaches;
  expect(socket.frames.filter(({ channel, kind }) => channel === attach?.channel && kind === "resize")).toEqual([]);
  workspace.choose(first?.key ?? "");
  expect(socket.frames.filter(({ channel, kind }) => channel === attach?.channel && kind === "resize")).toHaveLength(1);
});

describe("全面にすると", () => {
  test("ほかの端末から離れ、戻すと、またつなぐ。全面にした端末は、つないだまま", async () => {
    openTab("dev");
    await mount();
    const [first, second] = [...workspace.panes.shown.values()];
    workspace.toggleZoom(second?.key ?? "");
    expect([shown(), active()]).toEqual([["t2"], "t2"]);
    expect(socket.frames).toContainEqual({ channel: socket.attaches[0]?.channel, kind: "close", reason: null });
    expect(first?.state.get().kind).toBe("closed");

    workspace.toggleZoom(second?.key ?? "");
    await mount();
    expect([shown(), active(), attaches()]).toEqual([["t1", "t2"], "t2", ["t1", "t2", "t1"]]);
    expect(workspace.panes.active).toBe(second);
  });

  test("別のタブに移って戻ると、元の並び", async () => {
    openTab("dev");
    workspace.toggleZoom(workspace.panes.active?.key ?? "");
    openTab("logs");
    openTab("dev");
    expect(shown()).toEqual(["t1", "t2"]);
  });
});

describe("ビューアー", () => {
  const image = (id: string, file: string) => ({ id, type: "block", content: { mod: "image-view", props: { file } } });
  const viewerKey = (id: string) => {
    const view = opened();
    return (view?.kind === "view" && view.view.viewers.find((viewer) => viewer.id === id)?.key) || "";
  };
  const target = () => {
    const view = opened();
    return view?.kind === "view" ? (view.view.viewer?.id ?? view.view.active?.address ?? null) : null;
  };
  /** 端末の大きさや、打っていることを伝えるフレーム。 */
  const acts = () => socket.frames.filter(({ kind }) => kind === "resize" || kind === "focus" || kind === "data");

  test("押すと、打つ先がビューアーに移る。端末はつないだまま、大きさもフォーカスも変えない。端末を押すと戻る", async () => {
    await rewrite(only(block("t1"), image("photo", "/home/me/a.png")));
    openTab("dev");
    const [screen] = browsers;
    await mount();
    expect([shown(), active(), target()]).toEqual([["t1"], "t1", "t1"]);
    const before = acts().length;
    workspace.chooseViewer(viewerKey("photo"));
    expect([shown(), active(), target()]).toEqual([["t1"], null, "photo"]);
    expect(history.entries.at(-1)).toEqual({ machine: "box", tab: "dev", address: null, viewer: "photo" });
    expect(acts().slice(before)).toEqual([]);

    screen?.focused(true);
    expect([active(), target()]).toEqual(["t1", "t1"]);
  });

  test("見える端末のないタブを開くと、見えている初めのビューアーが打つ先になる", async () => {
    await rewrite({ spaces: [{ id: "web", tabs: [tab("dev", "t1"), { id: "shots", root: { type: "row", children: [image("a", "/a.png"), image("b", "/b.png")] } }] }] });
    openTab("shots");
    expect([shown(), target()]).toEqual([[], "a"]);
  });

  test("全面にすると、ビューアーだけになり、端末から離れる。戻すと、またつなぐ", async () => {
    await rewrite(only(block("t1"), image("photo", "/home/me/a.png")));
    openTab("dev");
    await mount();
    workspace.toggleZoom(viewerKey("photo"));
    const view = opened();
    expect([shown(), target(), view?.kind === "view" && view.view.zoomed]).toEqual([[], "photo", true]);
    workspace.toggleZoom(viewerKey("photo"));
    await mount();
    expect([shown(), active(), target(), attaches()]).toEqual([["t1"], null, "photo", ["t1 chosen", "t1"]]);
  });

  test("ブラウザで描ける種類のビューアー（画像・git-graph・changes・files）だけが中身を持ち、タブを替えると捨てる", async () => {
    const mod = (id: string, name: string) => ({ id, type: "block", content: { mod: name } });
    await rewrite({
      spaces: [
        {
          id: "web",
          tabs: [
            { id: "dev", root: { type: "row", children: [block("t1"), image("photo", "/a.png"), mod("g", "git-graph"), mod("c", "changes"), mod("f", "files"), mod("h", "help")] } },
            tab("logs", "t3"),
          ],
        },
      ],
    });
    openTab("dev");
    const view = opened();
    const models = view?.kind === "view" ? [...view.viewers.keys()] : [];
    expect(models).toEqual([viewerKey("photo"), viewerKey("g"), viewerKey("c"), viewerKey("f")]);
    const disposes = [...workspace.viewers.shown.values()].map((model) => vi.spyOn(model, "dispose"));
    openTab("logs");
    expect([workspace.viewers.shown.size, disposes.map((dispose) => dispose.mock.calls.length)]).toEqual([0, [1, 1, 1, 1]]);
  });

  test("git-graph と changes は、space の最初の端末が今いるフォルダを読む。端末が移ったら、開き直す", async () => {
    await rewrite(only(block("t1"), { id: "g", type: "block", content: { mod: "git-graph" } }, { id: "c", type: "block", content: { mod: "changes" } }));
    openTab("dev");
    const before = opened();
    const foldersOf = (view: typeof before) => (view?.kind === "view" ? view.view.viewers.map(({ folder }) => folder) : undefined);
    expect(foldersOf(before)).toEqual([
      { path: "/home/user", on: null },
      { path: "/home/user", on: null },
    ]);
    const models = [...workspace.viewers.shown.values()];
    hub.terminals = hub.terminals.map((each) => (each.address === "t1" ? { ...each, cwd: "/home/user/app" } : each));
    socket.missed();
    await mount();
    expect(foldersOf(opened())).toEqual([
      { path: "/home/user/app", on: null },
      { path: "/home/user/app", on: null },
    ]);
    const after = [...workspace.viewers.shown.values()];
    expect(after[0]).not.toBe(models[0]);
    expect(after[1]).not.toBe(models[1]);
  });

  test("狭い画面で、打つ先のビューアーが消えて端末に替わったら、同じビューアーが戻っても、打つ先は端末のまま", async () => {
    wide.set(false);
    await rewrite(only(block("t1"), image("photo", "/home/me/a.png")));
    openTab("dev");
    await mount();
    workspace.chooseViewer(viewerKey("photo"));
    expect(target()).toBe("photo");
    await rewrite(only(block("t1")));
    await mount();
    expect([active(), target()]).toEqual(["t1", "t1"]);
    await rewrite(only(block("t1"), image("photo", "/home/me/a.png")));
    expect([active(), target()]).toEqual(["t1", "t1"]);
  });

  test("開き直すと、前に打つ先だったビューアーに戻る", async () => {
    await rewrite(only(block("t1"), image("photo", "/home/me/a.png")));
    workspace.follow({ machine: "box", tab: "dev", address: null, viewer: "photo" }, true);
    await mount();
    expect([shown(), active(), target(), attaches()]).toEqual([["t1"], null, "photo", ["t1"]]);
  });
});

describe("アプリで並びが変わったら", () => {
  test("分かれた端末が増え、打っている端末はつないだまま", async () => {
    openTab("logs");
    await mount();
    const typing = workspace.panes.active;
    await rewrite({ spaces: [{ id: "web", tabs: [tab("logs", "t4", "t3")] }] });
    await mount();
    expect([shown(), workspace.panes.active]).toEqual([["t4", "t3"], typing]);
    expect(attaches()).toEqual(["t3 chosen", "t4"]);
  });

  test("打っている端末が閉じられたら、打つ先はなくなり、隣の端末には入らない", async () => {
    openTerminal("t1");
    const [typing] = browsers;
    await mount();
    await rewrite({ spaces: [{ id: "web", tabs: [tab("dev", "t2")] }] });
    typing?.typed("rm -rf x\r");
    expect([shown(), active()]).toEqual([["t2"], null]);
    for (const { channel } of socket.attaches) expect(socket.typed(channel)).toBe("");
  });

  test("打っている端末が別のタブに移ったら、つないだまま付いていく", async () => {
    openTerminal("t1");
    await mount();
    const typing = workspace.panes.active;
    await rewrite({ spaces: [{ id: "notes", tabs: [tab("draft", "t4", "t1")] }] });
    expect([shown(), workspace.panes.active]).toEqual([["t4", "t1"], typing]);
  });

  test("付いていった先で端末が閉じられたら、そのタブに残る。ページを開き直しても、そのタブから始まる", async () => {
    const draft = (...addresses: string[]) => ({ id: "notes", tabs: [tab("draft", ...addresses)] });
    const web = { id: "web", tabs: [tab("dev", "t2")] };
    openTerminal("t1");
    await mount();
    await rewrite({ spaces: [web, draft("t4", "t1")] });
    await rewrite({ spaces: [web, draft("t4")] });
    const view = opened();
    expect([view?.kind === "view" && view.view.place?.tab.id, shown(), active()]).toEqual(["draft", ["t4"], null]);
    expect(history.entries).toEqual(["list", { machine: "box", tab: "draft", address: "t1", viewer: null }]);
  });

  test("見ているだけのときに重ねた表が替わったら、アプリと同じに見せる。人が選ぶまで、打つ先も大きさも決めない", async () => {
    await rewrite(only(stacked("t1"), block("t3")));
    openTab("dev");
    await mount();
    expect([shown(), active()]).toEqual([["t1", "t3"], "t1"]);
    await rewrite(only(stacked("t2"), block("t3")));
    await mount();
    expect([shown(), active(), attaches()]).toEqual([["t2", "t3"], null, ["t1", "t3", "t2"]]);
  });

  test.each([
    ["打っていた", () => openTab("dev"), (browser?: ScreenInput) => browser?.typed("ls")],
    ["押した", () => openTab("dev"), (browser?: ScreenInput) => browser?.pressed()],
    ["一覧から選んだ", () => openTerminal("t1"), () => {}],
  ])("%s端末は、重ねた裏に回っても、つないだまま見せ続ける", async (_, open, use) => {
    await rewrite(only(stacked("t1"), block("t3")));
    open();
    const [first] = browsers;
    await mount();
    use(first);
    const using = workspace.panes.active;
    await rewrite(only(stacked("t2"), block("t3")));
    expect([shown(), active(), workspace.panes.active]).toEqual([["t1"], "t1", using]);
    // 拡大を戻すと、アプリと同じ並びになる。
    workspace.toggleZoom(using?.key ?? "");
    expect([shown(), active()]).toEqual([["t2", "t3"], null]);
  });

  test("狭い画面で、打つ先が決まらないまま見せた端末も、左に端末が足されて、ほかに替わらない", async () => {
    wide.set(false);
    workspace.follow({ machine: "box", tab: "dev", address: null, viewer: null });
    await mount();
    expect(active()).toBe("t1");
    const typing = workspace.panes.active;
    await rewrite({ spaces: [{ id: "web", tabs: [tab("dev", "t4", "t1", "t2")] }] });
    expect(workspace.panes.active).toBe(typing);
  });

  test("並びが消えても、開いている端末は使い続けられる", async () => {
    openTerminal("t1");
    await mount();
    const typing = workspace.panes.active;
    await rewrite({ spaces: [] });
    expect([shown(), workspace.panes.active, typing?.state.get().kind]).toEqual([["t1"], typing, "open"]);
  });
});

describe("端末が終わると", () => {
  /** その端末のプログラムが終わった。アプリが動いていなくても、core はこれを流す。 */
  async function finish(...addresses: string[]): Promise<void> {
    for (const address of addresses) socket.event("finished", address, {});
    await settle();
  }

  /** タブが空になってから、アプリの書き直しを待つ間が過ぎた。 */
  const waited = () => vi.advanceTimersByTimeAsync(2_000);

  const tabId = () => {
    const state = opened();
    return state?.kind === "view" ? (state.view.place?.tab.id ?? null) : null;
  };

  test("その場所だけがタブから消え、同じタブのほかの端末は開いたまま", async () => {
    openTab("dev");
    await mount();
    expect(shown()).toEqual(["t1", "t2"]);
    await finish("t1");
    expect([shown(), tabId()]).toEqual([["t2"], "dev"]);
  });

  test("狭い画面では、終わった端末を見せ続けず、同じタブのほかの端末に移る", async () => {
    wide.set(false);
    openTab("dev");
    await mount();
    expect(active()).toBe("t1");
    await finish("t1");
    expect([shown(), active()]).toEqual([["t2"], "t2"]);
  });

  test("タブに何も残らなければ、そのタブは消え、抜けた場所に来たタブに移る", async () => {
    openTab("dev");
    await mount();
    await finish("t1", "t2");
    await waited();
    await mount();
    // web の [dev, logs] から dev が抜けたので、その場所に来た logs へ。
    expect([tabId(), shown(), active()]).toEqual(["logs", ["t3"], "t3"]);
    const tabs = workspace.state.get().sources[0]?.layout?.spaces.map(({ id, tabs }) => `${id}:${tabs.map(({ id }) => id).join()}`);
    expect(tabs).toEqual(["web:logs", "notes:draft"]);
  });

  test("最後のタブが消えたら、その space の最後のタブに移る", async () => {
    openTab("logs");
    await mount();
    await finish("t3");
    await waited();
    await mount();
    expect([tabId(), shown(), active()]).toEqual(["dev", ["t1", "t2"], "t1"]);
  });

  test("space にタブがなくなれば、一覧に戻る", async () => {
    openTab("draft");
    await mount();
    await finish("t4");
    await waited();
    expect([opened(), history.state]).toEqual([null, "list"]);
    expect(workspace.state.get().sources[0]?.layout?.spaces.map(({ id }) => id)).toEqual(["web"]);
  });
});

describe("入力欄の文を入れた直後に、タブを替えて戻ると", () => {
  /** 見えている端末の、欄の文と、届いたかどうかわからないと出ているか。 */
  const drafts = () => [...workspace.panes.shown.values()].map(({ target, key, draft, drafts }) => [target.address, draft, drafts.uncertain.get().has(key)]);

  beforeEach(async () => {
    openTab("dev");
    await mount();
  });

  function sendThenLeave(): void {
    const { active } = workspace.panes;
    if (!active) throw new Error("打つ先がない");
    active.draft = "long text";
    expect(active.sendDraft()).toBe(true);
    openTab("logs");
  }

  test("届いていれば、戻さない。離れたことへの core の返事が、届いたという返事と一緒に来ても、切れたとは数えない", async () => {
    const channel = socket.attaches[0]?.channel ?? 0;
    sendThenLeave();
    socket.end(channel, null);
    await settle();
    openTab("dev");
    expect([drafts(), socket.typed(channel)]).toEqual([[["t1", "", false], ["t2", "", false]], "long text"]);
  });

  test("届く前に切れていれば、入れた端末の欄にだけ残っている", async () => {
    hub.silent = true;
    sendThenLeave();
    socket.drop();
    await settle();
    openTab("dev");
    expect(drafts()).toEqual([["t1", "long text", true], ["t2", "", false]]);
  });
});

test("画面の広さが変わると、見えなくなった端末から離れ、打つ先はつないだまま", async () => {
  openTerminal("t2");
  await mount();
  const typing = workspace.panes.active;
  wide.set(false);
  expect([shown(), workspace.panes.active]).toEqual([["t2"], typing]);
  wide.set(true);
  await mount();
  expect([shown(), workspace.panes.active, attaches()]).toEqual([["t1", "t2"], typing, ["t1", "t2 chosen", "t1"]]);
});

describe("開き直したら、前に見ていた端末が終わっていたとき", () => {
  beforeEach(() => wide.set(false));

  test("同じタブの端末を見せる。大きさは変えない", async () => {
    workspace.follow({ machine: "box", tab: "dev", address: "gone", viewer: null }, true);
    await mount();
    expect([active(), attaches()]).toEqual(["t1", ["t1"]]);
  });

  test("タブもなければ、一覧から始まる", () => {
    workspace.follow({ machine: "box", tab: "gone", address: "gone", viewer: null }, true);
    expect([opened(), history.state]).toEqual([null, "list"]);
  });

  test("見ている間に終わったのなら、最後の画面を見せておく", async () => {
    openTerminal("t1");
    await mount();
    socket.end(socket.attaches[0]?.channel ?? 0, { reason: "exited", exitCode: 0, signal: null });
    socket.event("removed", "t1", {});
    await rewrite({ spaces: [{ id: "web", tabs: [tab("dev", "t2")] }] });
    expect([active(), workspace.panes.active?.state.get().kind]).toEqual(["t1", "ended"]);
  });
});

test("画面が隠れて休んでいる間は、どの端末にもつながず、見えたら、見えていたすべてに resumed で戻る", async () => {
  openTerminal("t2");
  await mount();
  const [machine] = workspace.machines;
  machine?.pause("hidden");
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect([socket.closedByPage, hub.latest]).toEqual([true, socket]);
  machine?.wake();
  socket = hub.latest;
  socket.open();
  await settle();
  await mount();
  expect([active(), attaches()]).toEqual(["t2", ["t1", "t2"]]);
  expect([...workspace.panes.shown.values()].map(({ state }) => state.get().kind)).toEqual(["open", "open"]);
});

test("開き直したページでは、並びを読むまで待ってから、前と同じ端末を resumed で開く", async () => {
  socket.drop();
  await vi.advanceTimersByTimeAsync(1_000);
  const machine = new Machine("box", () => {});
  socket = hub.latest;
  const again = new Workspace([machine], wide, (input) => {
    browsers.push(input);
    return new Screen(input);
  });
  again.follow({ machine: "box", tab: "dev", address: "t2", viewer: null }, true);
  expect(again.state.get().opened).toEqual({ kind: "waiting", machine });
  socket.open();
  await settle();
  await mount();
  expect([again.panes.active?.target.address, attaches()]).toEqual(["t2", ["t1", "t2"]]);
  again.dispose();
});

describe("「+」のメニューで足したもの", () => {
  test("開き直したページで、まだ何も開いていなくても、一覧にまだない端末を開き、この画面の大きさにする", async () => {
    workspace.follow(null, true);
    workspace.openMade({ machine: "box", tab: "tbnew", address: "t9", route: "app" });
    await mount();
    expect(history.state).toEqual({ machine: "box", tab: "tbnew", address: "t9", viewer: null });
    expect(active()).toBe("t9");
    expect(attaches()).toEqual(["t9 chosen"]);
  });

  test("アプリが並びに入れたら、そのタブに移っても、同じ端末に打ち続ける", async () => {
    workspace.follow(null, true);
    workspace.openMade({ machine: "box", tab: "tbnew", address: "t9", route: "app" });
    await mount();
    hub.layout.write({ spaces: [...LAYOUT.spaces, { id: "new", name: "", tabs: [tab("tbnew", "t9")] }] });
    socket.event("created", "t9", terminal("t9"));
    socket.documentChanged();
    await vi.advanceTimersByTimeAsync(500);
    const state = opened();
    expect(state?.kind === "view" && state.view.place?.tab.id).toBe("tbnew");
    expect(active()).toBe("t9");
    expect(attaches()).toEqual(["t9 chosen"]);
  });
});

describe("既読の印", () => {
  /** t1 を、作業を終えて誰もまだ見ていないエージェントにする。 */
  const done = (turn = 3, labels: Record<string, string> = {}) => {
    hub.terminals = hub.terminals.map((each) =>
      each.address === "t1" ? { ...each, status: { state: "done", msg: "", app: "claude" }, turn, labels } : each,
    );
    socket.missed();
  };

  const labelled = () => socket.labelled.map(({ terminal, labels }) => `${terminal} ${pairs(labels)}`);

  test("見えているタブの「完了」のエージェントに、見た回を書く", async () => {
    done();
    openTab("dev");
    await mount();
    await settle();
    expect(labelled()).toEqual(["t1 herdr.seen=3"]);
    // core がラベルを返してくるので、「完了」から「待機」になる。
    await settle();
    expect(findTerminal(workspace.state.get().sources, { machine: "box", address: "t1" })?.status).toBe("idle");
  });

  test("見えている間に作業が終わったときも書く。同じ回は 1 度だけ", async () => {
    openTab("dev");
    await mount();
    expect(labelled()).toEqual([]);
    done(5);
    await settle();
    socket.missed();
    await settle();
    expect(labelled()).toEqual(["t1 herdr.seen=5"]);
  });

  test("見えていない端末には書かない", async () => {
    done();
    openTab("logs");
    await mount();
    await settle();
    expect(labelled()).toEqual([]);
  });

  test("アプリがもう見た回なら、書かない", async () => {
    done(3, { "herdr.seen": "3" });
    openTab("dev");
    await mount();
    await settle();
    expect(labelled()).toEqual([]);
  });

  test("ページが隠れている間は書かず、見えたら書く", async () => {
    vi.stubGlobal("document", { visibilityState: "hidden", hidden: true });
    done();
    openTab("dev");
    await mount();
    await settle();
    expect(labelled()).toEqual([]);
    vi.stubGlobal("document", { visibilityState: "visible", hidden: false });
    workspace.markSeen();
    await settle();
    expect(labelled()).toEqual(["t1 herdr.seen=3"]);
  });
});

describe("狭い画面のシート", () => {
  // 開いたパネルは、ページに 1 つの sidePanels に残る。ほかのテストに持ち越さない。
  afterEach(() => sidePanels.close("box", "web"));

  const panel = () => {
    const state = opened();
    return state?.kind === "view" ? (state.view.panel?.viewer.kind ?? null) : null;
  };

  test("シートを開いたまま、同じ space のほかのタブの端末の知らせを押すと、シートを閉じてその端末を見せる", async () => {
    wide.set(false);
    openTab("dev");
    await mount();
    workspace.openSheet();
    expect([active(), panel()]).toEqual(["t1", "files"]);
    // logs のタブの t3 のエージェントが、入力を待ち始めた。
    hub.terminals = hub.terminals.map((each) => (each.address === "t3" ? { ...each, status: { state: "blocked", msg: "", app: "claude" } } : each));
    socket.missed();
    await settle();
    const [alert] = workspace.alerts.state.get();
    if (!alert) throw new Error("知らせが出ていない");
    workspace.openAlert(alert.id);
    await mount();
    expect([active(), panel()]).toEqual(["t3", null]);
  });
});
