import { describe, expect, test } from "vitest";
import { type LayoutNode, readLayout } from "./layout.ts";

const block = (id: string, content: unknown, rest: object = {}) => ({ id, type: "block", content, ...rest });
const shell = (id: string, address: string, rest: object = {}) => block(id, { terminal: address }, rest);
const tab = (id: string, root: unknown, rest: object = {}) => ({ id, name: "", root, ...rest });
const space = (id: string, tabs: unknown, rest: object = {}) => ({ id, name: "", folder: "", tabs, ...rest });

const SHARE = { weight: 1 };
const UNKNOWN = { kind: "pane", name: null, content: { kind: "unknown" } };

/** タブ 1 つだけの文書を読み、その木を返す。 */
function readRoot(root: unknown): LayoutNode {
  const node = readLayout({ spaces: [space("s", [tab("t", root)])] })[0]?.tabs[0]?.root;
  if (!node) throw new Error("タブが読めていない");
  return node;
}

/** 木の中の場所を、上からたどった順に並べる。 */
function walk(node: LayoutNode): LayoutNode[] {
  return [node, ...(node.kind === "pane" ? [] : node.children.flatMap(walk))];
}

const contentsOf = (node: LayoutNode) =>
  walk(node).flatMap((each) => (each.kind !== "pane" ? [] : each.content.kind === "terminal" ? [each.content.address] : [each.content.kind]));

describe("ふつうの文書", () => {
  test("space とタブを、アプリの並びの順に読む", () => {
    const value = {
      spaces: [
        space("s1", [tab("t1", shell("p1", "t7"), { name: "server" })], { name: "web", folder: "/home/me/web" }),
        space("s2", [tab("t2", shell("p2", "t8")), tab("t3", shell("p3", "t9"))]),
      ],
    };
    expect(readLayout(value)).toEqual([
      {
        id: "s1",
        name: "web",
        folder: "/home/me/web",
        tabs: [
          {
            id: "t1",
            name: "server",
            root: { kind: "pane", id: "p1", size: SHARE, hidden: false, name: null, content: { kind: "terminal", address: "t7" } },
          },
        ],
      },
      { id: "s2", name: "", folder: "", tabs: [expect.objectContaining({ id: "t2" }), expect.objectContaining({ id: "t3" })] },
    ]);
  });

  test("左右と上下の分割を、入れ子のまま読む。長さは、比か px", () => {
    const root = {
      id: "t",
      type: "row",
      children: [
        shell("a", "t1", { size: { weight: 0.75 } }),
        { id: "c", type: "column", size: { px: 320 }, children: [shell("b", "t2"), shell("d", "t3", { hidden: true })] },
      ],
    };
    expect(readRoot(root)).toMatchObject({
      kind: "row",
      id: "t",
      size: SHARE,
      children: [
        { kind: "pane", id: "a", size: { weight: 0.75 }, hidden: false },
        {
          kind: "column",
          size: { px: 320 },
          children: [
            { id: "b", size: SHARE, hidden: false },
            { id: "d", hidden: true },
          ],
        },
      ],
    });
  });

  test.each([
    ["選んである子", { active: "b" }, {}, "b"],
    ["選んでいなければ、最初の子", {}, {}, "a"],
    ["選んだ子がもうなければ、最初の子", { active: "gone" }, {}, "a"],
    ["隠した子を選んでいれば、隠していない最初の子", { active: "a" }, { hidden: true }, "b"],
  ])("重ねた場所で見せるもの: %s", (_, stack, first, active) => {
    const children = [shell("a", "t1", first), shell("b", "t2"), shell("c", "t3")];
    expect(readRoot({ id: "t", type: "stack", children, ...stack })).toMatchObject({ kind: "stack", active });
  });

  test("空の重ねた場所には、見せるものがない", () => {
    expect(readRoot({ id: "t", type: "stack", children: [] })).toMatchObject({ kind: "stack", children: [], active: null });
  });

  test("場所の中身は、端末・mod・この画面が知らないもののどれか。人が付けた名前も読む", () => {
    const contents = [{ terminal: "server/t7" }, { mod: "help", props: { terminal: "t1" } }, { tab: "active" }, { agent: "focused" }];
    const children = contents.map((content, i) => block(`p${i}`, content, i === 0 ? { title: "logs" } : {}));
    expect(readRoot({ id: "t", type: "row", children })).toMatchObject({
      children: [
        { name: "logs", content: { kind: "terminal", address: "server/t7" } },
        { name: null, content: { kind: "mod", viewer: { kind: "other", name: "help" } } },
        { content: { kind: "unknown" } },
        { content: { kind: "unknown" } },
      ],
    });
  });

  test("ブラウザでも見せる mod は、種類と開くファイルを読む。git-graph・changes・files は props を持たない", () => {
    const contents = [
      { mod: "image-view", props: { file: "/home/me/shots/a.png" } },
      { mod: "md-preview", props: { file: "/home/me/notes.md", overlay: "x" } },
      { mod: "pdf-view", props: { file: "/home/me/paper.pdf" } },
      { mod: "git-graph" },
      { mod: "changes" },
      { mod: "files" },
      // 配置のファイルの中だけにある変わり種は、ブラウザでは見せない mod のまま。
      { mod: "files-qt" },
    ];
    const root = readRoot({ id: "t", type: "row", children: contents.map((content, i) => block(`p${i}`, content)) });
    expect(root).toMatchObject({
      children: [
        { content: { kind: "mod", viewer: { kind: "image", file: "/home/me/shots/a.png" } } },
        { content: { kind: "mod", viewer: { kind: "markdown", file: "/home/me/notes.md" } } },
        { content: { kind: "mod", viewer: { kind: "pdf", file: "/home/me/paper.pdf" } } },
        { content: { kind: "mod", viewer: { kind: "git-graph" } } },
        { content: { kind: "mod", viewer: { kind: "changes" } } },
        { content: { kind: "mod", viewer: { kind: "files" } } },
        { content: { kind: "mod", viewer: { kind: "other", name: "files-qt" } } },
      ],
    });
  });

  test.each([
    ["props がない", undefined],
    ["props が文字列", "/home/me/a.png"],
    ["file がない", {}],
    ["file が相対パス", { file: "shots/a.png" }],
    ["file が空", { file: "" }],
    ["file に NUL がある", { file: "/home/me/a\0.png" }],
    ["file が長すぎる", { file: `/${"a".repeat(4096)}` }],
    ["file が配列", { file: ["/home/me/a.png"] }],
  ])("%sなら、ファイルの決まっていない image-view として読む", (_, props) => {
    const root = readRoot({ id: "t", type: "row", children: [block("p", { mod: "image-view", props })] });
    expect(root).toMatchObject({ children: [{ content: { kind: "mod", viewer: { kind: "image", file: null } } }] });
  });

  test("新しいアプリが足した項目は、読み飛ばす", () => {
    const floating = [{ pane: shell("f", "t9"), rect: [0, 0, 1, 1] }];
    const root = shell("p", "t1", { min: 80, theme: "later", floating });
    const [read] = readLayout({ later: 1, spaces: [space("s", [tab("t", root, { floating })], { color: "teal" })] });
    expect(read).toMatchObject({ id: "s", tabs: [{ id: "t", root: { id: "p", content: { address: "t1" } } }] });
  });

  test.each([
    ["アプリを動かしたことがなく、文書がない", null],
    ["space がまだ 1 つもない", { spaces: [] }],
    ["項目を省いてある", {}],
  ])("%s なら、空の並び", (_, value) => {
    expect(readLayout(value)).toEqual([]);
  });

  test("アプリと同じに、省いた項目は空とみなす", () => {
    expect(readLayout({ spaces: [{ id: "s", tabs: [{ id: "t" }] }, { id: "empty" }] })).toEqual([
      { id: "s", name: "", folder: "", tabs: [{ id: "t", name: "", root: expect.objectContaining({ kind: "row", children: [] }) }] },
      { id: "empty", name: "", folder: "", tabs: [] },
    ]);
  });
});

describe("壊れた文書", () => {
  test.each([
    ["知らない type", { id: "x", type: "grid", children: [shell("y", "t9")] }],
    ["type がない", { id: "x", content: { terminal: "t9" } }],
    ["children がない", { id: "x", type: "row" }],
    ["children が配列ではない", { id: "x", type: "stack", children: { 0: shell("y", "t9") } }],
    ["content がない", { id: "x", type: "block" }],
    ["住所が文字列ではない", block("x", { terminal: 7 })],
    ["住所が空", block("x", { terminal: "" })],
    ["mod の名前が文字列ではない", block("x", { mod: ["files"] })],
    ["オブジェクトではない", "t9"],
    ["null", null],
    ["配列", [shell("y", "t9")]],
  ])("%s場所は、そこだけを「表示できない」にする", (_, broken) => {
    const root = readRoot({ id: "t", type: "row", children: [shell("a", "t1"), broken, shell("b", "t2")] });
    expect(root).toMatchObject({ children: [{ id: "a" }, UNKNOWN, { id: "b" }] });
    expect(contentsOf(root)).toEqual(["t1", "unknown", "t2"]);
  });

  test("「表示できない」場所も、長さはそのまま取る", () => {
    expect(readRoot({ id: "x", type: "grid", size: { px: 200 } })).toMatchObject({ ...UNKNOWN, id: "x", size: { px: 200 } });
  });

  test.each([
    [{ weight: 0 }],
    [{ weight: -1 }],
    [{ weight: "2" }],
    [{ weight: 1e300 }],
    [{ px: 0 }],
    [{ px: 1e300 }],
    [{ px: null }],
    [[3]],
    [3],
  ])("壊れた長さ %j は、決まっていないのと同じにする", (size) => {
    expect(readRoot(shell("a", "t1", { size })).size).toEqual(SHARE);
  });

  test.each([["数字", 5], ["null", null], ["配列", [tab("y", shell("z", "t9"))]]])("%s のタブは、ほかのタブを巻き込まない", (_, broken) => {
    const [read] = readLayout({ spaces: [space("s", [tab("a", shell("p", "t1")), broken, tab("b", shell("q", "t2"))])] });
    expect(read?.tabs).toMatchObject([{ id: "a" }, { name: "", root: UNKNOWN }, { id: "b" }]);
  });

  test.each([
    ["オブジェクトではない", 5],
    ["配列", [tab("y", shell("z", "t9"))]],
    ["タブの一覧が配列ではない", space("x", "tabs")],
  ])("%s space は、「表示できない」タブを 1 つ持ち、ほかの space を巻き込まない", (_, broken) => {
    const spaces = readLayout({ spaces: [space("a", []), broken, space("b", [])] });
    expect(spaces).toMatchObject([{ id: "a", tabs: [] }, { tabs: [{ root: UNKNOWN }] }, { id: "b", tabs: [] }]);
  });

  test.each([["文字列", "x"], ["数字", 0], ["配列", [space("a", [])]], ["space の一覧が配列ではない", { spaces: { a: 1 } }]])(
    "文書そのものが読めない（%s）なら、「表示できない」space が 1 つ見える",
    (_, value) => {
      expect(readLayout(value)).toMatchObject([{ name: "", tabs: [{ root: UNKNOWN }] }]);
    },
  );

  test("名前とフォルダが文字列でなければ、空にする", () => {
    const [read] = readLayout({ spaces: [space("s", [tab("t", shell("p", "t1", { title: 3 }), { name: {} })], { name: 1, folder: [] })] });
    expect(read).toMatchObject({ name: "", folder: "", tabs: [{ name: "", root: { name: null } }] });
  });
});

describe("id", () => {
  test("重なった id とない id を、重ならないものにする。同じ文書なら、いつも同じ", () => {
    const row = (...children: object[]) => ({ id: "x", type: "row", children });
    const value = {
      spaces: [
        space("s", [tab("t", row(shell("p", "t1"), shell("p", "t2"), { type: "block" }, shell("p~2", "t3")))]),
        space("s", [tab("t", row(shell("p", "t4"), { id: 7, type: "block" }))]),
        {},
      ],
    };
    const spaces = readLayout(value);
    const tabs = spaces.flatMap((each) => each.tabs);
    const nodes = tabs.flatMap(({ root }) => walk(root));
    expect(spaces[0]?.id).toBe("s");
    expect(nodes.slice(0, 2).map(({ id }) => id)).toEqual(["x", "p"]);
    for (const ids of [spaces, tabs, nodes].map((list) => list.map(({ id }) => id))) {
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect(tabs.map(({ root }) => contentsOf(root))).toEqual([["t1", "t2", "unknown", "t3"], ["t4", "unknown"]]);
    expect(readLayout(value)).toEqual(spaces);
  });

  test("重ねた場所で見せるものは、id を付け直しても変わらない", () => {
    const stack = { id: "x", type: "stack", active: "p", children: [shell("q", "t2"), shell("p", "t3")] };
    const root = readRoot({ id: "t", type: "row", children: [shell("p", "t1"), stack] });
    const read = root.kind === "pane" ? undefined : root.children[1];
    if (read?.kind !== "stack") throw new Error("重ねた場所が読めていない");
    expect(read.children.find(({ id }) => id === read.active)).toMatchObject({ content: { address: "t3" } });
  });
});

describe("大きすぎる文書", () => {
  const nested = (depth: number): object => (depth === 1 ? shell("p", "t1") : { id: `d${depth}`, type: "row", children: [nested(depth - 1)] });

  test("30 段の入れ子は読み、深すぎるところは「表示できない」にする", () => {
    expect(contentsOf(readRoot(nested(30)))).toEqual(["t1"]);
    const deep = readRoot({ id: "t", type: "row", children: [nested(2_500), shell("q", "t2")] });
    expect(contentsOf(deep)).toEqual(["unknown", "t2"]);
    expect(walk(deep).length).toBeLessThan(100);
  });

  test("場所が多すぎるところは「表示できない」にし、ほかのタブを巻き込まない", () => {
    const many = Array.from({ length: 100_000 }, () => 0);
    const huge = { id: "x", type: "row", children: [shell("a", "t1"), { id: "y", type: "column", children: many }, shell("b", "t2")] };
    const [read] = readLayout({ spaces: [space("s", [tab("t", huge), tab("u", shell("p", "t3"))])] });
    expect(read?.tabs.map(({ root }) => contentsOf(root))).toEqual([["t1", "unknown", "t2"], ["t3"]]);
  });

  test("枝分かれを重ねて数を増やしても、読む数に上限がある", () => {
    const bush = (depth: number): object => ({ type: "row", children: depth === 0 ? [] : Array.from({ length: 8 }, () => bush(depth - 1)) });
    expect(walk(readRoot(bush(5))).length).toBeLessThan(500);
  });

  test("space とタブが多すぎる分は、「表示できない」もの 1 つにまとめる", () => {
    const spaces = readLayout({ spaces: Array.from({ length: 300_000 }, () => 0) });
    expect(spaces.length).toBeLessThan(1_000);
    expect(spaces.at(-1)).toMatchObject({ tabs: [{ root: UNKNOWN }] });

    const tabs = Array.from({ length: 100_000 }, (_, i) => tab(`t${i}`, shell(`p${i}`, "t1")));
    const read = readLayout({ spaces: [space("a", tabs), space("b", tabs)] });
    expect(read[0]?.tabs[0]).toMatchObject({ id: "t0", root: { content: { kind: "terminal" } } });
    expect(read[0]?.tabs.at(-1)).toMatchObject({ root: UNKNOWN });
    expect(read.flatMap((each) => each.tabs).length).toBeLessThan(1_000);
  });
});
