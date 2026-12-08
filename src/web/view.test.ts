import { describe, expect, test } from "vitest";
import { readLayout, type Terminal } from "../protocol/index.ts";
import type { Selection } from "./navigation.ts";
import { viewerName } from "./layout.ts";
import type { Source } from "./overview.ts";
import { terminal } from "./test/fake-hub.ts";
import { choicesOf, type View, viewOf } from "./view.ts";

const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
const mod = (name: string) => ({ id: `p-${name}`, type: "block", content: { mod: name } });
const row = (...children: object[]) => ({ type: "row", children });
const image = (id: string, file: string) => ({ id, type: "block", content: { mod: "image-view", props: { file } } });

/** タブの id と、その中身。 */
function box(tabs: Record<string, object>, terminals: readonly Terminal[], name = "box"): Source {
  const spaces = readLayout({ spaces: [{ id: "web", name: "web", tabs: Object.entries(tabs).map(([id, root]) => ({ id, name: id, root })) }] });
  return { name, online: true, terminals, layout: { spaces, core: { id: `id-${name}`, name }, machines: [], placed: new Set() } };
}

const PC = { wide: true, zoomed: null, picked: new Set<string>() };
const PHONE = { ...PC, wide: false };

const select = (tab: string | null, address: string | null, viewer: string | null = null): Selection => ({ machine: "box", tab, address, viewer });

/** 見えている場所。mod は名前、読めないものは ?。 */
const slotsOf = (view: View | null) =>
  view?.slots.map(({ content }) => (content.kind === "terminal" ? content.terminal.address : content.kind === "viewer" ? viewerName(content.viewer.viewer) : "?"));
const summaryOf = (view: View | null) => view && { tab: view.place?.tab.id ?? null, slots: slotsOf(view), active: view.active?.address ?? null, zoomed: view.zoomed };
/** 打つ先のビューアーの、タブの中の場所の id。 */
const viewerOf = (view: View | null) => view?.viewer?.id ?? null;

const terminals = ["t1", "t2", "t3", "loose"].map((address) => terminal(address));
const split = { dev: row(block("t1"), { type: "column", children: [block("t2"), mod("files")] }), logs: row(block("t3")) };
const sources = [box(split, terminals)];

describe("広い画面", () => {
  test("タブの端末と mod を、アプリと同じ割合で並べ、選んだ端末を打つ先にする", () => {
    const view = viewOf(sources, select("dev", "t2"), PC);
    expect(summaryOf(view)).toEqual({ tab: "dev", slots: ["t1", "t2", "files"], active: "t2", zoomed: false });
    expect(view?.slots[1]?.rect).toEqual({
      left: { share: 0.5, px: 0 },
      top: { share: 0, px: 0 },
      width: { share: 0.5, px: 0 },
      height: { share: 0.5, px: 0 },
      room: { width: 0, height: 0 },
    });
  });

  test("全面にした端末だけを見せる。別の端末を打つ先にすると、元の並びに戻る", () => {
    const options = { ...PC, zoomed: { kind: "terminal", address: "t1" } as const };
    expect(summaryOf(viewOf(sources, select("dev", "t1"), options))).toEqual({ tab: "dev", slots: ["t1"], active: "t1", zoomed: true });
    expect(summaryOf(viewOf(sources, select("dev", "t2"), options))?.slots).toEqual(["t1", "t2", "files"]);
  });

  test("重ねた裏や、隠した場所にある端末は、人が選んだときだけ、それだけを見せる", () => {
    const hidden = [box({ dev: row(block("t1"), { type: "stack", active: "p-t2", children: [block("t2"), block("t3")] }) }, terminals)];
    const key = viewOf(hidden, select("dev", "t3"), PC)?.terminals[2]?.key ?? "";
    expect(summaryOf(viewOf(hidden, select("dev", "t3"), { ...PC, picked: new Set([key]) }))).toEqual({ tab: "dev", slots: ["t3"], active: "t3", zoomed: true });
    expect(summaryOf(viewOf(hidden, select("dev", "t3"), PC))).toEqual({ tab: "dev", slots: ["t1", "t2"], active: null, zoomed: false });
  });

  test("打つ先だった端末が並びから消えたら、人が選ぶまで、打つ先を決めない", () => {
    const closed = [box({ dev: row(block("t1"), block("t2")) }, terminals)];
    expect(summaryOf(viewOf(closed, select("dev", "t9"), PC))).toEqual({ tab: "dev", slots: ["t1", "t2"], active: null, zoomed: false });
  });

  test("読めない場所と、2 か所めにある同じ端末は、その場所だけを「表示できない」にする", () => {
    const odd = [box({ dev: row(block("t1"), { id: "x", type: "grid" }, block("t1", { id: "again" })) }, terminals)];
    expect(slotsOf(viewOf(odd, select("dev", "t1"), PC))).toEqual(["t1", "?", "?"]);
  });
});

describe("狭い画面", () => {
  test("打つ先の端末だけを見せる。段に並べる端末は、左から右、上から下の順", () => {
    const view = viewOf(sources, select("dev", "t2"), PHONE);
    expect(summaryOf(view)).toEqual({ tab: "dev", slots: ["t2"], active: "t2", zoomed: false });
    expect(view?.terminals.map(({ address }) => address)).toEqual(["t1", "t2"]);
  });

  test("打つ先が決まっていなければ、アプリで見えている初めの端末を見せる", () => {
    expect(summaryOf(viewOf(sources, select("dev", null), PHONE))?.slots).toEqual(["t1"]);
    const hidden = [box({ dev: row(block("t1", { hidden: true }), block("t2")) }, terminals)];
    expect(summaryOf(viewOf(hidden, select("dev", null), PHONE))?.slots).toEqual(["t2"]);
  });

  test("見ていた端末が並びから消えても、別の端末に替えず、最後の画面を見せておく", () => {
    const view = viewOf(sources, select("dev", "t9"), PHONE);
    expect(summaryOf(view)).toEqual({ tab: "dev", slots: ["t9"], active: "t9", zoomed: false });
    expect(view?.terminals.map(({ address }) => address)).toEqual(["t1", "t2"]);
  });

  test("端末のないタブでは、mod の名前を見せる", () => {
    expect(summaryOf(viewOf([box({ docs: row(mod("md-preview")) }, [])], select("docs", null), PHONE))).toEqual({
      tab: "docs",
      slots: ["Markdown"],
      active: null,
      zoomed: false,
    });
  });
});

describe("ビューアー", () => {
  /** 左に t1、右の上に画像、下に t2。 */
  const shots = [box({ dev: row(block("t1"), { type: "column", children: [image("photo", "/home/me/a.png"), block("t2")] }) }, terminals)];

  test("広い画面では、ビューアーを押すと、並びはそのままで、打つ先がビューアーに移る。どの端末も打つ先でない", () => {
    expect(summaryOf(viewOf(shots, select("dev", "t1"), PC))).toEqual({ tab: "dev", slots: ["t1", "a.png", "t2"], active: "t1", zoomed: false });
    const view = viewOf(shots, select("dev", null, "photo"), PC);
    expect([summaryOf(view), viewerOf(view)]).toEqual([{ tab: "dev", slots: ["t1", "a.png", "t2"], active: null, zoomed: false }, "photo"]);
    expect(view?.viewer).toMatchObject({ machine: "box", viewer: { kind: "image", file: "/home/me/a.png" } });
  });

  test("狭い画面では、打つ先のビューアーだけを見せる", () => {
    const view = viewOf(shots, select("dev", null, "photo"), PHONE);
    expect([summaryOf(view), viewerOf(view)]).toEqual([{ tab: "dev", slots: ["a.png"], active: null, zoomed: false }, "photo"]);
  });

  test("全面にしたビューアーだけを見せる。端末を打つ先にすると、元の並びに戻る", () => {
    const options = { ...PC, zoomed: { kind: "viewer", id: "photo" } as const };
    expect(summaryOf(viewOf(shots, select("dev", null, "photo"), options))).toEqual({ tab: "dev", slots: ["a.png"], active: null, zoomed: true });
    expect(summaryOf(viewOf(shots, select("dev", "t2"), options))?.slots).toEqual(["t1", "a.png", "t2"]);
  });

  test("開くファイルが変われば、同じ場所でも別のビューアーとして見分ける", () => {
    const other = [box({ dev: row(block("t1"), image("photo", "/home/me/b.png")) }, terminals)];
    const keyOf = (sources: Source[]) => viewOf(sources, select("dev", "t1"), PC)?.viewers[0]?.key;
    expect(keyOf(other)).not.toBe(keyOf([box({ dev: row(block("t1"), image("photo", "/home/me/a.png")) }, terminals)]));
    expect(keyOf(other)).toBe(keyOf([box({ dev: row(block("t1"), image("photo", "/home/me/b.png")) }, terminals)]));
  });

  test("打つ先だったビューアーが並びから消えたら、端末の決まりに戻る", () => {
    const gone = [box({ dev: row(block("t1"), block("t2")) }, terminals)];
    expect([summaryOf(viewOf(gone, select("dev", null, "photo"), PHONE)), viewerOf(viewOf(gone, select("dev", null, "photo"), PHONE))]).toEqual([
      { tab: "dev", slots: ["t1"], active: "t1", zoomed: false },
      null,
    ]);
  });

  test("段には、端末とビューアーを、アプリの並びの順に並べる。同じ端末は 1 度だけ", () => {
    const twice = [box({ dev: row(block("t1"), image("photo", "/home/me/a.png"), block("t2"), block("t1", { id: "again" }), mod("git-graph")) }, terminals)];
    const view = viewOf(twice, select("dev", "t1"), PHONE);
    const names = view && choicesOf(view).map((choice) => (choice.kind === "terminal" ? choice.terminal.address : viewerName(choice.viewer.viewer)));
    expect(names).toEqual(["t1", "a.png", "t2", "Git Graph"]);
  });
});

describe.each([
  ["広い画面", PC],
  ["狭い画面", PHONE],
])("どちらの画面でも（%s）", (_, options) => {
  test("どのタブにもない端末は、それだけを見せる", () => {
    expect(summaryOf(viewOf(sources, select(null, "loose"), options))).toEqual({ tab: null, slots: ["loose"], active: "loose", zoomed: false });
  });

  test("打っている端末がアプリで別のタブに移ったら、付いていく。タブがなくなっても同じ", () => {
    const moved = [box({ dev: row(block("t1")), logs: row(block("t3"), block("t2")) }, terminals)];
    expect(summaryOf(viewOf(moved, select("dev", "t2"), options))).toMatchObject({ tab: "logs", active: "t2" });
    expect(summaryOf(viewOf(moved, select("gone", "t3"), options))).toMatchObject({ tab: "logs", active: "t3" });
  });

  test("タブも端末もなくなったら、その端末だけを見せておく", () => {
    expect(summaryOf(viewOf(sources, select("gone", "t9"), options))).toEqual({ tab: null, slots: ["t9"], active: "t9", zoomed: false });
  });

  test("一覧から消えても、端末の見分けは変わらない", () => {
    const keyIn = (terminals: readonly Terminal[]) => viewOf([box(split, terminals)], select("dev", "t2"), options)?.active?.key;
    expect(keyIn([])).toBe(keyIn(terminals));
    expect(keyIn([])).toBeDefined();
  });

  test("並びがまだ読めていなければ、決めない", () => {
    expect(viewOf([{ ...box(split, terminals), layout: null }], select("dev", "t2"), options)).toBeNull();
  });

  test("直接の道が切れていれば、別のマシンを通して開く。見分けは変わらない", () => {
    const direct = box({ dev: row(block("t1")) }, [terminal("t1")], "server");
    const mac: Source = {
      ...box({}, [terminal("srv/t1")], "mac"),
      layout: { spaces: [], core: { id: "id-mac", name: "mac" }, machines: [{ name: "srv", core: { id: "id-server", name: "server" } }], placed: new Set() },
    };
    const open = (server: Source) => viewOf([mac, server], { machine: "server", tab: "dev", address: "t1", viewer: null }, options)?.active;
    expect(open(direct)?.route).toEqual({ machine: "server", address: "t1" });
    expect(open({ ...direct, online: false })?.route).toEqual({ machine: "mac", address: "srv/t1" });
    expect(open({ ...direct, online: false })?.key).toBe(open(direct)?.key);
  });
});
