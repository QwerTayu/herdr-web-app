import { describe, expect, test } from "vitest";
import { readLayout, type Space, type Tab } from "../protocol/index.ts";
import { agentStatus, type Length, panesOf, placePanes, seenTurn, spaceFolder, spaceName, spaceStatus, tabName, tabStatus, terminalsOf } from "./layout.ts";
import { terminal } from "./test/fake-hub.ts";

const shell = (address: string, rest: object = {}) => ({ id: address, type: "block", content: { terminal: address }, ...rest });
const mod = (name: string, rest: object = {}) => ({ id: name, type: "block", content: { mod: name }, ...rest });
const group = (type: "row" | "column" | "stack", children: object[], rest: object = {}) => ({ type, children, ...rest });

function spaceOf(space: object): Space {
  const [read] = readLayout({ spaces: [space] });
  if (!read) throw new Error("space が読めていない");
  return read;
}

function tabOf(root: object, name = ""): Tab {
  const [tab] = spaceOf({ tabs: [{ id: "tab", name, root }] }).tabs;
  if (!tab) throw new Error("タブが読めていない");
  return tab;
}

const status = (state: string, seen?: { turn: number; seen: string }) => ({
  status: { state, msg: "", app: null },
  ...(seen && { turn: seen.turn, labels: { "herdr.seen": seen.seen } }),
});

describe("タブの中の端末", () => {
  test("左から右、上から下の順に並べる。重ねた裏のものと隠したものも、mod の場所も入る", () => {
    const tab = tabOf(
      group("row", [
        group("column", [shell("t3"), group("row", [shell("t1"), mod("files")])]),
        group("stack", [shell("t9"), shell("t5")], { active: "t5" }),
        shell("t2", { hidden: true }),
      ]),
    );
    expect(panesOf(tab).map(({ id }) => id)).toEqual(["t3", "t1", "files", "t9", "t5", "t2"]);
    expect(terminalsOf(tab)).toEqual(["t3", "t1", "t9", "t5", "t2"]);
  });

  test("1 つのタブに同じ端末が 2 か所あれば、場所は 2 つ、端末は 1 つ", () => {
    const tab = tabOf(group("row", [shell("t1"), shell("t2"), shell("t1")]));
    expect(panesOf(tab)).toHaveLength(3);
    expect(terminalsOf(tab)).toEqual(["t1", "t2"]);
  });
});

describe("分割の割合", () => {
  const WIDTH = 1_000;
  const HEIGHT = 500;
  const inPixels = ({ share, px }: Length, whole: number, room: number) =>
    Math.round((share * whole + px * Math.min(1, room && whole / room)) * 100) / 100;

  /** 幅 1000、高さ 500 に並べたときの、場所ごとの [左, 上, 幅, 高さ]。 */
  function layOut(root: object): Record<string, number[]> {
    return Object.fromEntries(
      placePanes(tabOf(root)).map(({ pane, rect: { left, top, width, height, room } }) => [
        pane.id,
        [inPixels(left, WIDTH, room.width), inPixels(top, HEIGHT, room.height), inPixels(width, WIDTH, room.width), inPixels(height, HEIGHT, room.height)],
      ]),
    );
  }

  test("端末 1 つなら、全体", () => {
    expect(layOut(group("row", [shell("a")]))).toEqual({ a: [0, 0, 1000, 500] });
    expect(layOut(shell("a"))).toEqual({ a: [0, 0, 1000, 500] });
  });

  test("長さが決まっていない子は、比が 1 の子と同じ広さ", () => {
    const halves = { size: { weight: 0.5 } };
    expect(layOut(group("row", [shell("a"), shell("b", halves), shell("c", halves)]))).toEqual({
      a: [0, 0, 500, 500],
      b: [500, 0, 250, 500],
      c: [750, 0, 250, 500],
    });
  });

  test("px の子が先に取り、残りを比で分ける。入れ子の中でも同じ", () => {
    const right = group("column", [shell("b", { size: { px: 100 } }), shell("c"), shell("d", { size: { weight: 3 } })]);
    expect(layOut(group("row", [shell("a", { size: { px: 200 } }), right]))).toEqual({
      a: [0, 0, 200, 500],
      b: [200, 0, 800, 100],
      c: [200, 100, 800, 100],
      d: [200, 200, 800, 300],
    });
  });

  test("px の子が入りきらなければ、残りの場所と同じ割合で縮める。入れ子の中でも、隣に重ならない", () => {
    const px = (px: number) => ({ size: { px } });
    expect(layOut(group("column", [shell("a", px(500)), shell("b", px(400)), shell("c")]))).toEqual({
      a: [0, 0, 1000, 227.27],
      b: [0, 227.27, 1000, 181.82],
      c: [0, 409.09, 1000, 90.91],
    });
    expect(layOut(group("column", [shell("a", px(500)), shell("b", px(300))]))).toEqual({
      a: [0, 0, 1000, 312.5],
      b: [0, 312.5, 1000, 187.5],
    });
    expect(layOut(group("row", [group("row", [shell("a", px(600)), shell("b", px(600))]), shell("c")]))).toEqual({
      a: [0, 0, 250, 500],
      b: [250, 0, 250, 500],
      c: [500, 0, 500, 500],
    });
  });

  test("大きさを測らずに、CSS の計算にできる形で出す", () => {
    const [, right] = placePanes(tabOf(group("row", [shell("a", { size: { px: 200 } }), shell("b")])));
    expect(right?.rect.left).toEqual({ share: 0, px: 200 });
    expect(right?.rect.width).toEqual({ share: 1, px: -200 });
  });

  test("隠した場所は広さも取らない。重ねた場所は、選んである 1 つだけが全部を取る", () => {
    const stack = group("stack", [shell("b"), group("row", [shell("c"), shell("d")], { id: "x" })], { active: "x" });
    expect(layOut(group("row", [shell("a"), shell("h", { hidden: true }), stack]))).toEqual({
      a: [0, 0, 500, 500],
      c: [500, 0, 250, 500],
      d: [750, 0, 250, 500],
    });
  });

  test("表示できない場所と mod の場所も、広さを取る", () => {
    const places = layOut(group("column", [shell("a"), { id: "x", type: "grid" }, mod("files")]));
    expect(Object.keys(places)).toEqual(["a", "x", "files"]);
    expect(places.files).toEqual([0, 333.33, 1000, 166.67]);
  });

  test("空のタブには、何もない", () => {
    expect(placePanes(tabOf(group("row", [])))).toEqual([]);
    expect(placePanes(tabOf(group("row", [group("stack", [])])))).toEqual([]);
  });
});

describe("状態", () => {
  test.each([
    ["入力待ち", status("blocked"), "blocked"],
    ["エラーも、人を待っている", status("error"), "blocked"],
    ["作業中", status("working", { turn: 5, seen: "0" }), "working"],
    ["終えてから、まだ誰も見ていない", status("idle", { turn: 2, seen: "1" }), "done"],
    ["終えたあとに、アプリで見た", status("done", { turn: 2, seen: "2" }), "idle"],
    ["見た回がわからなければ、プログラムの言葉のまま（完了）", status("done"), "done"],
    ["見た回がわからなければ、プログラムの言葉のまま（待機）", { ...status("idle"), turn: 3 }, "idle"],
    ["見た回が読めない", status("done", { turn: 2, seen: "x" }), "done"],
    ["知らない言葉は、待機とみなす", status("dreaming"), "idle"],
    ["状態を伝えないもの", { status: null, turn: 3 }, null],
    ["作業中のまま終わったもの", { ...status("working"), state: "finished" }, null],
  ])("%s", (_, fields, expected) => {
    expect(agentStatus(terminal("t1", fields))).toBe(expected);
  });

  test.each([
    ["終えてから、まだ誰も見ていなければ、その回を書く", status("idle", { turn: 2, seen: "1" }), 2],
    ["見た回がわからなければ、今の回を書く", { ...status("done"), turn: 4 }, 4],
    ["見た回が読めなくても、今の回を書く", status("done", { turn: 2, seen: "x" }), 2],
    ["初めの回でも書く", status("done"), 0],
    ["アプリで見たあとは、書かない", status("done", { turn: 2, seen: "2" }), null],
    ["作業中は、書かない", status("working", { turn: 5, seen: "0" }), null],
    ["入力待ちは、書かない", status("blocked"), null],
    ["状態を伝えない端末には、書かない", { status: null, turn: 3 }, null],
    ["終わった端末には、書かない", { ...status("done"), state: "finished" }, null],
  ])("%s", (_, fields, expected) => {
    expect(seenTurn(terminal("t1", fields))).toBe(expected);
  });

  const all = [
    terminal("idle", status("idle")),
    terminal("working", status("working")),
    terminal("done", status("done")),
    terminal("blocked", status("blocked")),
    terminal("shell"),
    terminal("over", { ...status("working"), state: "finished" }),
  ];

  test.each([
    [["idle", "working", "done", "blocked", "shell"], "blocked"],
    [["idle", "working", "done", "shell"], "done"],
    [["shell", "working", "idle"], "working"],
    [["shell", "idle"], "idle"],
    [["shell", "gone"], null],
    [["shell", "over"], null],
    [[], null],
  ])("タブの状態は、中の %j のうち、いちばん急ぐもの", (addresses, expected) => {
    const tab = tabOf(group("row", addresses.map((address) => shell(address))));
    expect(tabStatus(tab, all)).toBe(expected);
  });

  test.each([
    [[["idle", "working"], ["shell", "blocked"]], "blocked"],
    [[["idle"], ["shell"], ["done"]], "done"],
    [[["shell"], ["working", "idle"]], "working"],
    [[["shell", "idle"]], "idle"],
    [[["shell"], ["gone"]], null],
    [[["shell", "over"]], null],
    [[[]], null],
    [[], null],
  ])("space の状態は、どのタブの %j のうちでも、いちばん急ぐもの", (tabs, expected) => {
    const space = spaceOf({
      tabs: tabs.map((addresses, index) => ({ id: `tab${index}`, root: group("row", addresses.map((address) => shell(address))) })),
    });
    expect(spaceStatus(space, all)).toBe(expected);
  });
});

describe("名前", () => {
  const shells = [terminal("t1", { title: "README を直す" }), terminal("t2", { name: "review", ...status("idle") })];

  test.each([
    ["人が付けた名前", "server", ["t1"], "server"],
    ["なければ、エージェントの名前", "", ["t1", "t2"], "review"],
    ["エージェントもなければ、最初の端末の名前", "", ["gone", "t1"], "README を直す"],
    ["端末もなければ、何番目か", "", ["gone"], "2"],
  ])("タブ: %s", (_, name, addresses, expected) => {
    const root = group("row", addresses.map((address) => shell(address)));
    const space = spaceOf({ tabs: [{ id: "first" }, { id: "second", name, root }] });
    const [, tab] = space.tabs;
    expect(tab && tabName(space, tab, shells)).toBe(expected);
  });

  test.each([
    ["開いているファイルの名前", [{ id: "v", type: "block", content: { mod: "image-view", props: { file: "/home/me/shots/a.png" } } }], "a.png"],
    ["ファイルが決まっていなければ、mod の名前", [mod("md-preview")], "Markdown"],
    ["props のない mod は、mod の名前", [mod("git-graph"), mod("pdf-view")], "Git Graph"],
    ["changes のタブは、Changes", [mod("changes")], "Changes"],
    ["ブラウザで見せない mod は、そのまま", [mod("files")], "files"],
    ["端末があれば、端末の名前", [mod("git-graph"), shell("t1")], "README を直す"],
  ])("mod のあるタブ: %s", (_, children, expected) => {
    const space = spaceOf({ tabs: [{ id: "first" }, { id: "second", root: group("row", children) }] });
    const [, tab] = space.tabs;
    expect(tab && tabName(space, tab, shells)).toBe(expected);
  });

  test.each([
    ["人が付けた名前", { name: "web", folder: "/srv/app" }, [terminal("t1")], "web"],
    ["最初の端末が今いるフォルダ", { folder: "/srv/app" }, [terminal("t1", { foreground: { name: "vim", argv: ["vim"], cwd: "/home/me/notes/" } })], "notes"],
    ["端末を始めたフォルダ", { folder: "/srv/app" }, [terminal("t1", { cwd: "/home/me" })], "~"],
    ["端末がなければ、space のフォルダ", { folder: "/srv/app" }, [], "app"],
    ["ルート", { folder: "/" }, [], "/"],
    ["何もない", {}, [], "~"],
  ])("space: %s", (_, fields, terminals, expected) => {
    const space = spaceOf({ ...fields, tabs: [{ root: mod("files") }, { root: shell("gone") }, { root: shell("t1") }] });
    expect(spaceName(space, terminals)).toBe(expected);
  });

  test.each([
    ["最初の端末が今いるフォルダ", { folder: "/srv/app" }, [terminal("t1", { cwd: "/home/me/app", foreground: { name: "vim", argv: ["vim"], cwd: "/home/me/app/src" } })], "t1", { path: "/home/me/app/src", on: null }],
    ["端末がなければ、space のフォルダ", { folder: "/srv/app" }, [], "t1", { path: "/srv/app", on: null }],
    ["core の先のマシンの端末なら、そのマシン", { folder: "/srv/app" }, [terminal("box/t1", { cwd: "/home/me/app" })], "box/t1", { path: "/home/me/app", on: "box" }],
    ["絶対パスでなければ、決まらない", { folder: "" }, [], "t1", null],
  ])("git-graph が読むフォルダ: %s", (_, fields, terminals, address, expected) => {
    const space = spaceOf({ ...fields, tabs: [{ root: mod("git-graph") }, { root: shell(address) }] });
    expect(spaceFolder(space, terminals)).toEqual(expected);
  });
});
